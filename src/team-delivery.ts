// A run is inferred from a session's live work, never from message text, a thread tag or a project label.
import type { Db } from "./db.ts";
import type { DeliveryIntent, DeliveryRequest, LimitRefusal } from "./messaging/limiters.ts";
import { sessionKey } from "./messaging/principal.ts";
import { executionMode, participantRuns, participationEpoch } from "./team-execution.ts";
import { readTransaction } from "./transaction.ts";

type Binding = {
  recipient: string;
  run: string | null;
  recipient_epoch: number;
  sender: string | null;
  sender_run: string | null;
  sender_epoch: number;
};

const changed = (): LimitRefusal => ({
  ok: false,
  reason: "The original Team assignment cannot be confirmed. Check the current participants and start a new exchange.",
});

// Leaving a workstream does not make its outstanding prompt ordinary traffic. Exclude just this delivery
// when rechecking it: its accepted journal row is itself a hold, even after all prior work has drained.
function unavailable(db: Db, session: string, message?: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM team_unavailable WHERE session = ? AND previous IS NOT NULL AND (message IS NULL OR message IS NOT ?)")
    .get(session, message ?? null);
}

function live(db: Db, { from, to }: DeliveryIntent, message?: string): Binding | null {
  const recipient = sessionKey(to);
  const sender = from.kind === "agent-session" ? sessionKey(from) : null;
  const toRuns = participantRuns(db, recipient);
  const fromRuns = sender ? participantRuns(db, sender) : [];
  if (toRuns.length > 1 || fromRuns.length > 1) return null;
  const b = {
    recipient,
    run: toRuns[0] ?? null,
    recipient_epoch: participationEpoch(db, recipient),
    sender,
    sender_run: fromRuns[0] ?? null,
    sender_epoch: sender ? participationEpoch(db, sender) : 0,
  };
  if (!b.run && b.recipient_epoch && unavailable(db, recipient, message)) return null;
  if (sender && !b.sender_run && b.sender_epoch && unavailable(db, sender)) return null;
  return b;
}

function stored(db: Db, message: string): Binding | undefined {
  return db.prepare("SELECT * FROM team_delivery_bindings WHERE message = ?").get(message) as Binding | undefined;
}

// No row is a positive observation of no participation on either side, at both sessions' original generation.
// This also describes pre-upgrade messages. Normal messaging in a project that never opted in writes nothing extra.
function initial(b: Binding): boolean {
  return !b.run && !b.sender_run && !b.recipient_epoch && !b.sender_epoch;
}

function matches(b: Binding, old: Binding | undefined, reply = false): boolean {
  if (!old) return initial(b);
  return reply
    ? b.recipient === old.sender &&
        b.run === old.sender_run &&
        b.recipient_epoch === old.sender_epoch &&
        b.sender === old.recipient &&
        b.sender_run === old.run &&
        b.sender_epoch === old.recipient_epoch
    : b.recipient === old.recipient &&
        b.run === old.run &&
        b.recipient_epoch === old.recipient_epoch &&
        b.sender === old.sender &&
        b.sender_run === old.sender_run &&
        b.sender_epoch === old.sender_epoch;
}

/** Capture before the first await, then validate and bind in the transaction that holds or accepts the message. */
export function captureDelivery(db: Db, intent: DeliveryIntent): (id: string) => LimitRefusal | null {
  if (intent.from.kind === "user") return () => null;
  const original = db.isTransaction ? live(db, intent) : readTransaction(db, () => live(db, intent));
  return (message) => {
    const b = live(db, intent);
    if (!original || !b || !matches(b, original)) return changed();
    if (intent.resendOf && !matches(b, stored(db, intent.resendOf))) return changed();
    if (intent.replyTo && !matches(b, stored(db, intent.replyTo), true)) return changed();
    if (intent.noticeKey) {
      // Messenger and the owner of the engine key have already checked the notice. Before a debit, prove it
      // belongs to the same run that still owns the recipient. The sender's accepted callback checks the debit.
      const wake = db
        .prepare(`SELECT w.run, r.project FROM team_wakes w JOIN team_runs r ON r.id = w.run
        WHERE w.id = ? AND w.recipient = ? AND w.state = 'waiting' AND r.state <> 'ended'`)
        .get(intent.noticeKey, b.recipient) as { run: string; project: string } | undefined;
      if ((b.run || (wake && executionMode(db, wake.project) === "workstreams")) && wake?.run !== b.run) return changed();
    }
    if (!initial(b))
      db.prepare(`INSERT INTO team_delivery_bindings(message, recipient, run, recipient_epoch, sender, sender_run, sender_epoch)
                  VALUES (?, ?, ?, ?, ?, ?, ?)`).run(message, b.recipient, b.run, b.recipient_epoch, b.sender, b.sender_run, b.sender_epoch);
    return null;
  };
}

export function boundDelivery(db: Db, message: string): boolean {
  const b = stored(db, message);
  return !!(b?.run || b?.sender_run);
}

/** Re-read *both* endpoints, even after a run ended and even if no runs are left. */
export function deliveryBinding(db: Db, request: DeliveryRequest): Binding | LimitRefusal {
  const b = live(db, request, request.messageId);
  return b && matches(b, stored(db, request.messageId)) ? b : changed();
}

export function validateDelivery(db: Db, request: DeliveryRequest): LimitRefusal | null {
  if (request.from.kind === "user") return null;
  const b = deliveryBinding(db, request);
  if ("ok" in b) return b;
  return placementRefusal(db, b, request);
}

/** A live association is not a substitute for proving where its session works now. */
export function placementRefusal(db: Db, b: Binding, request: DeliveryRequest): LimitRefusal | null {
  for (const run of [b.run, b.sender_run]) {
    if (!run) continue;
    const current = db.prepare("SELECT project FROM team_runs WHERE id = ? AND state <> 'ended'").get(run) as { project: string } | undefined;
    if (!current || executionMode(db, current.project) !== "workstreams") return changed();
  }
  const placed = (run: string, where: ReturnType<DeliveryRequest["where"]> | undefined) =>
    where &&
    where.projects.length === 1 &&
    where.project === where.projects[0] &&
    db.prepare("SELECT 1 FROM team_runs WHERE id = ? AND project = ?").get(run, where.project);
  if ((b.run && !placed(b.run, request.where())) || (b.sender_run && !placed(b.sender_run, request.whereFrom?.()))) {
    return { ok: false, forNow: true, reason: "Cannot confirm both sessions are in their original Team projects. Check their folders before retrying." };
  }
  return null;
}
