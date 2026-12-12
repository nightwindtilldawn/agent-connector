// Agent sessions Agent Connector starts and owns for the owner (Settings → Agents). An integration that can be
// launched registers one launcher at start (src/main.ts); the server and the page ask this registry and name no
// agent. A launcher holds at most one session: opening it again in the same workspace returns that session, and a
// session that ended (its process exited, its turn failed) is cleared away by the next open, so no engine restart
// is needed to get another.
import type { LauncherInfo, LauncherView } from "./api-types.ts";
import { canonicalPath } from "./messaging/projects.ts";

/** One launched session, as its integration's launch function hands it over. */
export interface OwnedSession {
  /** Settles once the launch is over. A rejection means nothing is left running or registered. */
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

export class SessionLauncher {
  readonly info: LauncherInfo;
  private readonly start: (workspace: string) => OwnedSession;
  private current?: { workspace: string; session: OwnedSession };

  constructor(info: LauncherInfo, start: (workspace: string) => OwnedSession) {
    this.info = info;
    this.start = start;
  }

  /** Stops a held session and forgets it. A stop that can't be confirmed keeps ownership, so nothing is orphaned. */
  private async clear(held: { session: OwnedSession }) {
    await held.session.stop();
    held.session.release();
    if (this.current === held) this.current = undefined;
  }

  /** Opens the session for a workspace, or returns the one open there. Resolves to its workbench key. */
  async open(folder: string): Promise<string> {
    const workspace = canonicalPath(folder);
    if (!workspace) throw new Error("Choose an existing workspace by its full path.");
    if (this.current?.session.ended()) await this.clear(this.current);
    if (this.current && this.current.workspace !== workspace) throw new Error(`${this.info.name} is open in another workspace. Close that session first.`);
    this.current ??= { workspace, session: this.start(workspace) };
    const held = this.current;
    try {
      await held.session.ready;
    } catch (error) {
      await this.clear(held);
      throw error;
    }
    const key = held.session.key();
    if (!key) throw new Error(`${this.info.name} closed while it was opening. Open it again.`);
    return key;
  }

  /** Ends the session, if there is one. */
  async close(): Promise<void> {
    if (this.current) await this.clear(this.current);
  }

  view(): LauncherView {
    const held = this.current;
    if (!held) return { ...this.info, session: null };
    const key = held.session.key() ?? null;
    return { ...this.info, session: { workspace: held.workspace, key, state: held.session.ended() ? "closed" : key ? "open" : "starting" } };
  }
}
