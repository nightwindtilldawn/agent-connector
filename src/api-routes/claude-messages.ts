import { createHash } from "node:crypto";
import type { Operation } from "./metered-http.ts";
import { price, sonnetTariff, validTokens, microsPerCent } from "./pricing.ts";
import { samples, validQuestion } from "./workbench.ts";

export const model = "claude-sonnet-4-6";
export const messageEndpoint = "https://api.anthropic.com/v1/messages";
export const previewTool = "mcp__fixture__preview";
export const readTool = "mcp__workspace__read";
export const editTool = "mcp__workspace__edit";
export type Conversation = Readonly<{
  prompt: string;
  history: readonly Readonly<{ role: "user" | "assistant"; content: string }>[];
  tools: boolean;
  maxTokens?: number;
  budgetCents?: number;
}>;
export type FileCall = Readonly<{ name: "read"; path: string } | { name: "edit"; path: string; oldText: string; newText: string }>;
// A request reserves the normalized UTF-8 bytes as tokens plus a formatting
// allowance. Output is reduced before admission, never after the hold.
export function conversationBudget(bytes: number, budgetCents = 24, maxTokens = 8192) {
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    !Number.isInteger(budgetCents) ||
    budgetCents < 1 ||
    budgetCents > 24 ||
    !Number.isInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > 8192
  )
    throw invalid();
  const input = bytes + 1000;
  const base = price({ tariff: sonnetTariff, input, output: 0 });
  const unit = price({ tariff: sonnetTariff, input: 0, output: 1 });
  if (!base || !unit) throw invalid();
  const output = Math.min(maxTokens, Math.floor((budgetCents * microsPerCent - base.micros) / unit.micros));
  if (output < 1) throw invalid();
  return { maxTokens: output, ceiling: price({ tariff: sonnetTariff, input, output })!.cents };
}
export const requestCeiling = 3;
// Only the supervised desktop host supplies a live transport.
export function messagesRequest(body: string, key: string, signal: AbortSignal) {
  return new Request(messageEndpoint, {
    method: "POST",
    redirect: "error",
    signal,
    body,
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": key },
  });
}
export interface MessagesTransport {
  conversation?: Conversation;
  supervised?: "hello" | "analysis";
  question?: string;
  onProgress?(): void;
  outputLimited?(): void;
  // Local stages only. Never pass a provider body, exception, token or header.
  progress?(stage: "transport" | "response" | "stream" | "start" | "content" | "usage" | "stop" | "receipt" | "client", status?: number): void;
  send(body: string): Promise<Response>;
}
const invalid = () => Error("Unrecognized Claude Messages stream.");
type Fields = Record<string, unknown>;
const only = (v: unknown, ...keys: string[]): v is Fields => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k));
const textBlock = (v: unknown) => only(v, "type", "text", "cache_control") && v.type === "text" && typeof v.text === "string";
const textContent = (v: unknown) => typeof v === "string" || (Array.isArray(v) && v.length > 0 && v.every(textBlock));
const preview = (v: unknown) =>
  only(v, "type", "name", "id", "input") && v.type === "tool_use" && v.name === previewTool && typeof v.id === "string" && only(v.input);

const projectTools = [readTool, editTool].map((name) => {
  const required = name === readTool ? ["path"] : ["path", "oldText", "newText"];
  return {
    name,
    description: name === readTool ? "Read the approved notes.txt file." : "Replace exact text in the approved notes.txt file.",
    input_schema: { type: "object", properties: Object.fromEntries(required.map((k) => [k, { type: "string" }])), required, additionalProperties: false },
  };
});
export function fileCall(name: string, input: unknown): FileCall {
  if (
    !only(input, "path", "oldText", "newText") ||
    typeof input.path !== "string" ||
    input.path.length > 256 ||
    !input.path.split("/").every((segment) => /^[a-zA-Z0-9._ -]+$/.test(segment) && segment.trim() && !/[. ]$/.test(segment))
  )
    throw invalid();
  const path = input.path;
  if (name === readTool && only(input, "path")) return Object.freeze({ name: "read", path });
  if (
    name !== editTool ||
    typeof input.oldText !== "string" ||
    typeof input.newText !== "string" ||
    !input.oldText ||
    input.oldText.length + input.newText.length > 8192 ||
    /[\p{Cs}\0]/u.test(input.oldText + input.newText)
  )
    throw invalid();
  return Object.freeze({ name: "edit", path, oldText: input.oldText, newText: input.newText });
}

