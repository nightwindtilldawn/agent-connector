// DeepSeek Harness's approvals and questions, through Agent Connector's plugin
// (deepseek-plugin/agent-connector.mjs): each one the Harness waits on is a
// file in the shared folder's asks/, which becomes a card here. The page's
// answer goes back in asks/<id>.answer; the plugin takes it if the Harness's
// own card wasn't answered first. An ask whose file goes away was answered in
// the Harness (or its session ended), and its card goes too. While this runs,
// app.json says the engine is watching, so a Harness host without a window
// still waits for the page.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Decision, ParsedRequest } from "./agents/claude-requests.ts";
import type { Requests } from "./requests.ts";
import { logOnce, recovered } from "./log-once.ts";

const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const cap = (s: string, n = 2048) => (s.length > n ? s.slice(0, n) + "…" : s);
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

interface Ask {
  id: string;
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
  if (!ask || !NAME.test(String(ask.id)) || !NAME.test(String(ask.sessionId))) return undefined;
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
    const questions = (ask.questions ?? [])
      .map((q) => ({
        question: str(q?.question) ?? "",
        header: str(q?.header),
        options: (q?.options ?? []).map((o) => ({ label: str(o?.label) ?? "", description: str(o?.description) })).filter((o) => o.label),
        multiSelect: q?.multiSelect === true,
      }))
      .filter((q) => q.question);
    if (!questions.length || questions.length !== (ask.questions ?? []).length) return undefined;
    const repeated = new Set(questions.map((q) => q.question)).size !== questions.length;
    return {
      kind: "question",
      canSkip: false,
      sessionId: ask.sessionId,
      toolName: "Question",
      summary: cap(questions[0].question, 300),
      questions: repeated ? questions.map((q, i) => ({ ...q, answerKey: String(i) })) : questions,
      input: { ids: ask.questions!.map((q) => q.id) },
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

export class DeepSeekAsks {
  private dir: string;
  private requests: Requests;
  /** ask id → card id, for asks shown now. */
  private shown = new Map<string, string>();
  /** Files that aren't asks (or not yet whole): not read again. */
  private skipped = new Set<string>();

  constructor(channelDir: string, requests: Requests) {
    this.dir = channelDir;
    this.requests = requests;
  }

  private write(file: string, value: unknown) {
    mkdirSync(join(this.dir, "asks"), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value));
    renameSync(temp, file);
  }

  /** One round: say the engine is watching, show new asks, drop the ones answered in the Harness. */
  tick(now = Date.now()) {
    // Without a fresh app.json the plugin takes it that nothing is watching and
    // asks in the Harness only, so a failed write is worth a line in the log.
    try {
      mkdirSync(this.dir, { recursive: true });
      this.write(join(this.dir, "app.json"), { at: now, pid: process.pid });
      recovered("deepseek:app.json", "[requests] DeepSeek Harness: telling the plugin the engine is watching again");
    } catch (error) {
      logOnce("deepseek:app.json", "[requests] DeepSeek Harness: could not tell the plugin the engine is watching (its asks stay in the Harness)", error);
    }
    let names: string[] = [];
    try {
      names = readdirSync(join(this.dir, "asks")).filter((n) => n.endsWith(".json"));
    } catch {} // no asks/ folder until the plugin's first ask
    const present = new Set(names.map((n) => n.slice(0, -5)));
    for (const id of present) {
      if (this.shown.has(id) || this.skipped.has(id)) continue;
      let ask: Ask;
      try {
        ask = JSON.parse(readFileSync(join(this.dir, "asks", `${id}.json`), "utf8"));
      } catch {
        continue; // being written: read it next round
      }
      const parsed = parseAsk(ask);
      if (!parsed || ask.id !== id) {
        this.skipped.add(id);
        continue;
      }
      const answerFile = join(this.dir, "asks", `${id}.answer`);
      if (existsSync(answerFile)) continue;
      const card = this.requests.add(
        "deepseek",
        parsed,
        () => {
          this.shown.delete(id);
        },
        deepseekResponse,
        (output) => {
          try {
            const current = JSON.parse(readFileSync(join(this.dir, "asks", id + ".json"), "utf8"));
            if (JSON.stringify(current) !== JSON.stringify(ask) || existsSync(answerFile)) return "This request is no longer waiting.";
            this.write(answerFile, (output as { value: unknown }).value);
            this.skipped.add(id); // The plugin may consume the answer before it removes the ask.
          } catch {
            return "Could not submit the response to DeepSeek. Check whether the request is still open.";
          }
        },
      );
      this.shown.set(id, card);
      console.log(`[requests] waiting: deepseek ${parsed.toolName} "${parsed.summary.slice(0, 60)}" (session ${parsed.sessionId.slice(0, 16)})`);
    }
    // Gone from the folder: answered in the Harness, or its session ended.
    for (const [id, card] of this.shown) {
      if (present.has(id)) continue;
      this.shown.delete(id);
      if (this.requests.get(card)) {
        console.log(`[requests] answered in DeepSeek Harness (or ended): ask ${id.slice(0, 8)}`);
        this.requests.settle(card);
      }
    }
    for (const id of this.skipped) if (!present.has(id)) this.skipped.delete(id);
  }
}
