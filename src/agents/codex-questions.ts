// Codex's questions: the Codex app's `request_user_input_async` tool, which
// asks the person something without stopping the turn. Its rollout records
// each one as an AgentMessage item with `questions` (`delivery: "async"`),
// keyed by the tool call's id; the answer is a user message wrapped in
// <send_user_message_question_reply>, naming each question as
// ["request_user_input_async", <call id>, <index>]. That is how the Codex app
// itself words a reply (and how agent-hud-open's platform/src/clients/codex/
// desktop/{pending,reply}.rs words it). A question stays open after its turn
// ends; any later message from the person closes it, as Codex then goes on
// from that message. A reply is queued as the thread's next message
// (`thread/queue/add`), so a turn still running takes it once it ends.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { Billing } from "../billing.ts";
import type { Db } from "../db.ts";
import type { RequestView } from "../api-types.ts";
import type { Requests } from "../requests.ts";
import type { Decision, ParsedRequest } from "./claude-requests.ts";
import { codexIsArchived, codexIsReviewer, userWords } from "./codex.ts";
import { clientIdOf, logHasClientId, codexEnqueue, codexQueueBilling } from "./codex-send.ts";
import { logOnce, recovered } from "../log-once.ts";

const TOOL = "request_user_input_async";
const OPEN = "<send_user_message_question_reply>";
const CLOSE = "</send_user_message_question_reply>";
/** How much of a log's end is read for questions. */
const TAIL = 2 * 1024 * 1024;
/** Questions older than this are not shown. */
const MAX_AGE = 24 * 60 * 60 * 1000;

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export interface CodexAsk {
  callId: string;
  thread?: string;
  turnId?: string;
  at: number;
  questions: Array<{ title: string; options: string[] }>;
}

/** The key Codex names a question by in its reply. */
export const questionKey = (callId: string, index: number) => JSON.stringify([TOOL, callId, index]);

/** Whether a log line is a message from the person (a question reply included). */
function fromPerson(v: any): boolean {
  const p = v?.payload ?? {};
  if (v?.type === "response_item") return p.type === "message" && p.role === "user" && userWords(p);
  if (v?.type === "event_msg") return p.type === "user_message" || (p.type === "item_completed" && p.item?.type === "UserMessage");
  return false;
}

/** The question set a log line asks, if it asks one. */
function askOf(v: any): CodexAsk | undefined {
  const p = v?.payload ?? {};
  if (v?.type !== "event_msg" || p.type !== "item_completed" || p.item?.type !== "AgentMessage") return undefined;
  const item = p.item;
  if (item.delivery !== "async") return undefined;
  const callId = str(item.id);
  if (!callId || !Array.isArray(item.questions) || !item.questions.length) return undefined;
  const questions: CodexAsk["questions"] = [];
  for (const q of item.questions) {
    const title = str(q?.title);
    if (!title) return undefined;
    const options =
      q.options == null
        ? []
        : Array.isArray(q.options) && q.options.every((o: unknown) => typeof o === "string")
          ? q.options.map((o: string) => o.trim()).filter(Boolean)
          : undefined;
    if (!options) return undefined;
    questions.push({ title, options });
  }
  const at = Date.parse(v.timestamp);
  return { callId, thread: str(p.thread_id), turnId: str(p.turn_id), at: Number.isFinite(at) ? at : 0, questions };
}

/** The questions still waiting at the end of a log's text: those after the person's last message. */
export function openQuestions(text: string): CodexAsk[] {
  let asks: CodexAsk[] = [];
  for (const line of text.split("\n")) {
    // Cheap checks first: most lines are neither.
    const maybeAsk = line.includes('"AgentMessage"') && line.includes('"questions"');
    const maybePerson = line.includes('"role":"user"') || line.includes('"user_message"') || line.includes('"UserMessage"');
    if (!maybeAsk && !maybePerson) continue;
    let v: any;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (fromPerson(v)) asks = [];
    else {
      const ask = askOf(v);
      if (ask && !asks.some((a) => a.callId === ask.callId)) asks.push(ask);
    }
  }
  return asks;
}

/** The end of a file, from its first whole line. */
function tail(file: string): string {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    const text = buf.toString("utf8");
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } finally {
    closeSync(fd);
  }
}