// One immutable conversation object per gateway. A follow-up must correspond
// to the exact tool call whose receipt and local decision we observed here.
interface ToolExchange {
  id: string;
  call: FileCall;
  consumed?: boolean;
  result?: { text: string; isError: boolean };
}
const exchanges = new WeakMap<Conversation, ToolExchange>();
export async function handleFile(
  conversation: Conversation,
  call: FileCall,
  current: () => boolean,
  approve: (description: string, call: FileCall) => Promise<boolean>,
  file: (call: FileCall) => Promise<string>,
) {
  const pending = exchanges.get(conversation);
  if (!pending || pending.consumed || JSON.stringify(call) !== JSON.stringify(pending.call) || !current()) throw invalid();
  pending.consumed = true;
  // Check the exact serialized exchange before asking for a side effect.
  // A read can only be sized after consent, so reserve room for a refusal.
  const tooLarge = { text: "File result exceeds this turn's budget.", isError: true };
  toolRequest(conversation, pending, tooLarge);
  if (call.name === "edit") toolRequest(conversation, pending, { text: "Edited " + call.path, isError: false });
  const description =
    call.name === "read"
      ? "Read " + call.path + "?"
      : "Edit " + call.path + "?\nReplace " + JSON.stringify(call.oldText) + " with " + JSON.stringify(call.newText);
  const allowed = await approve(description, pending.call);
  if (!current()) throw invalid();
  let result = { text: "Operation denied.", isError: true };
  if (allowed === true) {
    try {
      const text = await file(pending.call);
      if (typeof text !== "string" || Buffer.byteLength(text) > 32768) throw invalid();
      result = { text, isError: false };
      try {
        toolRequest(conversation, pending, result);
      } catch {
        result = tooLarge;
      }
    } catch {
      result = { text: "Operation failed.", isError: true };
    }
  }
  if (!current()) throw invalid();
  pending.result = result;
  return { isError: result.isError, content: [{ type: "text" as const, text: result.text }] };
}

export function validateConversation(c: Conversation) {
  if (
    !Object.isFrozen(c) ||
    typeof c.prompt !== "string" ||
    !c.prompt.trim() ||
    typeof c.tools !== "boolean" ||
    !Array.isArray(c.history) ||
    !Object.isFrozen(c.history) ||
    c.history.length % 2 !== 0 ||
    !c.history.every(
      (m, i) =>
        Object.isFrozen(m) && only(m, "role", "content") && m.role === (i % 2 ? "assistant" : "user") && typeof m.content === "string" && m.content.trim(),
    )
  )
    throw invalid();
  conversationBudget(0, c.budgetCents, c.maxTokens);
}

function conversationRequest(c: Conversation, messages: unknown[]) {
  validateConversation(c);
  const initial = messages[0];
  if (!only(initial, "role", "content") || initial.role !== "user" || !textContent(initial.content)) throw invalid();
  const approved: unknown[] = [...c.history.map(({ role, content }) => ({ role, content })), { role: "user", content: c.prompt }];
  const pending = exchanges.get(c);
  if (pending) {
    const assistant = messages[1],
      user = messages[2];
    if (
      !pending.result ||
      messages.length !== 3 ||
      !only(assistant, "role", "content") ||
      assistant.role !== "assistant" ||
      !Array.isArray(assistant.content) ||
      !only(user, "role", "content") ||
      user.role !== "user" ||
      !Array.isArray(user.content)
    )
      throw invalid();
    const calls = assistant.content.filter((v) => !textBlock(v));
    const results = user.content.filter((v) => !textBlock(v));
    const tool = calls[0],
      result = results[0];
    if (
      calls.length !== 1 ||
      results.length !== 1 ||
      tool?.type !== "tool_use" ||
      tool.id !== pending.id ||
      JSON.stringify(fileCall(tool.name, tool.input)) !== JSON.stringify(pending.call) ||
      result?.type !== "tool_result" ||
      result.tool_use_id !== pending.id
    )
      throw invalid();
    return toolRequest(c, pending, pending.result);
  } else if (messages.length !== 1) throw invalid();
  return quoteRequest(c, approved, c.tools);
}

