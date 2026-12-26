import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { antigravitySessions } from "./agents/antigravity.ts";
import { CHECK_IN_LIFETIME_MS, ClaudeChannel } from "./claude-channel.ts";

export class AntigravityChannel extends ClaudeChannel {
  private heartbeat(now: number) {
    try {
      const record = JSON.parse(readFileSync(join(this.dir, "sidecar.json"), "utf8"));
      if (Number.isSafeInteger(record.at) && record.at <= now && now - record.at < CHECK_IN_LIFETIME_MS) return record;
    } catch {} // missing or partially replaced heartbeat
  }

  matches(helper: string, server: string) {
    const record = this.heartbeat(Date.now());
    return record?.promptReceipts === true && record.helper === helper && record.server === server;
  }

  probeWorker(): string | undefined {
    const record = this.heartbeat(Date.now());
    if (record?.promptReceipts === true && typeof record.workerId === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(record.workerId))
      return record.workerId;
  }

  // Only the currently registered worker knows this command. It carries
  // no user-supplied text and cannot be taken by a restarted helper.
  leaveProbe(session: string, id: string, workerId: string, current: () => boolean) {
    if (![session, id].every((v) => /^[\w-]{1,128}$/.test(v))) throw Error("Invalid probe destination.");
    const folder = join(this.dir, "prompts", session);
    mkdirSync(folder, { recursive: true });
    if (!workerId || this.probeWorker() !== workerId || !current()) throw Error("Probe authority changed.");
    const at = Date.now();
    writeFileSync(join(folder, id + ".json"), JSON.stringify({ session, id, workerId, probe: true, at, expiresAt: at + 15000 }), { flag: "wx" });
  }

  override canReach(id: string, now = Date.now()) {
    return !!this.heartbeat(now) && antigravitySessions(1, id).length > 0;
  }

  override leave(id: string, text: string, promptId?: string) {
    if (text.length > 8_000 || text.includes("\0")) {
      return { error: "Antigravity replies must be at most 8,000 characters and contain no null characters." };
    }
    return super.leave(id, text, promptId);
  }

  // Receipt correlation, never proof of a native turn. Only the engine can
  // match the candidate to a fresh message file and transcript step.
  submission(session: string, prompt: string, now = Date.now()) {
    if (![session, prompt].every((value) => /^[\w-]{1,128}$/.test(value))) return;
    try {
      const r = JSON.parse(readFileSync(join(this.dir, "prompts", session, prompt + ".json"), "utf8"));
      if (
        r.session !== session ||
        r.prompt !== prompt ||
        r.id !== prompt ||
        r.startedAt !== undefined ||
        r.text !== undefined ||
        r.probe !== undefined ||
        !Number.isSafeInteger(r.takenAt) ||
        !Number.isSafeInteger(r.submittedAt) ||
        !Number.isSafeInteger(r.expiresAt) ||
        r.takenAt <= 0 ||
        r.takenAt > r.submittedAt ||
        r.submittedAt > now ||
        r.expiresAt <= now
      )
        return;
      const shape: unknown = r.shape;
      if (r.refused !== undefined) {
        if (shape === "empty" || shape === "error" || shape === "unrecognized") return { shape, submittedAt: Number(r.submittedAt) };
        return;
      }
      if (r.finished !== false || typeof r.message !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(r.message)) return;
      return {
        shape: typeof shape === "string" && ["text", "string", "id", "messageId"].includes(shape) ? shape : "unknown",
        submittedAt: Number(r.submittedAt),
        message: String(r.message),
      };
    } catch {
      return;
    }
  }

  candidate(session: string, prompt: string, now = Date.now()) {
    const result = this.submission(session, prompt, now);
    if (result?.message) return { session, prompt, message: result.message, finished: false };
  }

  // `status` is this read, without what it throws.
  override read(sessionId: string, id: string) {
    const receipt = super.read(sessionId, id);
    // Older helpers treated exit 0 as "started". There is no correlated step.
    return receipt?.state === "started"
      ? { id, state: "refused" as const, reason: "Delivery unconfirmed. Check the Antigravity conversation before sending again." }
      : receipt;
  }

  override reachable(now = Date.now()) {
    return new Set(this.heartbeat(now) ? antigravitySessions(-1).map((s) => s.sessionId) : []);
  }
}
