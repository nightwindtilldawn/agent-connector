// Agent sessions Agent Connector starts and owns for the owner (Settings → Agents). An integration that can be
// launched registers one launcher at start (src/main.ts); the server and the page ask this registry and name no
// agent. A launcher holds at most one session: opening it again in the same workspace returns that session, and a
// session that ended (its process exited, its turn failed) is cleared away by the next open, so no engine restart
// is needed to get another.
import type { LauncherInfo, LauncherView } from "./api-types.ts";
import { DEFAULT_LIMITS, LIMIT_BOUNDS, type LimitStore, type SessionLimits } from "./session-limits.ts";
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

type Held = { workspace: string; session: OwnedSession; clearing?: Promise<void> };
type Start = (workspace: string, limits: SessionLimits, recoveryToken?: string) => OwnedSession;
interface Recovery {
  candidate(): LauncherView["recovery"];
  forget(): void;
}
export class SessionLauncher {
  private readonly store?: LimitStore;
  readonly info: LauncherInfo;
  private readonly start: Start;
  private current?: Held;
  private readonly recovery?: Recovery;

  constructor(info: LauncherInfo, start: Start, store?: LimitStore, recovery?: Recovery) {
    this.recovery = recovery;
    this.store = store;
    this.info = info;
    this.start = start;
  }

  /** Stops a held session and forgets it. A stop that can't be confirmed keeps ownership, so nothing is orphaned. */
  private clear(held: Held) {
    held.clearing ??= Promise.resolve()
      .then(async () => {
        await held.session.stop();
        held.session.release();
        if (this.current === held) this.current = undefined;
      })
      .finally(() => {
        held.clearing = undefined;
      });
    return held.clearing;
  }

  /** Only a current selection can resume. Never accept a native session ID from a caller. */
  async recover(token: string): Promise<string> {
    const saved = this.recovery?.candidate();
    if (this.current || !saved || token !== saved.token) throw Error("The saved session is no longer available. Refresh Settings.");
    return this.launch(saved.workspace, token);
  }

  discard(token: string) {
    if (this.current || !this.recovery || this.recovery.candidate()?.token !== token)
      throw Error("The saved session is no longer available. Refresh Settings.");
    this.recovery.forget();
  }

  async open(folder: string): Promise<string> {
    return this.launch(folder);
  }

  private async launch(folder: string, token?: string): Promise<string> {
    const workspace = canonicalPath(folder);
    if (!workspace) throw new Error("Choose an existing workspace by its full path.");
    if (this.current?.clearing || this.current?.session.ended()) await this.clear(this.current);
    if (this.current && this.current.workspace !== workspace) throw new Error(`${this.info.name} is open in another workspace. Close that session first.`);
    if (!this.current && !token && this.recovery?.candidate()) throw Error("Recover or discard the saved session in the desktop app first.");
    this.current ??= { workspace, session: this.start(workspace, this.store?.get(this.info.id) ?? { ...DEFAULT_LIMITS }, token) };
    const held = this.current;
    try {
      await held.session.ready;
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
    if (this.current) await this.clear(this.current);
  }

  /** Explicit close also retires the bookmark, without deleting native history. */
  async close(): Promise<void> {
    const held = this.current;
    if (!held) return;
    await this.clear(held);
    if (!this.current) this.recovery?.forget();
  }

  setLimits(raw: unknown) {
    if (!this.store) return "This launcher has no configurable limits.";
    if (this.current) return "Close this session before changing its limits.";
    return this.store.set(this.info.id, raw);
  }

  view(owner = false): LauncherView {
    const info: LauncherInfo & Pick<LauncherView, "limits"> = { ...this.info };
    if (this.store) info.limits = { values: this.store.get(info.id), defaults: DEFAULT_LIMITS, bounds: LIMIT_BOUNDS, editable: owner && !this.current };
    const held = this.current;
    if (!held) {
      const recovery = owner && this.recovery?.candidate();
      return { ...info, session: null, ...(recovery ? { recovery } : {}) };
    }
    const key = held.session.key() ?? null;
    return { ...info, session: { workspace: held.workspace, key, state: held.session.ended() ? "closed" : key ? "open" : "starting" } };
  }
}
