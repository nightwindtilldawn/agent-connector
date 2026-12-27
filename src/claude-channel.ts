// The folder Agent Connector shares with its Claude Code plugin
// (claude-plugin/hooks/register.ts). Sessions running the plugin check in
// under sessions/; words for a session are left under prompts/<session>/ and
// the plugin submits them as the user's next message once the session is idle.
// A request to stop the running turn is left under stops/<session>/; a plugin
// that can act on it says so in its check-in (`features: ["stop"]`).
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, renameSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A session that has not checked in for this long is not running the plugin. */
export const CHECK_IN_LIFETIME_MS = 20_000;
/** Words nobody took within this time expire. */
export const PROMPT_LIFETIME_MS = 60 * 60 * 1000;
/** Settled prompt files are removed after this long. */
const KEEP_SETTLED_MS = 10 * 60 * 1000;
/**
 * A prompt file that was read and isn't whole is being written, for a moment. One that this engine has seen so, with
 * the same contents, for this long never will be whole. A file that couldn't be read at all says nothing of that.
 */
const KEEP_MALFORMED_MS = 5 * 60 * 1000;

export type ReplyState = "waiting" | "taken" | "started" | "refused";

export interface ReplyStatus {
  id: string;
  state: ReplyState;
  reason?: string;
}

