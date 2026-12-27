// DeepSeek Harness's approvals and questions, through Agent Connector's plugin
// (deepseek-plugin/agent-connector.mjs): each one the Harness waits on is a
// file in the shared folder's asks/. A fresh plugin check-in tells us which
// requests it still owns and which responses it received. The page's
// answer goes back in asks/<id>.answer; the plugin takes it if the Harness's
// own card wasn't answered first. An ask whose file goes away was answered in
// the Harness or closed. Its disappearance alone never confirms delivery.
// app.json says the engine is watching, so a Harness host without a window
// still waits for the page.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Decision, ParsedRequest } from "./agents/claude-requests.ts";
import type { Requests } from "./requests.ts";
import { CHECK_IN_LIFETIME_MS } from "./claude-channel.ts";
import { logOnce, recovered } from "./log-once.ts";

const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const cap = (s: string, n = 2048) => (s.length > n ? s.slice(0, n) + "…" : s);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

interface Ask {
  id: string;
  protocol?: number;
  instance?: string;
  host?: number;
  kind: "approval" | "question";
  sessionId: string;
  toolName?: string;
  reason?: string;
  displayReason?: { en?: string; zh?: string };
  arguments?: string;
  questions?: Array<{
    id: string;
    question: string;
    header?: string;
    detail?: string;
    options: Array<{ label: string; description?: string }>;
    multiSelect?: boolean;
  }>;
}

/** A tool call's arguments, one per line, as a card shows them. */
function argumentsText(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value);
      if (!keys.length) return undefined;
      return cap(keys.map((k) => `${k}: ${typeof value[k] === "string" ? value[k] : JSON.stringify(value[k])}`).join("\n"));
    }
  } catch {} // not JSON: shown as written
  return cap(raw);
}

/** The card for an ask; undefined when the file isn't one. */
export function parseAsk(ask: Ask): ParsedRequest | undefined {
  if (!ask || typeof ask.id !== "string" || typeof ask.sessionId !== "string" || !NAME.test(ask.id) || !NAME.test(ask.sessionId)) return undefined;
  if (ask.kind === "approval") {
    const tool = str(ask.toolName) ?? "Tool";
    let input: Record<string, any> = {};
    try {
      input = ask.arguments ? JSON.parse(ask.arguments) : {};
    } catch {} // not JSON: the card shows no arguments
    const command = str(input?.command);
    return {
      kind: "permission",
      sessionId: ask.sessionId,
      toolName: tool,
      summary: cap(str(ask.displayReason?.en) ?? str(ask.reason) ?? str(input?.description) ?? command ?? tool, 300),
      detail: command ? cap(command) : argumentsText(ask.arguments),
      questions: [],
      input,
      suggestions: [],
    };
  }
  if (ask.kind === "question") {
    if (!Array.isArray(ask.questions) || ask.questions.some((q) => !Array.isArray(q?.options ?? []))) return undefined;
    const questions = ask.questions
      .map((q) => ({
        question: str(q?.question) ?? "",
        header: str(q?.header),
        options: (q?.options ?? []).map((o) => ({ label: str(o?.label) ?? "", description: str(o?.description) })).filter((o) => o.label),
        multiSelect: q?.multiSelect === true,
      }))
      .filter((q) => q.question);
    if (!questions.length || questions.length !== ask.questions.length) return undefined;
    const repeated = new Set(questions.map((q) => q.question)).size !== questions.length;
    return {
      kind: "question",
      canSkip: false,
      sessionId: ask.sessionId,
      toolName: "Question",
      summary: cap(questions[0].question, 300),
      questions: repeated ? questions.map((q, i) => ({ ...q, answerKey: String(i) })) : questions,
      input: { ids: ask.questions.map((q) => q.id) },
      suggestions: [],
    };
  }
  return undefined;
}

/**
 * What the plugin reads for a decision: "allowed-once" or "rejected" for an
 * approval; every question's id with its picks for a question set.
 */
export function deepseekResponse(req: ParsedRequest, d: Decision): object | undefined {
  if (req.kind === "permission") {
    if (d.kind === "allow") return { value: "allowed-once" };
    if (d.kind === "deny") return { value: "rejected" };
    return undefined;
  }
  if (req.kind === "question" && d.kind === "answer") {
    const ids: string[] = req.input.ids ?? [];
    const answers = req.questions.map((q, i) => {
      const a = d.answers?.[q.answerKey ?? q.question] ?? {};
      const custom = a.custom?.trim();
      return { id: ids[i], selected: a.selected ?? [], ...(custom ? { custom } : {}) };
    });
    return { value: { answers } };
  }
  return undefined;
}

// The receipt is temporary. The request itself has no age limit and can become actionable again on reconnection.
const RECEIPT_MS = 30_000;
type Phase = "waiting" | "queued" | "uncertain" | "delivered";
interface Entry {
  ask: Ask;
  parsed: ParsedRequest;
  digest: string;
  waitingAt?: number;
  submittedAt?: number;
  phase?: Phase;
  since: number;
  card?: string;
}

const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");

export class DeepSeekAsks {
  private readonly dir: string;
  private readonly requests: Requests;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();

  constructor(channelDir: string, requests: Requests, now = Date.now) {
    this.dir = channelDir;
    this.requests = requests;
    this.now = now;
  }

