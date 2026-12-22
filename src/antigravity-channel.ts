import { readFileSync } from "node:fs";
import { join } from "node:path";
import { antigravitySessions } from "./agents/antigravity.ts";
import { CHECK_IN_LIFETIME_MS, ClaudeChannel } from "./claude-channel.ts";

export class AntigravityChannel extends ClaudeChannel {
  private connected(now: number) {
    try {
      const { at } = JSON.parse(readFileSync(join(this.dir, "sidecar.json"), "utf8"));
      return typeof at === "number" && at <= now && now - at < CHECK_IN_LIFETIME_MS;
    } catch {
      return false;
    }
  }

  override canReach(id: string, now = Date.now()) {
    return this.connected(now) && antigravitySessions(1, id).length > 0;
  }

  override leave(id: string, text: string, promptId?: string) {
    if (text.length > 8_000 || text.includes("\0")) {
      return { error: "Antigravity replies must be at most 8,000 characters and contain no null characters." };
    }
    return super.leave(id, text, promptId);
  }

  override status(sessionId: string, id: string) {
    const receipt = super.status(sessionId, id);
    // Older helpers treated exit 0 as "started". There is no correlated step.
    return receipt?.state === "started"
      ? { id, state: "refused" as const, reason: "Delivery unconfirmed. Check the Antigravity conversation before sending again." }
      : receipt;
  }

  override reachable(now = Date.now()) {
    return new Set(this.connected(now) ? antigravitySessions(-1).map((s) => s.sessionId) : []);
  }
}