/** Absence is normal after cleanup. Permission errors and partial writes must remain retryable. */
function readPrompt(path: string) {
  try {
    const prompt = JSON.parse(readFileSync(path, "utf8"));
    if (!prompt || typeof prompt !== "object" || Array.isArray(prompt)) throw new Error("Unreadable channel prompt.");
    return prompt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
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

  /** Prompt files `tidy` read and found not whole: what was in them, and since when by the time `tidy` was given. */
  private readonly malformed = new Map<string, { text: string; since: number }>();
  /** A plugin overwrites its check-in in place. Give each submission its own bounded grace on a partial read. */
  private readonly unreadable = new Map<string, number>();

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

  /**
   * What a session's plugin last wrote of it: when it checked in, and with which process, or when it said the session
   * ended. Undefined when it wrote nothing that can be read.
   */
  lastCheckIn(sessionId: string): { at: number; pid?: number } | { ended: number } | undefined {
    if (!validId(sessionId)) return undefined;
    try {
      const v = JSON.parse(readFileSync(join(this.dir, "sessions", `${sessionId}.json`), "utf8"));
      if (typeof v.ended === "number") return { ended: v.ended };
      if (typeof v.at !== "number") return undefined;
      return { at: v.at, ...(Number.isSafeInteger(v.host) && v.host > 0 && { pid: v.host }) };
    } catch {
      return undefined;
    }
  }

  canReach(id: string, now = Date.now()) {
    return this.reachable(now).has(id);
  }

  /** Used only to defer expiry. A readable check-in must name this exact submission. */
  submitting(sessionId: string, id: string, now: number): boolean {
    if (!validId(sessionId) || !validId(id)) return false;
    const key = `${sessionId}:${id}`;
    try {
      const v = JSON.parse(readFileSync(join(this.dir, "sessions", `${sessionId}.json`), "utf8"));
      this.unreadable.delete(key);
      return (
        typeof v?.at === "number" &&
        v.ended === undefined &&
        // The pass samples its clock before reading the file. Allow a check-in during this pass.
        v.at <= now + 1000 &&
        now - v.at < CHECK_IN_LIFETIME_MS &&
        Array.isArray(v.pending) &&
        v.pending.includes(id)
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      const since = this.unreadable.get(key) ?? now;
      this.unreadable.set(key, since);
      return now >= since && now - since < CHECK_IN_LIFETIME_MS;
    }
  }

  /** Allow cleanup's grace interval for a late receipt before considering a quiet channel overdue. */
  get pendingTimeoutMs() {
    return this.promptLifetime + KEEP_SETTLED_MS;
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

  /** Where words left for a session stand, as the plugin wrote it. Never throws: what can't be read has no status. */
  status(sessionId: string, id: string): ReplyStatus | undefined {
    try {
      return this.read(sessionId, id);
    } catch {
      return undefined;
    }
  }

  /** As `status`, but throws when what is there can't be read now, a half-written file for one: nothing only for what isn't there. */
  read(sessionId: string, id: string): ReplyStatus | undefined {
    if (!validId(sessionId) || !validId(id)) return undefined;
    const path = join(this.dir, "prompts", sessionId, id + ".json");
    const v = readPrompt(path) ?? readPrompt(path + ".purging");
    if (!v) return undefined;
    if (v.refused !== undefined) return { id, state: "refused", reason: plainReason(String(v.refused)) };
    if (v.startedAt !== undefined) return { id, state: "started" };
    if (v.takenAt !== undefined) return { id, state: "taken" };
    return { id, state: "waiting" };
  }

  /**
   * Detach the payload before inspecting it. A plugin with a copy in memory can still publish
   * a receipt at the original path. Never overwrite it or turn deletion into a refusal.
   */
  purge(sessionId: string, id: string): void {
    if (!validId(sessionId) || !validId(id)) throw new Error("Invalid channel cleanup target.");
    const path = join(this.dir, "prompts", sessionId, id + ".json");
    const detached = path + ".purging";
    // Finish an interrupted cleanup first. Only the engine writes the detached file.
    const finish = (prompt: Record<string, unknown>) => {
      if (prompt.startedAt !== undefined || prompt.refused !== undefined || prompt.takenAt !== undefined) {
        const receipt = { id, at: prompt.at, takenAt: prompt.takenAt, startedAt: prompt.startedAt, refused: prompt.refused, expiresAt: prompt.expiresAt };
        const temp = detached + ".receipt";
        writeFileSync(temp, JSON.stringify(receipt));
        try {
          // Install a complete receipt only when the runtime hasn't already published a newer one.
          linkSync(temp, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        } finally {
          rmSync(temp, { force: true });
        }
      }
      rmSync(detached);
    };
    const previous = readPrompt(detached);
    if (previous) finish(previous);
    if (typeof readPrompt(path)?.text !== "string") return;
    try {
      renameSync(path, detached);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    // The claim may have won the race between the first read and the rename.
    finish(readPrompt(detached));
    if (typeof readPrompt(path)?.text === "string") throw new Error("Channel cleanup needs a retry.");
  }

  /** Remove a stale file only if it still holds what we saw. A newer receipt wins. */
  private drop(path: string, text: string) {
    try {
      if (readFileSync(path, "utf8") === text) rmSync(path, { force: true });
    } catch {} // in use: next tidy
  }

  /** Removes settled prompt files and check-ins of sessions long gone. */
  tidy(now = Date.now()) {
    const remove = (path: string, age: number) => {
      try {
        if (now - statSync(path).mtimeMs > age) rmSync(path, { force: true });
      } catch {} // gone already, or in use: next tidy
    };
    const broken = new Set<string>();
    try {
      for (const session of readdirSync(join(this.dir, "prompts"))) {
        const folder = join(this.dir, "prompts", session);
        for (const name of readdirSync(folder)) {
          if (!name.endsWith(".json")) continue;
          const path = join(folder, name);
          let text: string;
          try {
            text = readFileSync(path, "utf8");
          } catch {
            // Gone already, or another program holds it: next tidy. It may be a whole prompt that nobody has taken,
            // so that it couldn't be read is never a reason to remove it, however old it is.
            continue;
          }
          try {
            const v = JSON.parse(text);
            const settled = v.startedAt !== undefined || v.refused !== undefined;
            if (settled) remove(path, KEEP_SETTLED_MS);
            else {
              // Older Claude plugins dropped expiresAt on claim. Bound those receipts too, without guessing an
              // expiry for unclaimed words. A plugin can still publish a definitive result after cleanup.
              const expiresAt = v.expiresAt ?? (typeof v.takenAt === "number" ? v.takenAt + this.promptLifetime : undefined);
              if (typeof expiresAt === "number" && expiresAt + KEEP_SETTLED_MS < now && !this.submitting(session, name.slice(0, -5), now)) {
                this.drop(path, text);
              }
            }
          } catch {
            // Being written: next tidy. A write that never finished is no receipt and tells nobody anything: once it
            // is gone, whoever asks about the prompt hears that nothing is known of it, and settles it that way.
            broken.add(path);
            const seen = this.malformed.get(path);
            if (seen?.text !== text || now < seen.since) this.malformed.set(path, { text, since: now });
            else if (now - seen.since >= KEEP_MALFORMED_MS) this.drop(path, text);
          }
        }
      }
    } catch {} // no replies/ folder yet
    for (const path of this.malformed.keys()) if (!broken.has(path)) this.malformed.delete(path);
    for (const [key, since] of this.unreadable) if (now < since || now - since >= 24 * 60 * 60 * 1000) this.unreadable.delete(key);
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