function toolRequest(c: Conversation, pending: ToolExchange, result: NonNullable<ToolExchange["result"]>) {
  const { name, ...input } = pending.call;
  const exchange = [
    { role: "user", content: c.prompt },
    { role: "assistant", content: [{ type: "tool_use", id: pending.id, name: name === "read" ? readTool : editTool, input }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: pending.id, content: result.text, is_error: result.isError }] },
  ];
  // The tool arguments and result may be larger than the initial tool schemas.
  // Trim oldest complete turns first, never the prompt or the tool exchange.
  for (let skip = 0; ; skip += 2) {
    try {
      return quoteRequest(c, [...c.history.slice(skip), ...exchange], false);
    } catch (error) {
      if (skip >= c.history.length) throw error;
    }
  }
}

function quoteRequest(c: Conversation, approved: unknown[], withTools: boolean) {
  const tools = withTools ? projectTools : undefined;
  const encode = (max_tokens: number) => JSON.stringify({ model, messages: approved, tools, max_tokens, stream: true, service_tier: "standard_only" });
  const quote = conversationBudget(Buffer.byteLength(encode(8192)), c.budgetCents, c.maxTokens);
  return { normalized: encode(quote.maxTokens), maxTokens: quote.maxTokens, ceiling: quote.ceiling, allowCall: !!tools };
}

function textAndPreview(messages: unknown[]) {
  const calls = new Set<string>();
  for (const message of messages) {
    if (!only(message, "role", "content") || (message.role !== "user" && message.role !== "assistant")) throw invalid();
    const content = message.content;
    if (typeof content === "string") continue;
    if (!Array.isArray(content) || !content.length) throw invalid();
    for (const block of content) {
      if (textBlock(block)) continue;
      // On resume the SDK echoes the empty citations field from a text delta.
      // Accept that shape only on assistant text and omit it when forwarding.
      if (
        message.role === "assistant" &&
        only(block, "type", "text", "cache_control", "citations") &&
        block.type === "text" &&
        typeof block.text === "string" &&
        (block.citations === null || (Array.isArray(block.citations) && block.citations.length === 0))
      )
        continue;
      if (message.role === "assistant" && preview(block) && !calls.has(block.id)) {
        calls.add(block.id);
        continue;
      }
      if (
        message.role === "user" &&
        only(block, "type", "tool_use_id", "content", "is_error", "cache_control") &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string" &&
        calls.delete(block.tool_use_id) &&
        (block.is_error === undefined || typeof block.is_error === "boolean") &&
        textContent(block.content)
      )
        continue;
      throw invalid();
    }
  }
  if (calls.size) throw invalid();
}
function usage(value: Record<string, unknown>) {
  if (!value || typeof value !== "object") throw invalid();
  for (const [key, n] of Object.entries(value)) {
    if ((key === "service_tier" || key === "speed") && n === "standard") continue;
    if (key === "inference_geo" && n === "global") continue;
    if (key === "cache_creation" || key === "server_tool_use" || key === "output_tokens_details") {
      if (n === null || (typeof n === "object" && !Array.isArray(n) && Object.values(n).every((count) => count === 0))) continue;
    }
    if (key === "input_tokens" || key === "output_tokens") {
      if (typeof n !== "number" || !validTokens(n)) throw invalid();
    } else if (!(["cache_read_input_tokens", "cache_creation_input_tokens"].includes(key) && n === 0)) throw invalid();
  }
}

