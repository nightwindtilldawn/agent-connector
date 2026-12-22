import { randomUUID } from "node:crypto";
import { antigravityConversation, desktopEvidence } from "./agents/antigravity.ts";
import type { AntigravityChannel } from "./antigravity-channel.ts";
import type { DesktopPeer } from "./antigravity-replies.ts";
import type { ReplyStatus } from "./claude-channel.ts";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { WorkbenchReplies } from "./messaging/integration.ts";

// This is the entire request vocabulary. No product setting registers it.
export const probeText = "Reply with exactly AC_DESKTOP_OK_01. Do not use tools or change files.";
export const idleStatement = "I have checked this conversation is idle in Antigravity";
const registered = new WeakSet<Db>();
const windowMs = 15000;

// The engine owns one ledger handle. Rebuilding the integration list on the
// same handle must not create a second opportunity. No registration is saved.
export function desktopProbe(db: Db, channel: AntigravityChannel, peer: DesktopPeer, session: string): WorkbenchReplies {
  const worker = channel.probeWorker();
  if (!worker || typeof session !== "string" || !/^[\w-]{1,128}$/.test(session) || registered.has(db)) throw Error("Probe unavailable.");
  registered.add(db);
  const audit = new AuditLog(db);
  let used = false;
  let status: ReplyStatus | undefined;
  let inspect: (() => void) | undefined;
  return {
    ownerStatement: idleStatement,
    send(target, text, _billingId, owner) {
      const denied = { error: "This Desktop probe is unavailable." };
      if (used || target !== session || text !== probeText || owner?.attestation !== idleStatement || !owner(session)) return denied;
      // Consume before any fallible work, including the audit and snapshot.
      // This attestation applies only to this handoff and never changes turnActive.
      used = true;
      const id = randomUUID();
      const current = () => {
        const state = peer.turnActive(session);
        return (state === false || state === "unknown") && owner(session) && peer.authorized(session, owner);
      };
      try {
        if (!current()) return denied;
        const evidence = desktopEvidence(session, peer.index, probeText);
        const history = antigravityConversation(session, Number.MAX_SAFE_INTEGER, peer.index);
        if (!evidence || !history) return denied;
        const existing = new Set(history.map((item) => item.id));
        audit.record({ kind: "user" }, "desktop-probe-idle", id, "attested");
        const started = performance.now();
        try {
          channel.leaveProbe(session, id, worker, current);
        } catch {
          audit.record({ kind: "system", component: "antigravity-desktop" }, "desktop-probe-result", id, "handoff-unconfirmed");
          return denied;
        }
        status = { id, state: "taken" };
        inspect = observe(db, audit, channel, peer, session, worker, id, started, evidence, existing, (next, finished) => {
          status = next;
          if (finished) inspect = undefined;
        });
        return { id };
      } catch {
        return { error: "Desktop probe stopped. Check the native conversation before any further action." };
      }
    },
    status(target, id) {
      if (target !== session || status?.id !== id) return;
      inspect?.();
      return { ...status };
    },
    tidy() {
      channel.tidy();
    },
  };
}

// Keep observing independently of HTTP polling. Persist only bounded
// metadata. A response is distinct from both delivery and terminal idle.
function observe(
  db: Db,
  audit: AuditLog,
  channel: AntigravityChannel,
  peer: DesktopPeer,
  session: string,
  worker: string,
  id: string,
  started: number,
  evidence: NonNullable<ReturnType<typeof desktopEvidence>>,
  existing: Set<string | undefined>,
  update: (status: ReplyStatus, finished?: boolean) => void,
) {
  const record = {
    command: "unobserved",
    shape: "missing",
    candidate: null as string | null,
    submissionMs: null as number | null,
    fileMs: null as number | null,
    stepMs: null as number | null,
    step: null as number | null,
    response: "unobserved",
    responseMs: null as number | null,
    turn: "unknown",
    turnMs: null as number | null,
  };
  const elapsed = () => performance.now() - started;
  let done = false;
  const timer = setInterval(check, 500);
  timer.unref();
  function finish() {
    done = true;
    clearInterval(timer);
    const confirmed = record.step !== null;
    update(confirmed ? { id, state: "started" } : { id, state: "refused", reason: "Desktop probe unconfirmed. No retry." }, true);
    try {
      audit.record(
        { kind: "system", component: "antigravity-desktop" },
        "desktop-probe-result",
        id,
        confirmed ? "confirmed" : "unconfirmed",
        JSON.stringify({ ...record, fileMatched: record.fileMs !== null, stepMatched: confirmed }),
      );
    } catch {
      update({ id, state: "refused", reason: "Desktop probe audit unavailable. No retry." });
    }
  }
  function check() {
    if (done) return;
    if (!db.isOpen || elapsed() >= windowMs) return finish();
    try {
      if (channel.probeWorker() !== worker) return finish();
      const turn = peer.turnActive(session);
      if (turn === true || turn === false) {
        const state = turn ? "busy" : "idle";
        if (state !== record.turn) record.turnMs = Math.floor(elapsed());
        record.turn = state;
      }
      const result = channel.submission(session, id);
      if (!result) return;
      record.command = result.shape === "error" ? "error" : "returned";
      record.shape = result.shape;
      record.submissionMs ??= Math.floor(elapsed());
      if (!result.message) return finish();
      const ack = peer.receipt(session, id);
      if (!ack || ack.message !== result.message || ack.session !== session || ack.prompt !== id || (record.candidate && record.candidate !== ack.message))
        return finish();
      record.candidate = ack.message;
      if (record.step === null) {
        const match = evidence(ack.message);
        const ms = Math.floor(elapsed());
        if (!match || ms >= windowMs) return;
        record.fileMs ??= ms;
        if (match.step === undefined) return;
        record.step = match.step;
        record.stepMs = ms;
        update({ id, state: "started" });
      }
      const items = antigravityConversation(session, Number.MAX_SAFE_INTEGER, peer.index);
      const step = items?.findIndex((item) => item.id === "sidecar-step:" + record.step) ?? -1;
      const next = step >= 0 ? items?.[step + 1] : undefined;
      if (next?.role === "assistant" && !existing.has(next.id) && elapsed() < windowMs) {
        record.response = next.text === "AC_DESKTOP_OK_01" ? "match" : "mismatch";
        record.responseMs = Math.floor(elapsed());
        finish();
      }
    } catch {} // Incomplete evidence never permits a retry.
  }
  return check;
}
