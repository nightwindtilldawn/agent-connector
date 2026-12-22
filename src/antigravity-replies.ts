import { randomUUID } from "node:crypto";
import { antigravityDb, antigravitySessions, desktopConfirmation } from "./agents/antigravity.ts";
import { antigravityDesktopServer, antigravityHelper } from "./agents/native-locations.ts";
import type { AntigravityChannel } from "./antigravity-channel.ts";
import { pinInstallation } from "./windows-installation.ts";
import type { ReplyStatus } from "./claude-channel.ts";
import type { WorkbenchReplies } from "./messaging/integration.ts";

type OwnerCheck = (session: string) => boolean;

// The current installed helper can return candidate IDs, never terminal idle.
export interface DesktopPeer {
  index: string;
  authorized(session: string, ownerCurrent?: OwnerCheck): boolean;
  turnActive(session: string): boolean | "unknown";
  submit(session: string, prompt: string, text: string, ownerCurrent?: OwnerCheck): void;
  receipt(session: string, prompt: string): { session: string; prompt: string; message: string; finished: boolean } | undefined;
}

// Select the installed copies once per registration. A heartbeat is a
// compatibility hint only. It cannot qualify an image, account or turn.
export function installedDesktopPeer(channel: AntigravityChannel, billingCurrent: () => boolean): DesktopPeer {
  const pin = (locate: () => string) =>
    pinInstallation(() => {
      const path = locate();
      return /^[a-z]:\\/i.test(path) ? path : undefined;
    });
  const worker = pin(antigravityHelper);
  const server = pin(antigravityDesktopServer);
  const index = antigravityDb();
  const current = () => worker.current() && server.current() && index === antigravityDb() && channel.matches(worker.exe, server.exe);
  function authorized(session: string, ownerCurrent?: OwnerCheck) {
    return ownerCurrent?.(session) === true && billingCurrent() && current() && channel.canReach(session);
  }
  function turnActive(_session: string): boolean | "unknown" {
    // Neither stdout nor the heartbeat reports conversation-specific idle.
    return "unknown";
  }
  return {
    index,
    authorized,
    turnActive,
    submit(session, prompt, text, ownerCurrent) {
      if (!authorized(session, ownerCurrent) || turnActive(session) !== false) throw Error("Desktop handoff blocked.");
      const result = channel.leave(session, text, prompt);
      if ("error" in result || result.id !== prompt) throw Error("Desktop handoff unconfirmed.");
    },
    receipt: (session, prompt) => (current() ? channel.candidate(session, prompt) : undefined),
  };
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
export function desktopReplies(peer: DesktopPeer, current: (session: string, ownerCurrent?: OwnerCheck) => boolean, clock = () => performance.now()) {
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
    send(session, text, _billingId, ownerCurrent) {
      const words = text.trim();
      if (!words || /^[/@!]/.test(words) || text.includes("\0") || text.length > 8000 || !/^[\w-]{1,128}$/.test(session))
        return { error: "Invalid Desktop conversation or reply." };
      const id = randomUUID();
      try {
        if (!antigravitySessions(1, session, peer.index).length || turnActive(session) !== false)
          return { error: "The Desktop conversation is busy or its state is unavailable." };
        const confirm = desktopConfirmation(session, peer.index, words);
        if (!confirm || peer.turnActive(session) !== false || !current(session, ownerCurrent))
          return { error: "Desktop owner authorization or conversation evidence is unavailable." };
        const attempt: Attempt = { status: { id, state: "taken" }, deadline: clock() + 15000, confirm };
        pending.set(session, attempt);
        receipts.set(id, { session, attempt });
      } catch {
        return { error: "Desktop conversation evidence is unavailable." };
      }
      try {
        peer.submit(session, id, words, ownerCurrent);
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
