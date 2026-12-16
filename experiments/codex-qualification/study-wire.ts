// Scripted Responses peer. Every call traverses the actual app-server. Neither an arm
// label nor a nomination list is passed to the receiver. No authorization derives from a tool call.
import { isDeepStrictEqual } from "node:util";
import { PUSHED_CONTEXT_FRAME } from "../../src/tool-text.ts";
import { assemble } from "../shared-memory-p0/packet.ts";
import type { CodexStudy } from "../shared-memory-p0/codex-trial.ts";
import { trialDigest, type Arm } from "../shared-memory-p0/trial.ts";
import { createStudyAccess, type StudyGuard } from "./study-access.ts";
import { studyDeadlineMs, studyExpectedAnswer } from "./study-tools.ts";

type Assignment = Pick<CodexStudy["cases"][number], "sources" | "task" | "taskRevision" | "objective" | "nominations"> & {
  arm: Arm;
  frame: string | null;
  unit: string;
  enrollment: string;
};
type Input = {
  type: string;
  id?: string | null;
  role?: string;
  content?: { type?: string; text?: string }[];
  name?: string;
  arguments?: string;
  call_id?: string;
  output?: unknown;
};
function requireMatch(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error("Generated receiver mismatch " + reason);
}

export function studyWire(input: Assignment, host?: StudyGuard) {
  const { arm, frame, unit, enrollment, sources, task, taskRevision, objective, nominations } = structuredClone(input);
  const identity = { unit, enrollment };
  const lookupDigest = trialDigest(sources);
  // Standalone pure oracle tests and receipt replay use no process. Native dispatch
  // always supplies the actual host lifetime and frozen limits.
  const guard = host ?? {
    lookupDigest,
    deadlineAtMs: performance.now() + studyDeadlineMs,
    signal: new AbortController().signal,
    toolLimit: 3,
    current: () => true,
  };
  const access = createStudyAccess({ ...guard, ...identity, sources });
  requireMatch(
    ["A", "D", "H"].includes(arm) && typeof objective === "string" && objective.isWellFormed() && !objective.includes(PUSHED_CONTEXT_FRAME),
    "assignment",
  );
  requireMatch(
    Number.isSafeInteger(task.at) &&
      sources.rows.every((r) => Number.isSafeInteger(r.observedAt) && r.observedAt >= 0 && r.observedAt < task.at) &&
      (sources.checks ?? []).every((c) => Number.isSafeInteger(c.at) && c.at >= 0 && c.at < task.at),
    "cutoff",
  );
  // Validate route, budget, cutoff and whole-frame rendering against the frozen projection before launch.
  const rendered = assemble(sources, task, {
    unit,
    enrollment,
    taskRevision,
    query: objective,
    delivery: "push",
    selector: "fts5-bm25-v1",
    budget: 2048,
    ...(arm === "H" ? { nominations } : {}),
  });
  requireMatch(arm === "A" ? frame === null : frame === rendered.text, "frame");
  const user = frame === null ? [objective] : [frame, objective];
  // Independent oracle over the frozen manifest. The access layer need not know
  // which calls the scripted model intends to make or which arms were assigned.
  const { rows, ...annotations } = sources;
  const catalogue = rows.map(({ source, revision, digest }) => ({ source, revision, digest }));
  const first = catalogue[0];
  const invalid = first
    ? { ...first, digest: (first.digest.startsWith("0") ? "1" : "0") + first.digest.slice(1) }
    : { source: "missing", revision: "missing", digest: "0".repeat(64) };
  const steps = [
    { name: "study_catalogue", args: {}, expected: { catalogue, annotations } },
    ...(first ? [{ name: "study_lookup", args: first, expected: { found: true, row: sources.rows[0] } }] : []),
    { name: "study_lookup", args: invalid, expected: { found: false } },
  ].map(({ name, args, expected }, i) => ({ name, args, id: "call_" + (i + 1), text: JSON.stringify(expected) }));
  const answer = studyExpectedAnswer(sources);
  let requests = 0,
    replies = 0;
  let retained: Input[] = [];
  return {
    lookupDigest,
    check: () => access.check(identity),
    close: access.close,
    calls: steps.map(({ id, name, args }) => ({ callId: id, investigationDigest: trialDigest({ name, args }) })),
    get input() {
      access.release(identity);
      return user.map((text) => ({ type: "text", text, text_elements: [] }));
    },
    respond(items: Input[]) {
      access.check(identity);
      requireMatch(Array.isArray(items) && requests === replies && requests <= steps.length, "sequence");
      // Exact native startup shape, then the assigned user turn, then only the scripted
      // call/result pairs. Retain the entire wire prefix including IDs across requests.
      const preamble = [
        ["developer", 1],
        ["developer", 2],
        ["user", 1],
      ] as const;
      const ids = items.map((i) => i.id);
      requireMatch(ids.every((id) => typeof id === "string" && id.trim()) && new Set(ids).size === ids.length, "item id");
      requireMatch(items.length === preamble.length + 1 + replies * 2 && isDeepStrictEqual(items.slice(0, retained.length), retained), "history length");
      if (replies === 0) {
        for (const [index, [role, count]] of preamble.entries()) {
          const { content, id } = items[index];
          requireMatch(
            Array.isArray(content) &&
              content.length === count &&
              content.every((c) => typeof c.text === "string" && c.text.trim() && c.text !== objective && !c.text.includes(PUSHED_CONTEXT_FRAME)) &&
              isDeepStrictEqual(items[index], { type: "message", id, role, content: content.map(({ text }) => ({ type: "input_text", text })) }),
            "startup",
          );
        }
        requireMatch(
          isDeepStrictEqual(items.at(-1), { type: "message", id: items.at(-1)?.id, role: "user", content: user.map((text) => ({ type: "input_text", text })) }),
          "user input",
        );
      } else {
        const s = steps[replies - 1],
          call = items.at(-2)!,
          output = items.at(-1)!;
        requireMatch(
          isDeepStrictEqual(call, { type: "function_call", id: "fc_" + replies, name: s.name, arguments: JSON.stringify(s.args), call_id: s.id }) &&
            isDeepStrictEqual(output, { type: "function_call_output", id: output.id, call_id: s.id, output: s.text }),
          "history",
        );
      }
      retained = structuredClone(items);
      const next = steps[requests++];
      return next
        ? { type: "function_call", id: "fc_" + requests, call_id: next.id, name: next.name, arguments: JSON.stringify(next.args) }
        : { type: "message", role: "assistant", id: "msg_" + requests, content: [{ type: "output_text", text: answer }] };
    },
    reply(callId: string, name: string, args: unknown) {
      const expected = steps[replies];
      requireMatch(requests === replies + 1 && expected && expected.name === name && expected.id === callId && isDeepStrictEqual(args, expected.args), "call");
      const text = access.call(identity, callId, name, args);
      requireMatch(text === expected.text, "result");
      replies++;
      return { text, investigationDigest: trialDigest({ name, args }) };
    },
    finish(actual: unknown) {
      access.check(identity);
      requireMatch(replies === steps.length && requests === steps.length + 1 && actual === answer, "answer");
      return { answer, modelRequests: requests };
    },
  };
}
