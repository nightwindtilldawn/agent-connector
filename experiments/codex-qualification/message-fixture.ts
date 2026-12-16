// Generated interface observations only. Never retain descriptions, instructions, call arguments or output text.
import { createHash } from "node:crypto";

export function identifier(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_./-]{1,100}$/.test(value)) throw Error("Unexpected identifier.");
  return value;
}

function shape(schema: any): object {
  const properties = schema.properties && Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [identifier(k), shape(v)]));
  const type = Array.isArray(schema.type) ? schema.type.map(identifier) : schema.type && identifier(schema.type);
  const required = schema.required?.map(identifier);
  const items = schema.items && shape(schema.items);
  const additionalProperties = typeof schema.additionalProperties === "boolean" ? schema.additionalProperties : undefined;
  return { type, properties, required, items, additionalProperties };
}

function describe(tool: any): object {
  const name = identifier(tool.name);
  const type = identifier(tool.type);
  const parameters = tool.parameters && shape(tool.parameters);
  const tools = tool.tools?.map(describe);
  return { name, type, parameters, tools };
}

export function inventory(tools: any[]) {
  const sha256 = createHash("sha256").update(JSON.stringify(tools)).digest("hex");
  return { sha256, tools: tools.map(describe) };
}

// The probe has no live tool handlers. Even a recognized host request ends the observation.
export function refuseHostRequest(id: unknown, write: (reply: unknown) => void) {
  write({ id, error: { code: -32601, message: "Unavailable." } });
  return "server-request";
}

interface Report {
  arm: string;
  modelRequests: number;
  expected?: string;
  inventory?: ReturnType<typeof inventory>;
  output?: { classification: string; sha256: string };
}

const question = {
  questions: [
    {
      id: "q1",
      header: "Check",
      question: "Continue?",
      options: [
        { label: "Yes", description: "Continue." },
        { label: "No", description: "Stop." },
      ],
    },
  ],
};
const answer = { type: "message" as const, role: "assistant", id: "msg_done", content: [{ type: "output_text", text: "DONE" }] };

export function questionCall(spelling: "legacy" | "namespaced" | "wrong-namespace", id: string, callId: string) {
  return {
    type: "function_call" as const,
    id,
    call_id: callId,
    name: "request_user_input",
    ...(spelling !== "legacy" && { namespace: spelling === "wrong-namespace" ? "absent_fixture" : "message_user" }),
    arguments: JSON.stringify(question),
  };
}

const defaultRefusal = "request_user_input is unavailable in Default mode";

// The formal read fixture issues one question, one search and one source read, in this order.
// Require the exact prior call history before releasing either a memory call or an answer.
export function checkQuestionHistory(step: number, results: readonly { call_id: unknown; output: unknown }[]) {
  if (
    !Number.isInteger(step) ||
    step < 1 ||
    step > 4 ||
    results.length !== step - 1 ||
    results.some((r, i) => r.call_id !== "call_" + (i + 1)) ||
    (step > 1 && results[0].output !== defaultRefusal)
  )
    throw Error("[codex-task] protocol refusal: responses question-history");
}

export function script(report: Report, request: any) {
  const snapshot = inventory(request.tools);
  const outputs = request.input.filter((i: any) => i.type === "function_call_output");
  const step = ++report.modelRequests;
  if (step === 1 && outputs.length !== 0) throw Error("Unexpected prior output.");
  if (report.arm === "inventory" && step === 1) {
    report.inventory = snapshot;
    return answer;
  }
  if (!["legacy", "namespaced", "wrong-namespace", "stop"].includes(report.arm) || snapshot.sha256 !== report.expected)
    throw Error("Unexpected model surface.");
  if (step === 1) {
    return questionCall(report.arm === "legacy" ? "legacy" : report.arm === "wrong-namespace" ? "wrong-namespace" : "namespaced", "fc_probe", "call_probe");
  }
  if (step !== 2 || outputs.length !== 1 || outputs[0].call_id !== "call_probe") throw Error("Unexpected model continuation.");
  const output = outputs[0].output;
  const text = typeof output === "string" ? output : JSON.stringify(output);
  const sha256 = createHash("sha256").update(text).digest("hex");
  const classification =
    output === defaultRefusal
      ? "default-mode-unavailable"
      : report.arm === "wrong-namespace" && sha256 === "42a2595623ba5774f549d354871fcb018b16f249b2d3865b6c943688193fb02c"
        ? "control-match"
        : "unclassified";
  report.output = { classification, sha256 };
  return report.arm === "stop" ? null : answer;
}
