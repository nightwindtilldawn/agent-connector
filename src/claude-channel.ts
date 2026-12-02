// The folder Agent Connector shares with its Claude Code plugin
// (claude-plugin/hooks/register.ts). Sessions running the plugin check in
// under sessions/; words for a session are left under prompts/<session>/ and
// the plugin submits them as the user's next message once the session is idle.
// A request to stop the running turn is left under stops/<session>/; a plugin
// that can act on it says so in its check-in (`features: ["stop"]`).
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A session that has not checked in for this long is not running the plugin. */
export const CHECK_IN_LIFETIME_MS = 20_000;
/** Words nobody took within this time expire. */
export const PROMPT_LIFETIME_MS = 60 * 60 * 1000;
/** Settled prompt files are removed after this long. */
const KEEP_SETTLED_MS = 10 * 60 * 1000;

export type ReplyState = "waiting" | "taken" | "started" | "refused";

export interface ReplyStatus {
  id: string;
  state: ReplyState;
  reason?: string;
}

const validId = (s: string) => /^[\w-]{1,128}$/.test(s);

/**
 * Claude Code refuses input a plugin submits after any stop (Esc, its remote control, or a plugin's
 * $.turn.abort) until someone types in the session. Its own words for it, and how Agent Connector says it.
 */
const HELD_AFTER_STOP = /session was stopped and nobody has sent input since/i;
export const HELD_AFTER_STOP_NOTE = "Claude Code holds messages from Agent Connector after a stop until you type in its terminal.";
const plainReason = (reason: string) => (HELD_AFTER_STOP.test(reason) ? HELD_AFTER_STOP_NOTE : reason);

export class ClaudeChannel {
  readonly dir: string;

  private readonly promptLifetime: number;

  constructor(dir: string, promptLifetime = PROMPT_LIFETIME_MS) {
    this.dir = dir;
    this.promptLifetime = promptLifetime;
  }