/** The card for a question set. */
export function questionCard(sessionId: string, cwd: string | undefined, ask: CodexAsk): ParsedRequest {
  const repeated = new Set(ask.questions.map((a) => a.title)).size !== ask.questions.length;
  return {
    kind: "question",
    sessionId,
    cwd,
    toolName: "Question",
    // The questions are in the card body; the head says who asks, as Claude Code's cards do.
    summary: "Codex has a question",
    questions: ask.questions.map((q, i) => ({
      ...(repeated ? { answerKey: questionKey(ask.callId, i) } : {}),
      question: q.title,
      options: q.options.map((label) => ({ label })),
      multiSelect: false,
    })),
    input: { callId: ask.callId },
    suggestions: [],
    turnId: ask.turnId,
    callId: ask.callId,
  };
}

/**
 * The reply Codex reads for the person's answers: { text }; { skip } when they
 * chose not to answer (nothing is sent, as in Codex); undefined when nothing was answered.
 */
export function codexQuestionResponse(req: ParsedRequest, d: Decision): { text: string } | { skip: true } | undefined {
  if (req.kind !== "question" || !req.callId) return undefined;
  if (d.kind === "deny") return { skip: true };
  if (d.kind !== "answer") return undefined;
  const replies: Array<{ questionItemId: string; question: string; answer: string }> = [];
  req.questions.forEach((q, i) => {
    const a = d.answers?.[q.answerKey ?? q.question];
    const words = [...(a?.selected ?? []).filter((s) => q.options.some((o) => o.label === s)), ...(a?.custom?.trim() ? [a.custom.trim()] : [])];
    if (words.length) replies.push({ questionItemId: questionKey(req.callId!, i), question: q.question, answer: words.join(", ") });
  });
  if (!replies.length || replies.length !== req.questions.length) return undefined;
  return { text: `${OPEN}\n${JSON.stringify(replies)}\n${CLOSE}` };
}

/** A question reply's answers, for showing it in the conversation; undefined when the text isn't one. */
export function questionReplyText(text: string): string | undefined {
  const t = text.trim();
  if (!t.startsWith(OPEN) || !t.endsWith(CLOSE)) return undefined;
  try {
    const value = JSON.parse(t.slice(OPEN.length, -CLOSE.length));
    const list = Array.isArray(value) ? value : [value];
    const lines = list.filter((r) => typeof r?.question === "string" && typeof r?.answer === "string").map((r) => `${r.question}\n→ ${r.answer}`);
    return lines.length ? lines.join("\n\n") : undefined;
  } catch {
    return undefined;
  }
}

type Send = (
  thread: string,
  text: string,
  options: NonNullable<Parameters<typeof codexEnqueue>[4]>,
) => Promise<{ error: string; uncertain?: boolean } | { messageId?: string }>;
type Receipt = RequestView & { delivery: NonNullable<RequestView["delivery"]> };
type Row = { session_id: string; file: string; cwd: string | null };
type Stored = { thread: string; call: string; request: string; submitted: number; updated: number; card: string };

/** One owner decision, one native client id. Recovery only observes the queue, never dispatches it. */
export class CodexQuestions {
  private read = new Map<string, { stamp: string; asks: CodexAsk[] }>();
  private shown = new Map<string, string>();
  private skipped = new Set<string>();
  private sending = new Set<string>();
  private visible = new Map<string, string>();
  private observed = new Map<string, { stamp: string; at: number }>();
  private db: Db;
  private requests: Requests;
  private send: Send;
  private readonly billing: Billing;
  private readonly verify?: (thread: string) => { source: "subscription"; paidFallback: false } | undefined;
  private readLog: (file: string) => CodexAsk[];

  constructor(db: Db, requests: Requests, queue?: { send: Send; verify?: CodexQuestions["verify"] }, readLog = (file: string) => openQuestions(tail(file))) {
    this.db = db;
    this.requests = requests;
    this.send = queue?.send ?? ((thread, text, options) => codexEnqueue(thread, text, undefined, undefined, options));
    this.verify = queue?.verify;
    this.billing = new Billing(db);
    this.readLog = readLog;
  }