  private write(file: string, value: unknown) {
    mkdirSync(join(this.dir, "asks"), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value));
    renameSync(temp, file);
  }

  /** A session name alone can outlive its host. Old plugins only identify the process, newer ones the instance and exact ask. */
  private check(entry: Entry, now: number, scanning = false): "waiting" | "delivered" | "uncertain" {
    const { ask } = entry;
    if (!Number.isSafeInteger(ask.host) || !ask.host || ask.host < 0) return "uncertain";
    try {
      const session = JSON.parse(readFileSync(join(this.dir, "sessions", ask.sessionId + ".json"), "utf8"));
      // A scan can span a heartbeat. Judge the record at the read, including when an owner clicks.
      now = Math.max(now, this.now());
      entry.waitingAt = undefined;
      if (
        session.host !== ask.host ||
        session.ended !== undefined ||
        !Number.isFinite(session.at) ||
        session.at > now ||
        now - session.at >= CHECK_IN_LIFETIME_MS
      )
        return "uncertain";
      if (ask.protocol === undefined && ask.instance === undefined && session.instance === undefined) {
        entry.waitingAt = session.at;
        return "waiting";
      }
      if (ask.protocol !== 2 || !ask.instance || ask.instance !== session.instance) return "uncertain";
      if (entry.submittedAt !== undefined && Array.isArray(session.consumed) && session.consumed.includes(ask.id)) return "delivered";
      if (session.waiting?.[ask.id] !== entry.digest) return "uncertain";
      entry.waitingAt = session.at;
      return "waiting";
    } catch {
      // Keep the same card through a transient read failure. Never accept a decision on cached evidence.
      if (
        scanning &&
        (entry.phase === "waiting" || entry.phase === "queued") &&
        entry.waitingAt !== undefined &&
        now >= entry.waitingAt &&
        now - entry.waitingAt < CHECK_IN_LIFETIME_MS
      )
        return "waiting";
      return "uncertain";
    }
  }

  private clear(entry: Entry) {
    if (!entry.card) return;
    if (entry.phase === "waiting") this.requests.withdraw(entry.card);
    else this.requests.receipt(entry.card);
    entry.card = undefined;
  }

  private show(entry: Entry, phase: Phase, now: number) {
    if (entry.phase === phase) {
      if ((phase === "uncertain" || phase === "delivered") && now - entry.since >= RECEIPT_MS) this.clear(entry);
      return;
    }
    this.clear(entry);
    entry.phase = phase;
    entry.since = now;
    const { parsed, ask } = entry;
    if (phase !== "waiting") {
      const reason =
        phase === "delivered"
          ? "The DeepSeek Harness plugin received your response."
          : phase === "queued"
            ? "Response submitted. Waiting for the DeepSeek Harness plugin to confirm receipt."
            : entry.submittedAt === undefined
              ? "The plugin hasn't confirmed this request is still open. Check DeepSeek Harness."
              : "Response submitted, but the plugin hasn't confirmed receipt. Check DeepSeek Harness before answering there.";
      const { input, suggestions, transcriptPath, ...view } = parsed;
      entry.card = randomUUID();
      this.requests.receipt(entry.card, { ...view, agent: "deepseek", id: entry.card, createdAt: now, delivery: { state: phase, answers: {}, reason } });
      return;
    }
    const file = join(this.dir, "asks", ask.id + ".json");
    const answer = join(this.dir, "asks", ask.id + ".answer");
    entry.card = this.requests.add(
      "deepseek",
      parsed,
      (output) => {
        if (output) this.show(entry, "queued", this.now());
      },
      deepseekResponse,
      (output) => {
        try {
          if (digest(readFileSync(file, "utf8")) !== entry.digest || existsSync(answer) || this.check(entry, this.now()) !== "waiting")
            return "This request is no longer confirmed as waiting. Check DeepSeek Harness.";
          this.write(answer, (output as { value: unknown }).value);
          entry.submittedAt = this.now();
        } catch {
          return "Could not submit the response to DeepSeek. Check whether the request is still open.";
        }
      },
    );
  }

  /** Announce the engine, refresh pending requests and reconcile answers without ever repeating a submission. */
  tick(now = this.now()) {
    try {
      this.write(join(this.dir, "app.json"), { at: now, pid: process.pid });
      recovered("deepseek:app.json", "[requests] DeepSeek Harness: telling the plugin the engine is watching again");
    } catch (error) {
      logOnce("deepseek:app.json", "[requests] DeepSeek Harness: could not tell the plugin the engine is watching (its asks stay in the Harness)", error);
    }
    const folder = join(this.dir, "asks");
    let names: string[] = [];
    try {
      names = readdirSync(folder).filter((n) => n.endsWith(".json"));
    } catch {} // No readable requests this pass.
    const present = new Set<string>();
    for (const name of names) {
      const id = name.slice(0, -5);
      let raw: string;
      try {
        raw = readFileSync(join(folder, name), "utf8");
      } catch {
        continue;
      }
      const hash = digest(raw);
      const old = this.entries.get(id);
      if (old?.digest !== hash) {
        let ask: Ask;
        try {
          ask = JSON.parse(raw);
        } catch {
          continue;
        }
        const parsed = parseAsk(ask);
        if (!parsed || ask.id !== id) continue;
        if (old) this.clear(old);
        this.entries.set(id, { ask, parsed, digest: hash, since: now });
      }
      present.add(id);
    }
    for (const [id, entry] of this.entries) {
      const open = present.has(id);
      if (!open && entry.submittedAt === undefined) {
        this.clear(entry);
        this.entries.delete(id);
        continue;
      }
      const submitted = existsSync(join(folder, id + ".answer"));
      if (submitted) entry.submittedAt ??= now;
      const proof = entry.phase === "delivered" ? "delivered" : this.check(entry, now, true);
      let phase: Phase = proof;
      if (proof === "waiting" && entry.submittedAt !== undefined) {
        phase = open && submitted && now - entry.submittedAt < CHECK_IN_LIFETIME_MS ? "queued" : "uncertain";
      }
      this.show(entry, phase, now);
      if (!open && !entry.card) this.entries.delete(id);
    }
  }
}
