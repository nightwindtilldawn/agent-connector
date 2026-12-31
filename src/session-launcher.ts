// Agent sessions Agent Connector starts and owns for the owner (Settings → Agents). An integration that can be
// launched registers one launcher at start (src/main.ts); the server and the page ask this registry and name no
// agent. A launcher holds at most one session: opening it again in the same workspace returns that session, and a
// session that ended (its process exited, its turn failed) is cleared away by the next open, so no engine restart
// is needed to get another.
import type { LauncherInfo, LauncherView, SessionDuration } from "./api-types.ts";
import type { ExecutionProfile } from "./execution-profile.ts";
import type { BillingCapability } from "./billing.ts";
import { DEFAULT_DURATION, DURATION_BOUNDS, DEFAULT_LIMITS, LIMIT_BOUNDS, type LimitStore, type SessionLimits } from "./session-limits.ts";
import { canonicalPath } from "./messaging/projects.ts";

/** One launched session, as its integration's launch function hands it over. */
export interface OwnedSession {
  /** Settles once the launch is over. On failure, retain ownership until stop succeeds. */
  ready: Promise<unknown>;
  /** Ends the session and confirms its processes are gone; rejects when that can't be confirmed. Safe to repeat. */
  stop(): Promise<void>;
  /** After a confirmed stop: drops what the session left registered (its closed conversation). */
  release(): void;
  /** Whether the session is over: stopped, or ended on its own. */
  ended(): boolean;
  /** The open session's workbench key; undefined while it isn't open. */
  key(): string | undefined;
}

/** Reconstructed locally. Only the opaque selection token goes to the desktop. */
export interface ExternalSession {
  token: string;
  nativeId: string;
  expectedReplay: ReadonlyArray<readonly [string, string]>;
  current(): boolean;
  unchanged(): boolean;
}
type ExternalLookup = (key: string) => ExternalSession | undefined;
type Held = { external?: boolean; workspace: string; session: OwnedSession; duration?: SessionDuration; clearing?: Promise<void>; cancelled?: boolean };
type Start = (
  workspace: string,
  limits: SessionLimits,
  recoveryToken: string | undefined,
  authorized: () => boolean,
  duration?: SessionDuration,
  external?: ExternalSession,
) => OwnedSession;
interface Recovery {
  candidate(): LauncherView["recovery"];
  forget(): void;
}
/** Profiles targeting the same integration share one slot through confirmed cleanup. */
export class LaunchSlot {
  private owner?: SessionLauncher;

  acquire(owner: SessionLauncher) {
    if (this.owner) throw Error("Close the other execution profile first.");
    this.owner = owner;
  }

  release(owner: SessionLauncher) {
    if (this.owner === owner) this.owner = undefined;
  }
}

export class SessionLauncher {
  private readonly store?: LimitStore;
  private readonly durationStore?: LimitStore;
  readonly info: LauncherInfo;
  private readonly start: Start;
  private current?: Held;
  private readonly recovery?: Recovery;
  private readonly external?: ExternalLookup;
  readonly profile?: ExecutionProfile;
  /** Discovery for Settings only. This does not register a messaging endpoint. */
  readonly billing?: BillingCapability;
  private readonly slot?: LaunchSlot;

  constructor(
    info: LauncherInfo,
    start: Start,
    store?: LimitStore,
    recovery?: Recovery,
    controls?: {
      durationStore?: LimitStore;
      external?: ExternalLookup;
      profile?: ExecutionProfile;
      slot?: LaunchSlot;
      billing?: BillingCapability & { provider: string; providerManaged: true; ownerLaunch: true };
    },
  ) {
    this.external = controls?.external;
    this.billing = controls?.billing;
    this.profile = controls?.profile;
    this.slot = controls?.slot;
    this.recovery = recovery;
    this.store = store;
    this.durationStore = controls?.durationStore;
    if (store && this.durationStore) throw Error("Choose one set of launcher limits.");
    this.info = info;
    this.start = start;
  }

  /** Stops a held session and forgets it. A stop that can't be confirmed keeps ownership, so nothing is orphaned. */
  private clear(held: Held) {
    // A delayed startup rejection can arrive after Close has released this
    // session and a later Open has acquired the same launcher's slot.
    if (this.current !== held) return Promise.resolve();
    held.clearing ??= Promise.resolve()
      .then(async () => {
        await held.session.stop();
        held.session.release();
        this.slot?.release(this);
        if (this.current === held) this.current = undefined;
      })
      .finally(() => {
        held.clearing = undefined;
      });
    return held.clearing;
  }

  /** Only a current selection can resume. Never accept a native session ID from a caller. */
  async recover(token: string, revision?: string): Promise<string> {
    const saved = this.recovery?.candidate();
    if (this.current || !saved || token !== saved.token) throw Error("The saved session is no longer available. Refresh Settings.");
    if (this.profile && (!saved.kind || !this.profile.allows(saved.kind))) throw Error("This recovery capability is unavailable.");
    return this.launch(saved.workspace, token, revision);
  }

  discard(token: string) {
    if (this.current || !this.recovery || this.recovery.candidate()?.token !== token)
      throw Error("The saved session is no longer available. Refresh Settings.");
    this.recovery.forget();
  }