  /** Session ids whose plugin checked in recently and has not said it ended. */
  reachable(now = Date.now()): Set<string> {
    const out = new Set<string>();
    let names: string[];
    try {
      names = readdirSync(join(this.dir, "sessions"));
    } catch {
      return out;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const v = JSON.parse(readFileSync(join(this.dir, "sessions", name), "utf8"));
        if (typeof v.at === "number" && v.ended === undefined && now - v.at < CHECK_IN_LIFETIME_MS) out.add(name.slice(0, -5));
      } catch {
        // being rewritten: read it next time
      }
    }
    return out;
  }

  canReach(id: string, now = Date.now()) {
    return this.reachable(now).has(id);
  }

  /** Whether the session's plugin checked in recently and announced `feature` (e.g. "stop"). */
  supports(sessionId: string, feature: string, now = Date.now()): boolean {
    if (!validId(sessionId)) return false;
    try {
      const v = JSON.parse(readFileSync(join(this.dir, "sessions", `${sessionId}.json`), "utf8"));
      return (
        typeof v.at === "number" && v.ended === undefined && now - v.at < CHECK_IN_LIFETIME_MS && Array.isArray(v.features) && v.features.includes(feature)
      );
    } catch {
      return false;
    }
  }

  /** Asks the plugin to stop the turn running now. Returns the request's id, or why not. */
  requestStop(sessionId: string, now = Date.now()): { id: string } | { error: string } {
    if (!validId(sessionId)) return { error: "Not a session id." };
    if (!this.supports(sessionId, "stop", now))
      return { error: "This session's Agent Connector plugin can't stop a turn: reload its plugins (/reload-plugins)." };
    const id = randomUUID();
    const folder = join(this.dir, "stops", sessionId);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${id}.json`), JSON.stringify({ id, at: now }));
    return { id };
  }

  /** Where a stop request stands, as the plugin wrote it. */
  stopStatus(sessionId: string, id: string): { state: "waiting" | "stopped" | "refused"; reason?: string } | undefined {
    if (!validId(sessionId) || !validId(id)) return undefined;
    try {
      const v = JSON.parse(readFileSync(join(this.dir, "stops", sessionId, `${id}.json`), "utf8"));
      if (v.refused !== undefined) return { state: "refused", reason: String(v.refused) };
      if (v.stoppedAt !== undefined) return { state: "stopped" };
      return { state: "waiting" };
    } catch {
      return undefined;
    }
  }

  /** Leaves words for a session. Returns the prompt id (`id` when given, e.g. a messaging journal id), or an error message. */
  leave(sessionId: string, text: string, id: string = randomUUID()): { id: string } | { error: string } {
    const words = text.trim();
    if (!validId(sessionId)) return { error: "Not a session id." };
    if (!validId(id)) return { error: "Not a prompt id." };
    if (!words) return { error: "Nothing to send." };
    if (words.startsWith("/")) return { error: "Slash commands can't be sent from here; type them in the terminal." };
    if (!this.canReach(sessionId)) {
      return { error: "This session isn't reachable: it isn't running, or the Agent Connector plugin isn't loaded in it." };
    }
    const folder = join(this.dir, "prompts", sessionId);
    mkdirSync(folder, { recursive: true });
    const at = Date.now();
    writeFileSync(join(folder, `${id}.json`), JSON.stringify({ id, text: words, at, expiresAt: at + this.promptLifetime }));
    return { id };
  }

  /** Where words left for a session stand, as the plugin wrote it. */
  status(sessionId: string, id: string): ReplyStatus | undefined {
    if (!validId(sessionId) || !validId(id)) return undefined;
    try {
      const v = JSON.parse(readFileSync(join(this.dir, "prompts", sessionId, `${id}.json`), "utf8"));
      if (v.refused !== undefined) return { id, state: "refused", reason: plainReason(String(v.refused)) };
      if (v.startedAt !== undefined) return { id, state: "started" };
      if (v.takenAt !== undefined) return { id, state: "taken" };
      return { id, state: "waiting" };
    } catch {
      return undefined;
    }
  }

  /**
   * The user's purge (docs/stage-7-design.md §7.9): removes the text of these prompts wherever it's still kept. The
   * plugin drops a prompt's text when it claims it, so only unclaimed prompts hold any; each is settled as refused
   * (the shape the plugin writes for an expired one), so it's never sent. Returns how many held text.
   *
   * Known edge: the plugin claims a prompt by rewriting its file. If it claims one between this read and write, the
   * file is overwritten as refused though Claude Code took it, and the journal shows `failed` for a message that
   * arrived. The text is gone either way (no privacy cost); only the delivery record is pessimistic.
   */
  purge(ids: string[], now = Date.now()): number {
    const wanted = new Set(ids.filter(validId).map((id) => `${id}.json`));
    let cleared = 0;
    let sessions: string[] = [];
    try {
      sessions = readdirSync(join(this.dir, "prompts"));
    } catch {
      return 0; // no prompts folder yet
    }
    for (const session of sessions) {
      let names: string[] = [];
      try {
        names = readdirSync(join(this.dir, "prompts", session));
      } catch {
        continue;
      }
      for (const name of names) {
        if (!wanted.has(name)) continue;
        const path = join(this.dir, "prompts", session, name);
        try {
          const v = JSON.parse(readFileSync(path, "utf8"));
          if (typeof v.text !== "string") continue;
          writeFileSync(path, JSON.stringify({ id: v.id, at: v.at, takenAt: now, refused: "Removed by the user's purge before Claude Code took it." }));
          cleared++;
        } catch {} // gone already
      }
    }
    return cleared;
  }

  /** Removes settled prompt files and check-ins of sessions long gone. */
  tidy(now = Date.now()) {
    const remove = (path: string, age: number) => {
      try {
        if (now - statSync(path).mtimeMs > age) rmSync(path, { force: true });
      } catch {} // gone already, or in use: next tidy
    };
    try {
      for (const session of readdirSync(join(this.dir, "prompts"))) {
        const folder = join(this.dir, "prompts", session);
        for (const name of readdirSync(folder)) {
          const path = join(folder, name);
          try {
            const v = JSON.parse(readFileSync(path, "utf8"));
            const settled = v.startedAt !== undefined || v.refused !== undefined;
            if (settled) remove(path, KEEP_SETTLED_MS);
            else if (typeof v.expiresAt === "number" && v.expiresAt + KEEP_SETTLED_MS < now) rmSync(path, { force: true });
          } catch {} // being written: next tidy
        }
      }
    } catch {} // no replies/ folder yet
    try {
      for (const session of readdirSync(join(this.dir, "stops"))) {
        const folder = join(this.dir, "stops", session);
        for (const name of readdirSync(folder)) remove(join(folder, name), KEEP_SETTLED_MS);
      }
    } catch {} // no stops/ folder yet
    try {
      for (const name of readdirSync(join(this.dir, "sessions"))) remove(join(this.dir, "sessions", name), 24 * 60 * 60 * 1000);
    } catch {} // no sessions/ folder yet
  }
}