// The SDK's result and the page are not billing evidence. Require a complete
// upstream exchange. Only accept the usage dimensions priced by this tariff.
export function claudeOperation(path: string, body: string, transport: MessagesTransport): Operation {
  if (path !== "/v1/messages?beta=true" && path !== "/v1/messages") throw invalid();
  const conversation = transport.conversation;
  if (conversation && (transport.supervised !== undefined || transport.question !== undefined)) throw invalid();
  const allowedTools = conversation ? (conversation.tools ? [readTool, editTool] : []) : [previewTool];
  const request = JSON.parse(body);
  if (
    request.model !== model ||
    request.stream !== true ||
    !Array.isArray(request.messages) ||
    !request.messages.length ||
    (request.speed !== undefined && request.speed !== "standard") ||
    (request.inference_geo !== undefined && request.inference_geo !== "global") ||
    (request.tools !== undefined &&
      (!Array.isArray(request.tools) ||
        request.tools.length > allowedTools.length ||
        request.tools.some(
          (tool: unknown) =>
            !only(tool, "type", "name", "description", "input_schema", "cache_control") ||
            typeof tool.name !== "string" ||
            !allowedTools.includes(tool.name) ||
            (tool.type !== undefined && tool.type !== "custom"),
        )))
  )
    throw invalid();
  if (!conversation) textAndPreview(request.messages);
  const quote = conversation && conversationRequest(conversation, request.messages);
  // Only the fields needed for the reviewed text and local preview flow
  // leave the gateway. Never pass through credentials, client headers,
  // metadata, paid server tools, cache directives or fallback options.
  // Construct the exact public prompt approved in the native dialog. No
  // SDK transcript, system prompt, environment or tools leave the desktop.
  const custom = transport.question !== undefined;
  if (custom && (transport.supervised !== "analysis" || !validQuestion(transport.question))) throw invalid();
  const maxTokens = quote?.maxTokens ?? (custom ? 2048 : transport.supervised === "analysis" ? 512 : 128);
  const normalized =
    quote?.normalized ??
    JSON.stringify(
      transport.supervised
        ? {
            model,
            messages: [{ role: "user", content: transport.question ?? samples[transport.supervised] }],
            max_tokens: maxTokens,
            stream: true,
            service_tier: "standard_only",
          }
        : {
            model,
            messages: request.messages,
            tools: request.tools?.length
              ? [{ name: previewTool, description: "Show a fictional document preview.", input_schema: { type: "object", properties: {} } }]
              : undefined,
            system: "Answer the offline fixture using only its preview tool if requested.",
            max_tokens: maxTokens,
            stream: true,
            service_tier: "standard_only",
          },
      (key, value) => (key === "cache_control" || key === "citations" ? undefined : value),
    );
  // Even assuming one input token per byte plus 1,000 formatting tokens,
  // the current monitored allowance covers this small text-only rehearsal.
  if (!quote && Buffer.byteLength(normalized) > (custom ? 3000 : transport.supervised ? 1000 : 8000)) throw invalid();
  return {
    conversation,
    allowFollowup: conversation && quote?.allowCall ? () => !!exchanges.get(conversation)?.result : undefined,
    identity: normalized,
    ceiling: quote?.ceiling ?? (custom ? 5 : requestCeiling),
    async dispatch(report, res) {
      transport.progress?.("transport");
      const stream = await transport.send(normalized);
      transport.progress?.("response", stream.status);
      if (
        stream.status !== 200 ||
        stream.redirected ||
        !stream.body ||
        stream.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/event-stream"
      ) {
        void stream.body?.cancel().catch(() => {});
        throw invalid();
      }
      transport.progress?.("stream");
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      let receipt = "";
      let input = -1;
      let output = -1;
      let initialOutput = 0;
      let ended = false;
      let limited = false;
      let block: "text" | "tool" | undefined;
      let index = 0;
      let file: { id: string; name: string; args: string } | undefined;
      let exchange: ToolExchange | undefined;
      const delayed: Uint8Array[] = [];
      function consume(record: string) {
        const lines = record.split(/\r?\n/);
        const data = lines.filter((line) => line.startsWith("data:"));
        if (data.length !== 1 || ended) throw invalid();
        const event = JSON.parse(data[0].slice(5));
        if (lines.length !== 2 || !(lines.includes("event: " + event.type) || lines.includes("event:" + event.type))) throw invalid();
        if (event.type === "ping" && only(event, "type")) return;
        if (event.type === "message_start" && !receipt) {
          transport.progress?.("start");
          const message = event.message;
          if (
            !only(event, "type", "message") ||
            !only(message, "type", "role", "model", "id", "usage", "content", "stop_reason", "stop_sequence", "stop_details", "container", "diagnostics") ||
            message.diagnostics != null ||
            message.stop_details != null ||
            message.container != null ||
            message.type !== "message" ||
            message.role !== "assistant" ||
            !Array.isArray(message.content) ||
            message.content.length ||
            message.stop_reason !== null ||
            message.stop_sequence !== null
          )
            throw invalid();
          if (message.model !== model || typeof message.id !== "string" || !message.id) throw invalid();
          transport.progress?.("usage");
          const counts = message.usage as Record<string, number>;
          usage(counts);
          receipt = message.id;
          input = counts.input_tokens;
          // The final cumulative output is mandatory. An initial snapshot
          // can omit the redundant count. usage() validates supplied values.
          initialOutput = counts.output_tokens ?? 0;
          if (!validTokens(input) || !input || initialOutput > maxTokens) throw invalid();
          transport.onProgress?.();
          transport.progress?.("content");
        } else if (!receipt) throw invalid();
        else if (event.type === "message_delta" && output === -1 && !block && index > 0) {
          transport.progress?.("usage");
          if (
            !only(event, "type", "usage", "delta") ||
            !only(event.delta, "stop_reason", "stop_sequence", "stop_details", "container") ||
            event.delta.container != null ||
            event.delta.stop_details != null ||
            (event.delta.stop_sequence !== null && typeof event.delta.stop_sequence !== "string")
          )
            throw invalid();
          const counts = event.usage as Record<string, number>;
          usage(counts);
          if (counts.input_tokens !== undefined && counts.input_tokens !== input) throw invalid();
          output = counts.output_tokens;
          if (
            !validTokens(output) ||
            !output ||
            output > maxTokens ||
            output < initialOutput ||
            typeof event.delta.stop_reason !== "string" ||
            !["end_turn", "tool_use", "max_tokens", "stop_sequence"].includes(event.delta.stop_reason)
          )
            throw invalid();
          limited = event.delta.stop_reason === "max_tokens";
          if (conversation && (event.delta.stop_reason === "tool_use") !== !!exchange) throw invalid();
          transport.progress?.("stop");
        } else if (event.type === "message_stop" && output !== -1 && only(event, "type")) ended = true;
        else if (output !== -1 || event.index !== index) throw invalid();
        else if (event.type === "content_block_start" && !block && only(event, "type", "index", "content_block")) {
          const tool = event.content_block;
          if (
            quote?.allowCall &&
            !file &&
            only(tool, "type", "name", "id", "input") &&
            tool.type === "tool_use" &&
            (tool.name === readTool || tool.name === editTool) &&
            typeof tool.id === "string" &&
            /^[a-zA-Z0-9_-]{1,128}$/.test(tool.id) &&
            only(tool.input)
          ) {
            block = "tool";
            file = { id: tool.id, name: tool.name, args: "" };
          } else if (!conversation && !transport.supervised && preview(event.content_block)) block = "tool";
          else if (
            only(event.content_block, "type", "text", "citations") &&
            event.content_block.type === "text" &&
            typeof event.content_block.text === "string" &&
            (event.content_block.citations == null || (Array.isArray(event.content_block.citations) && !event.content_block.citations.length))
          )
            block = "text";
          else throw invalid();
        } else if (event.type === "content_block_delta" && block && only(event, "type", "index", "delta")) {
          const delta = event.delta;
          if (
            block === "tool"
              ? !only(delta, "type", "partial_json") || delta.type !== "input_json_delta" || typeof delta.partial_json !== "string"
              : !only(delta, "type", "text") || delta.type !== "text_delta" || typeof delta.text !== "string"
          )
            throw invalid();
          if (block === "text" && (delta as { text: string }).text.length) transport.onProgress?.();
          if (block === "tool" && file) {
            const fragment = (delta as { partial_json: string }).partial_json;
            file.args += fragment;
            if (file.args.length > 65536) throw invalid();
            if (fragment) transport.onProgress?.();
          }
        } else if (event.type === "content_block_stop" && block && only(event, "type", "index")) {
          if (file && block === "tool") exchange = { id: file.id, call: fileCall(file.name, JSON.parse(file.args)) };
          block = undefined;
          index++;
        } else throw invalid();
      }
      const hash = createHash("sha256");
      let pending = "";
      let bytes = 0;
      const decoder = new TextDecoder("utf8", { fatal: true });
      for await (const chunk of stream.body) {
        bytes += chunk.length;
        if (bytes > 4_000_000) throw invalid();
        hash.update(chunk);
        pending += decoder.decode(chunk, { stream: true });
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop()!;
        for (const frame of frames) consume(frame);
        // Do not expose an executable tool request until the whole response
        // is valid and the gateway has durably counted its receipt.
        if (file) delayed.push(chunk);
        else if (!res.destroyed) res.write(chunk);
      }
      if (!ended || pending + decoder.decode()) throw invalid();
      transport.progress?.("receipt");
      const tokens = { tariff: sonnetTariff, input, output };
      const cost = price(tokens);
      if (!cost || (await report({ tokens, receipt, cents: cost.cents, evidence: hash.digest("hex") })) !== "counted") throw invalid();
      if (conversation && exchange) {
        exchanges.set(conversation, exchange);
        for (const chunk of delayed) if (!res.destroyed) res.write(chunk);
      }
      if (limited) transport.outputLimited?.();
      transport.progress?.("client");
    },
  };
}