  tick(now = Date.now()) {
    const rows = this.db
      .prepare("SELECT session_id, file, cwd FROM sessions WHERE agent = 'codex' AND file IS NOT NULL AND updated_at > ?")
      .all(now - MAX_AGE) as Row[];
    const open = new Map<string, { row: Row; ask: CodexAsk }>();
    const files = new Map<string, string>();
    for (const row of rows) {
      if (codexIsArchived(row.file) || codexIsReviewer(row.file)) continue;
      files.set(row.session_id, row.file);
      for (const ask of this.asks(row.file)) {
        if (now - ask.at > MAX_AGE || ask.thread !== row.session_id) continue;
        open.set(`${row.session_id}:${ask.callId}`, { row, ask });
      }
    }
    const receipts = this.reconcile(now, files, open);
    const blocked = !this.verify && !this.billing.providerReady("codex", codexQueueBilling);
    for (const [key, { row, ask }] of open) {
      const previous = receipts.get(key);
      if (this.skipped.has(key) || (previous && previous.delivery.state !== "failed")) {
        const obsolete = this.shown.get(key);
        if (obsolete) this.requests.settle(obsolete);
        continue;
      }
      const shown = this.shown.get(key);
      if (shown) {
        const request = this.requests.get(shown);
        if (request && !!request.answerBlocked === blocked) continue;
        this.requests.withdraw(shown);
      }
      const parsed = questionCard(row.session_id, row.cwd ?? undefined, ask);
      if (previous) parsed.delivery = { ...previous.delivery, retryable: true };
      if (blocked) parsed.answerBlocked = "Sending an answer would queue a new turn with unverified billing. You can still dismiss this card.";
      let receipt: Receipt;
      const card = this.requests.add(
        "codex",
        parsed,
        (output) => {
          this.shown.delete(key);
          if (!output) return;
          if ("skip" in output) {
            this.skipped.add(key);
            if (previous) this.db.prepare("DELETE FROM codex_question_receipts WHERE request=?").run(previous.id);
            return;
          }
          this.show(receipt);
          this.dispatch(card, row, ask, (output as { text: string }).text);
        },
        codexQuestionResponse,
        (output, decision) => {
          if ("skip" in output || decision.kind !== "answer") return;
          if (!this.current(row, ask)) return "This question is no longer current. No answer was queued.";
          try {
            const refusal = this.verify
              ? this.billing.refuse("codex", "question", this.verify(row.session_id))
              : this.billing.admitQueue("codex", "question", codexQueueBilling);
            if (refusal) return refusal;
          } catch {
            return "Billing could not be checked. No answer was queued.";
          }
          // Reserve before crossing the async boundary, including before a possible engine restart.
          const at = Date.now();
          receipt = { ...this.requests.list().find((r) => r.id === card)!, delivery: { state: "submitting", answers: decision.answers } };
          const changed = this.db
            .prepare(`INSERT INTO codex_question_receipts(thread,call,request,submitted,updated,card)
            VALUES (?,?,?,?,?,?) ON CONFLICT(thread,call) DO UPDATE SET request=excluded.request,submitted=excluded.submitted,
            updated=excluded.updated,card=excluded.card WHERE request=?`)
            .run(row.session_id, ask.callId, card, at, at, JSON.stringify(receipt), previous?.id ?? null).changes;
          if (!changed) return "This question has already been submitted.";
        },
      );
      this.shown.set(key, card);
    }
    for (const [key, card] of this.shown) {
      if (open.has(key)) continue;
      this.shown.delete(key);
      this.requests.settle(card);
    }
    for (const key of this.skipped) if (!open.has(key)) this.skipped.delete(key);
  }

  /** Re-read without the poll cache, at decision time and again just before queue/add. */
  private current(row: Row, ask: CodexAsk) {
    const file = this.db
      .prepare("SELECT file FROM sessions WHERE key=? AND agent='codex' AND session_id=?")
      .get("codex:" + row.session_id, row.session_id)?.file;
    if (file !== row.file || codexIsArchived(file) || codexIsReviewer(file) || Date.now() - ask.at > MAX_AGE) return false;
    try {
      return this.readLog(file).some((a) => JSON.stringify(a) === JSON.stringify(ask));
    } catch {
      return false;
    }
  }

  private show(card: Receipt) {
    const state = card.delivery.state;
    if (this.visible.get(card.id) === state) return;
    this.visible.set(card.id, state);
    this.requests.receipt(card.id, card);
  }

