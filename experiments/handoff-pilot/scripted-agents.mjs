// Scripted models for rehearsing the pilot runner end to end. They run on 127.0.0.1 and send nothing anywhere.
// Each decides its next step from the tool calls and results already in the request, so one server serves every task.
import { createServer } from "node:http";
import { startScriptedModel } from "../claude-qualification/scripted-model.mjs";

const BOOTSTRAP = "Reply with exactly READY. Do not use any tools.";
const short = (name) => name.replace(/^mcp__connector-memory__/, "");
const FILES = 6;

/** The next step: a tool call, or the final text. `tools` are the short names offered; `history` the calls so far. */
export function scriptedStep(tools, history, role) {
  const done = (name) => history.filter((h) => h.name === name);
  const list = done("case_list")[0]?.result?.files;
  if (!list) return { tool: "case_list", input: {} };
  const read = new Set(done("case_read").map((h) => h.input.path));
  const next = list.map((f) => f.path).filter((p) => !read.has(p)).slice(0, Math.max(0, FILES - read.size))[0];
  if (next) return { tool: "case_read", input: { path: next } };
  if (tools.includes("memory_search") && !done("memory_search").length) {
    const text = done("case_read").find((h) => h.result?.text)?.result.text ?? "";
    return { tool: "memory_search", input: { query: text.match(/[A-Za-z]{6,}/)?.[0] ?? "approved" } };
  }
  const match = done("memory_search")[0]?.result?.matches?.[0];
  if (match && !done("memory_get_source").length) return { tool: "memory_get_source", input: match };
  const source = done("memory_get_source")[0]?.result?.source;
  if (role === "prepare-C" && source && !done("memory_propose").length) {
    const end = Math.min(80, Array.from(source.quote).length);
    return { tool: "memory_propose", input: { ...match, start: 0, end } };
  }
  if (role === "prepare-B")
    return {
      text: "# Handoff\n\nQuestion: scripted rehearsal.\n\nCurrent decision, owner and status: unknown.\n\nEvidence and revision: source-01.txt.\n\nUncertainties: scripted.\n\nNext action: answer from the packet.",
    };
  return { text: `Scripted rehearsal answer (${role}). Cites source-01.txt at its supplied revision; status unknown.` };
}

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** A scripted Anthropic Messages endpoint for Claude pilot tasks. The role travels in the owner prompt. */
export async function startClaudeScripted() {
  return startScriptedModel(false, false, undefined, undefined, async (request) => {
    const payload = JSON.stringify(request.messages);
    const role = payload.match(/\[rehearsal role: ([^\]]+)\]/)?.[1];
    if (!role) {
      if (!payload.includes(BOOTSTRAP)) throw Error("Unexpected rehearsal request.");
      return [{ type: "text", text: "READY" }];
    }
    const calls = new Map();
    for (const m of request.messages)
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type === "tool_use") calls.set(b.id, { name: short(b.name), input: b.input });
        if (b.type === "tool_result" && calls.has(b.tool_use_id)) {
          const text = typeof b.content === "string" ? b.content : (b.content?.[0]?.text ?? "");
          calls.get(b.tool_use_id).result = parse(text);
        }
      }
    const step = scriptedStep((request.tools ?? []).map((t) => short(t.name)), [...calls.values()], role);
    if (step.text) return [{ type: "text", text: step.text }];
    return [{ type: "tool_use", id: `toolu_${calls.size}_${Date.now()}`, name: `mcp__connector-memory__${step.tool}`, input: step.input }];
  });
}

/** A scripted Responses endpoint for Codex pilot tasks. */
export function startCodexScripted() {
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 };
  let n = 0;
  const reply = (res, item) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const id = `resp_${++n}`;
    for (const e of [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id, usage } },
    ])
      res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/responses") return res.writeHead(404).end();
      const request = JSON.parse(body);
      const input = request.input ?? [];
      const text = input
        .filter((i) => i.type === "message" && i.role === "user")
        .flatMap((i) => (Array.isArray(i.content) ? i.content : []))
        .map((c) => c.text ?? "")
        .join("\n");
      const role = text.match(/\[rehearsal role: ([^\]]+)\]/)?.[1] ?? "receive";
      const calls = new Map();
      for (const i of input) {
        if (i.type === "function_call") calls.set(i.call_id, { name: i.name, input: parse(i.arguments) ?? {} });
        if (i.type === "function_call_output" && calls.has(i.call_id)) calls.get(i.call_id).result = parse(i.output);
      }
      const step = scriptedStep((request.tools ?? []).map((t) => t.name), [...calls.values()], role);
      if (step.text) return reply(res, { type: "message", role: "assistant", id: `msg_${n}`, content: [{ type: "output_text", text: step.text }] });
      reply(res, { type: "function_call", id: `fc_${n}`, call_id: `call_${n}_${calls.size}`, name: step.tool, arguments: JSON.stringify(step.input) });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ url: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) }),
    ),
  );
}
