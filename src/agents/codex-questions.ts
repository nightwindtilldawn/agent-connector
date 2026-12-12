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
import type { Requests } from "../requests.ts";
import type { Decision, ParsedRequest } from "./claude-requests.ts";
import { codexIsArchived, codexIsReviewer, userWords } from "./codex.ts";
import { codexEnqueue, codexQueueBilling } from "./codex-send.ts";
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
  return { callId, turnId: str(p.turn_id), at: Number.isFinite(at) ? at : 0, questions };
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
  return {
    kind: "question",
    sessionId,
    cwd,
    toolName: "Question",
    // The questions are in the card body; the head says who asks, as Claude Code's cards do.
    summary: "Codex has a question",
    questions: ask.questions.map((q) => ({ question: q.title, options: q.options.map((label) => ({ label })), multiSelect: false })),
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
    const a = d.answers?.[q.question];
    const words = [...(a?.selected ?? []).filter((s) => q.options.some((o) => o.label === s)), ...(a?.custom?.trim() ? [a.custom.trim()] : [])];
    if (words.length) replies.push({ questionItemId: questionKey(req.callId!, i), question: q.question, answer: words.join(", ") });
  });
  if (!replies.length) return undefined;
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

type Send = (thread: string, text: string) => Promise<{ error: string } | object>;

/** Shows Codex's open questions as cards and sends the answers back. */
export class CodexQuestions {
  /** Each log's last reading, by size and time. */
  private read = new Map<string, { stamp: string; asks: CodexAsk[] }>();
  /** sessionId:callId → card id, for questions shown now. */
  private shown = new Map<string, string>();
  /** Questions answered here, until the log shows the answer (or a later message). */
  private sent = new Set<string>();

  private db: Db;
  private requests: Requests;
  private send: Send;
  private readonly billing: Billing;
  private readonly verify?: (thread: string) => { source: "subscription"; paidFallback: false } | undefined;
  private readLog: (file: string) => CodexAsk[];

  /** `send` and `readLog` are Codex's queue and the log's tail; tests pass their own. */
  constructor(db: Db, requests: Requests, queue?: { send: Send; verify?: CodexQuestions["verify"] }, readLog = (file: string) => openQuestions(tail(file))) {
    this.db = db;
    this.requests = requests;
    this.send = queue?.send ?? codexEnqueue;
    this.verify = queue?.verify;
    this.billing = new Billing(db);
    this.readLog = readLog;
  }

  tick(now = Date.now()) {
    const rows = this.db
      .prepare("SELECT session_id, file, cwd FROM sessions WHERE agent = 'codex' AND file IS NOT NULL AND updated_at > ?")
      .all(now - MAX_AGE) as Array<{ session_id: string; file: string; cwd: string | null }>;
    const open = new Map<string, { row: (typeof rows)[number]; ask: CodexAsk }>();
    for (const row of rows) {
      // An archived thread is out of the person's list; a reviewer thread isn't a conversation.
      if (codexIsArchived(row.file) || codexIsReviewer(row.file)) continue;
      for (const ask of this.asks(row.file)) {
        if (now - ask.at > MAX_AGE) continue;
        open.set(`${row.session_id}:${ask.callId}`, { row, ask });
      }
    }
    const blocked = !this.verify && !this.billing.providerReady("codex", codexQueueBilling);
    for (const [key, { row, ask }] of open) {
      const shown = this.shown.get(key);
      if (shown) {
        const request = this.requests.get(shown);
        if (!request || !!request.answerBlocked === blocked) continue;
        this.requests.withdraw(shown);
      }
      if (this.sent.has(key)) continue;
      const parsed = questionCard(row.session_id, row.cwd ?? undefined, ask);
      if (blocked) parsed.answerBlocked = "Sending an answer would queue a new turn with unverified billing. You can still dismiss this card.";
      const card = this.requests.add(
        "codex",
        parsed,
        (output) => this.answered(key, row.session_id, parsed, output),
        codexQuestionResponse,
        (output) => {
          if ("skip" in output) return;
          try {
            return this.verify
              ? this.billing.refuse("codex", "question", this.verify(row.session_id))
              : this.billing.admitQueue("codex", "question", codexQueueBilling);
          } catch {
            return "Billing could not be checked. No answer was queued.";
          }
        },
      );
      this.shown.set(key, card);
      console.log(`[requests] waiting: codex question "${ask.questions[0].title.slice(0, 60)}" (session ${row.session_id.slice(0, 16)})`);
    }
    // No longer open: answered in Codex, or the person wrote something else.
    for (const [key, card] of this.shown) {
      if (open.has(key)) continue;
      this.shown.delete(key);
      if (this.requests.get(card)) {
        console.log(`[requests] answered in Codex (or moved on): question ${key.slice(0, 16)}`);
        this.requests.settle(card);
      }
    }
    for (const key of this.sent) if (!open.has(key)) this.sent.delete(key);
  }

  private answered(key: string, thread: string, parsed: ParsedRequest, output: object | undefined) {
    this.shown.delete(key);
    if (!output) return; // settled elsewhere
    this.sent.add(key);
    if ("skip" in output) return; // dismissed here; Codex keeps it until the person writes again
    this.send(thread, (output as { text: string }).text).then(
      (result) => {
        if ("error" in result) {
          // Not delivered: show the question again on the next round.
          console.error(`[requests] could not send the answer to Codex: ${(result as { error: string }).error}`);
          this.sent.delete(key);
        } else console.log(`[requests] answered codex question "${parsed.questions[0].question.slice(0, 60)}"`);
      },
      (error) => {
        console.error("[requests] could not send the answer to Codex:", error);
        this.sent.delete(key);
      },
    );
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