  externalToken(key: string) {
    if (!this.current && this.profile?.lease()()) return this.external?.(key)?.token;
  }
  async connect(folder: string, revision: string | undefined, key: string, token: string) {
    const target = !this.current && this.profile?.lease()() && this.external?.(key);
    if (!target || target.token !== token) throw Error("This conversation is no longer available. Reopen it and check the selected profile.");
    return this.launch(folder, undefined, revision, target);
  }

  async open(folder: string, revision?: string): Promise<string> {
    return this.launch(folder, undefined, revision);
  }

  /** Withdraw permission before waiting on a pending start or process shutdown. */
  async decide(raw: unknown) {
    if (!this.profile) throw Error("No execution profile is registered.");
    if (raw && typeof raw === "object" && "check" in raw) {
      if (this.current) throw Error("Close the current session first.");
      this.slot?.acquire(this);
      let check: ReturnType<ExecutionProfile["beginCheck"]>;
      try {
        check = this.profile.beginCheck({ kind: "user" }, raw);
      } catch (error) {
        this.slot?.release(this);
        throw error;
      }
      const held: Held = { workspace: "", session: check.session };
      this.current = held;
      try {
        await held.session.ready;
      } finally {
        await this.clear(held);
      }
      if (held.cancelled) throw Error("Offline check cancelled.");
      check.confirm();
      return;
    }
    const before = this.profile.view(true).revision;
    const error = this.profile.change({ kind: "user" }, raw);
    if (this.profile.view(true).revision !== before) await this.shutdown();
    if (error) throw Error(error);
  }

  private async launch(folder: string, token?: string, revision?: string, external?: ExternalSession): Promise<string> {
    const lease = this.profile?.lease() ?? (() => true);
    const authorized = () => lease() && (!external || external.current());
    if (this.current?.external || (external && this.current)) throw Error("Close the current session first.");
    if (!authorized() || (this.profile && this.profile.view(true).revision !== revision))
      throw Error("Review this execution profile in the desktop app first.");
    const workspace = canonicalPath(folder);
    if (!workspace) throw new Error("Choose an existing workspace by its full path.");
    if (this.current?.clearing || this.current?.session.ended()) await this.clear(this.current);
    if (this.current && this.current.workspace !== workspace) throw new Error(`${this.info.name} is open in another workspace. Close that session first.`);
    if (!this.current && !token && this.recovery?.candidate()) throw Error("Recover or discard the saved session in the desktop app first.");
    if (!authorized()) throw Error("The execution profile changed.");
    if (!this.current) {
      this.slot?.acquire(this);
      try {
        const duration = this.durationStore && Object.freeze(this.durationStore.duration(this.info.id));
        this.current = {
          workspace,
          duration,
          external: !!external,
          session: this.start(workspace, this.store?.get(this.info.id) ?? { ...DEFAULT_LIMITS }, token, authorized, duration, external),
        };
      } catch (error) {
        this.slot?.release(this);
        throw error;
      }
    }
    const held = this.current;
    try {
      await held.session.ready;
      if (!authorized()) throw Error("The execution profile changed during startup.");
    } catch (error) {
      try {
        await this.clear(held);
      } catch (cleanup) {
        console.error("[launcher] Could not clean up failed launch", cleanup);
      }
      throw error;
    }
    const key = held.session.key();
    if (!key || this.current !== held || held.clearing) throw new Error(`${this.info.name} closed while it was opening. Open it again.`);
    return key;
  }

  /** Engine shutdown leaves the bookmark for an explicit recovery. */
  async shutdown(): Promise<void> {
    if (this.current) {
      this.current.cancelled = true;
      await this.clear(this.current);
    }
  }

  /** Explicit close also retires the bookmark, without deleting native history. */
  async close(): Promise<void> {
    const held = this.current;
    if (!held) return;
    held.cancelled = true;
    await this.clear(held);
    if (!this.current) this.recovery?.forget();
  }

  setLimits(raw: unknown) {
    if (!this.store && !this.durationStore) return "This launcher has no configurable limits.";
    if (this.current) return "Close this session before changing its limits.";
    return this.durationStore ? this.durationStore.setDuration(this.info.id, raw) : this.store!.set(this.info.id, raw);
  }

  view(owner = false): LauncherView {
    // Reading the key can withdraw supervised consent. Snapshot the profile afterwards.
    const held = this.current;
    const key = held?.session.key() ?? null;
    const info: LauncherInfo & Pick<LauncherView, "limits" | "profile" | "duration"> = { ...this.info };
    if (this.profile) info.profile = this.profile.view(owner);
    if (this.store) info.limits = { values: this.store.get(info.id), defaults: DEFAULT_LIMITS, bounds: LIMIT_BOUNDS, editable: owner && !this.current };
    if (this.durationStore && owner)
      info.duration = {
        values: held?.duration ?? this.durationStore.duration(info.id),
        defaults: DEFAULT_DURATION,
        bounds: DURATION_BOUNDS,
        editable: !this.current,
      };
    if (!held) {
      const recovery = owner && this.recovery?.candidate();
      return { ...info, session: null, ...(recovery ? { recovery } : {}) };
    }
    return { ...info, session: { workspace: held.workspace, key, state: held.session.ended() ? "closed" : key ? "open" : "starting" } };
  }
}
