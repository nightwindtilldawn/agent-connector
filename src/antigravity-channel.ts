import { readFileSync } from "node:fs";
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
  candidate(session: string, prompt: string, now = Date.now()) {
    if (![session, prompt].every((value) => /^[\w-]{1,128}$/.test(value))) return;
    try {
      const r = JSON.parse(readFileSync(join(this.dir, "prompts", session, prompt + ".json"), "utf8"));
      if (
        r.session !== session ||
        r.prompt !== prompt ||
        r.id !== prompt ||
        r.finished !== false ||
        r.refused !== undefined ||
        r.startedAt !== undefined ||
        r.text !== undefined ||
        !Number.isSafeInteger(r.takenAt) ||
        !Number.isSafeInteger(r.submittedAt) ||
        !Number.isSafeInteger(r.expiresAt) ||
        r.takenAt <= 0 ||
        r.takenAt > r.submittedAt ||
        r.submittedAt > now ||
        r.expiresAt <= now ||
        typeof r.message !== "string" ||
        !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(r.message)
      )
        return;
      return { session, prompt, message: r.message as string, finished: false };
    } catch {
      return;
    }
  }

  override status(sessionId: string, id: string) {
    const receipt = super.status(sessionId, id);
    // Older helpers treated exit 0 as "started". There is no correlated step.
    return receipt?.state === "started"
      ? { id, state: "refused" as const, reason: "Delivery unconfirmed. Check the Antigravity conversation before sending again." }
      : receipt;
  }

  override reachable(now = Date.now()) {
    return new Set(this.heartbeat(now) ? antigravitySessions(-1).map((s) => s.sessionId) : []);
  }
}
