import { randomUUID } from "node:crypto";
import { antigravitySessions, desktopConfirmation } from "./agents/antigravity.ts";
import type { ReplyStatus } from "./claude-channel.ts";
import type { WorkbenchReplies } from "./messaging/integration.ts";

// Required evidence from a scripted Desktop peer. The installed helper
// cannot currently attest either native message identity or terminal idle.
export interface DesktopPeer {
  index: string;
  authorized(session: string): boolean;
  turnActive(session: string): boolean | "unknown";
  submit(session: string, prompt: string, text: string): void;
  receipt(session: string, prompt: string): { session: string; prompt: string; message: string; finished: boolean } | undefined;
}

const unconfirmed = "Delivery unconfirmed. Check the conversation in Antigravity. This session is blocked until the engine restarts.";
type Attempt = {
  status: ReplyStatus;
  deadline: number;
  confirm?: (message: string) => boolean;
  message?: string;
};

// No delayed queue. Check authority at synchronous handoff. An ambiguous
// attempt blocks the conversation even after the confirmation window ends.
export function desktopReplies(peer: DesktopPeer, current: (session: string) => boolean, clock = () => performance.now()) {
  const pending = new Map<string, Attempt>();
  function observe(session: string, attempt: Attempt) {
    const { status, deadline } = attempt;
    if (status.state === "refused") return;
    if (status.state === "taken" && clock() >= deadline) {
      attempt.status = { id: status.id, state: "refused", reason: unconfirmed };
      attempt.confirm = undefined;
      return;
    }
    try {
      const ack = peer.receipt(session, status.id);
      if (!ack || ack.session !== session || ack.prompt !== status.id) return;
      if (status.state === "taken") {
        if (!attempt.confirm?.(ack.message) || clock() >= deadline) return;
        attempt.message = ack.message;
        attempt.confirm = undefined;
        attempt.status = { id: status.id, state: "started" };
      }
      if (ack.message === attempt.message && ack.finished === true && peer.turnActive(session) === false) pending.delete(session);
    } catch {} // Index being rewritten or peer unavailable. Never retry dispatch.
  }
  function turnActive(session: string) {
    const attempt = pending.get(session);
    if (attempt) observe(session, attempt);
    if (pending.has(session)) return attempt?.status.state === "refused" ? "unknown" : true;
    try {
      return peer.turnActive(session);
    } catch {
      return "unknown";
    }
  }
  const receipts = new Map<string, { session: string; attempt: Attempt }>();
  const replies: WorkbenchReplies = {
    send(session, text) {
      const words = text.trim();
      if (!words || /^[/@!]/.test(words) || text.includes("\0") || text.length > 8000 || !/^[\w-]{1,128}$/.test(session))
        return { error: "Invalid Desktop conversation or reply." };
      const id = randomUUID();
      try {
        if (!antigravitySessions(1, session, peer.index).length || turnActive(session) !== false)
          return { error: "The Desktop conversation is busy or its state is unavailable." };
        const confirm = desktopConfirmation(session, peer.index, words);
        if (!confirm || peer.turnActive(session) !== false || !current(session))
          return { error: "Desktop owner authorization or conversation evidence is unavailable." };
        const attempt: Attempt = { status: { id, state: "taken" }, deadline: clock() + 15000, confirm };
        pending.set(session, attempt);
        receipts.set(id, { session, attempt });
      } catch {
        return { error: "Desktop conversation evidence is unavailable." };
      }
      try {
        peer.submit(session, id, words);
      } catch {} // May already have been accepted. Observe exactly this attempt.
      return { id };
    },
    status(session, id) {
      const entry = receipts.get(id);
      if (entry?.session !== session) return;
      if (pending.get(session) === entry.attempt) observe(session, entry.attempt);
      return { ...entry.attempt.status };
    },
    tidy() {
      for (const [id, { session, attempt }] of receipts) {
        if (pending.get(session) === attempt) observe(session, attempt);
        if (clock() >= attempt.deadline + 600000) receipts.delete(id);
      }
    },
  };
  return { replies, turnActive };
}