  private update(card: Receipt, state: Receipt["delivery"]["state"], now: number, reason?: string) {
    const next = { ...card, delivery: { state, answers: card.delivery.answers, reason } };
    this.db.prepare("UPDATE codex_question_receipts SET card=?, updated=? WHERE request=?").run(JSON.stringify(next), now, card.id);
    return next;
  }

  private dispatch(id: string, row: Row, ask: CodexAsk, text: string) {
    const messageId = clientIdOf(id);
    this.sending.add(id);
    const run = async () => {
      try {
        return await this.send(row.session_id, text, {
          messageId,
          mayWake: true,
          beforeQueue: () => {
            if (!this.current(row, ask)) return "This question was closed before submission.";
            if (!this.verify && !this.billing.providerReady("codex", codexQueueBilling)) return "Billing changed before submission.";
          },
        });
      } catch {
        return { error: "Queue acceptance could not be verified.", uncertain: true };
      }
    };
    void run()
      .then((result) => {
        this.sending.delete(id);
        const stored = this.db.prepare("SELECT card FROM codex_question_receipts WHERE request=?").get(id);
        if (!stored) return;
        const card = JSON.parse(String(stored.card)) as Receipt;
        if (card.delivery.state === "delivered") return;
        if ("error" in result) this.update(card, result.uncertain ? "uncertain" : "failed", Date.now(), result.error);
        else this.update(card, result.messageId === messageId ? "queued" : "uncertain", Date.now());
        this.tick();
      })
      .catch((error) => console.error("[requests] Could not update the question receipt", error));
  }

  private reconcile(now: number, files: Map<string, string>, open: ReadonlyMap<string, unknown>) {
    const out = new Map<string, Receipt>();
    const visible = new Set<string>();
    for (const row of this.db.prepare("SELECT * FROM codex_question_receipts").all() as Stored[]) {
      const file = files.get(row.thread);
      let card = JSON.parse(row.card) as Receipt;
      const state = card.delivery.state;
      if (now - row.submitted > MAX_AGE || (state === "delivered" && now - row.updated > 30_000)) {
        this.db.prepare("DELETE FROM codex_question_receipts WHERE request=?").run(row.request);
        continue;
      }
      if (state !== "delivered" && state !== "failed") {
        const stamp = file && this.read.get(file)?.stamp;
        const last = this.observed.get(card.id);
        const check = stamp && (last?.stamp !== stamp || now - last.at >= 15_000);
        if (file && check && logHasClientId(file, clientIdOf(card.id), undefined, row.thread)) {
          card = this.update(card, "delivered", now);
        } else if ((state === "submitting" && !this.sending.has(card.id)) || (state === "queued" && now - row.submitted > 5 * 60_000)) {
          card = this.update(card, "uncertain", now);
        }
        if (check) this.observed.set(card.id, { stamp, at: now });
      }
      out.set(row.thread + ":" + row.call, card);
      if (card.delivery.state !== "failed" || !open.has(row.thread + ":" + row.call)) {
        this.show(card);
        visible.add(card.id);
      }
    }
    for (const id of this.visible.keys())
      if (!visible.has(id)) {
        this.requests.receipt(id);
        this.visible.delete(id);
        this.observed.delete(id);
      }
    return out;
  }

  private asks(file: string): CodexAsk[] {
    let fd: number | undefined;
    let stamp: string;
    try {
      fd = openSync(file, "r");
      const st = fstatSync(fd);
      // By size as well as time: Windows doesn't move the time of a file Codex keeps open.
      stamp = `${st.size}:${st.mtimeMs}`;
    } catch {
      return []; // the log was moved or archived between the listing and this read
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const known = this.read.get(file);
    if (known?.stamp === stamp) return known.asks;
    let asks: CodexAsk[];
    try {
      asks = this.readLog(file);
      recovered(`codex-questions:${file}`, `[requests] Codex questions: reading ${file} again`);
    } catch (error) {
      // Not remembered for this stamp, so the next tick tries again.
      logOnce(`codex-questions:${file}`, `[requests] Codex questions: could not read ${file}`, error);
      return [];
    }
    this.read.set(file, { stamp, asks });
    return asks;
  }
}
