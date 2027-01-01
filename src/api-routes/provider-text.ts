import { price, validTokens } from "./pricing.ts";
import type { TextModel } from "./provider-models.ts";

export interface Message {
  role: "user" | "assistant";
  content: string;
}

export function textRequest(model: TextModel, messages: Message[], max: number, key: string, signal: AbortSignal, gpt?: { project?: string }) {
  if (gpt && model.provider !== "openai-api") throw invalid();
  const { id, provider } = model;
  const gemini = provider === "gemini-api";
  const deep = provider === "deepseek-api";
  const url = gemini
    ? "https://generativelanguage.googleapis.com/v1beta/models/" + id + ":generateContent"
    : deep
      ? "https://api.deepseek.com/chat/completions"
      : provider === "xai-api"
        ? "https://api.x.ai/v1/responses"
        : "https://api.openai.com/v1/responses";
  const payload = gemini
    ? {
        contents: messages.map(({ role, content }) => ({ role: role === "assistant" ? "model" : "user", parts: [{ text: content }] })),
        generationConfig: { maxOutputTokens: max, responseModalities: ["TEXT"] },
      }
    : deep
      ? { model: id, messages, thinking: { type: "disabled" }, max_tokens: max, stream: false }
      : {
          model: id,
          input: messages,
          max_output_tokens: max,
          store: false,
          stream: !!gpt,
          ...(gpt ? { service_tier: "default", reasoning: { effort: "none" } } : {}),
        };
  return new Request(url, {
    method: "POST",
    signal,
    redirect: "error",
    headers: {
      "content-type": "application/json",
      [gemini ? "x-goog-api-key" : "authorization"]: gemini ? key : "Bearer " + key,
      ...(gpt?.project ? { "OpenAI-Project": gpt.project } : {}),
    },
    body: JSON.stringify(payload),
  });
}

const invalid = () => Error("Incomplete provider evidence.");
function record(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw invalid();
  return v as Record<string, unknown>;
}
function count(n: unknown) {
  if (typeof n !== "number" || !validTokens(n)) throw invalid();
  return n;
}
function optional(n: unknown) {
  return n === undefined ? 0 : count(n);
}
function list(v: unknown) {
  if (!Array.isArray(v)) throw invalid();
  return v.map(record);
}
function one(v: unknown) {
  const items = list(v);
  if (items.length !== 1) throw invalid();
  return items[0];
}
function plain(v: unknown) {
  if (typeof v !== "string") throw invalid();
  return v;
}
function fields(row: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(row).some((k) => !allowed.includes(k))) throw invalid();
}
function breakdown(v: unknown, key: "cached_tokens" | "reasoning_tokens", total: number, openAIInput = false) {
  if (v === undefined) return 0;
  const row = record(v);
  // OpenAI response.completed can explicitly report zero cache writes.
  // A nonzero write needs separate pricing before we can accept the usage.
  fields(row, [
    key,
    "audio_tokens",
    "image_tokens",
    "text_tokens",
    "accepted_prediction_tokens",
    "rejected_prediction_tokens",
    ...(openAIInput ? ["cache_write_tokens"] : []),
  ]);
  for (const [k, n] of Object.entries(row)) if (k !== key && k !== "text_tokens" && count(n)) throw invalid();
  const subset = optional(row[key]);
  // Cached text stays part of the input. Reasoning cannot also be visible text.
  const expected = key === "cached_tokens" ? total : total - subset;
  if (subset > total || (row.text_tokens !== undefined && count(row.text_tokens) !== expected)) throw invalid();
  return subset;
}
function modality(v: unknown, expected: number) {
  if (v === undefined) return;
  const items = list(v);
  if (!items.length && expected === 0) return;
  if (items.length !== 1) throw invalid();
  const detail = items[0];
  fields(detail, ["modality", "tokenCount"]);
  if (detail.modality !== "TEXT" || count(detail.tokenCount) !== expected) throw invalid();
}

// Only a final, text-only response is eligible. In Responses and Chat
// Completions reasoning is a subset of output. Gemini reports it separately.
export async function textReceipt(model: TextModel, response: Response, max: number) {
  if (response.status !== 200 || response.redirected || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) throw invalid();
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > 2_000_000) throw invalid();
  const r = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  const gemini = model.provider === "gemini-api";
  if (r.error || (gemini ? r.modelVersion : r.model) !== model.id) throw invalid();
  const receipt = plain(gemini ? r.responseId : r.id);
  if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(receipt)) throw invalid();
  let input: number, output: number, cached: number, reasoning: number, total: number, text: string, limited: boolean;
  let detailsKnown = true;
  if (gemini) {
    const u = record(r.usageMetadata);
    fields(u, [
      "promptTokenCount",
      "cachedContentTokenCount",
      "candidatesTokenCount",
      "thoughtsTokenCount",
      "totalTokenCount",
      "toolUsePromptTokenCount",
      "promptTokensDetails",
      "candidatesTokensDetails",
      "cacheTokensDetails",
      "trafficType",
    ]);
    if (optional(u.toolUsePromptTokenCount) || (u.trafficType !== undefined && u.trafficType !== "ON_DEMAND")) throw invalid();
    const item = one(r.candidates);
    limited = item.finishReason === "MAX_TOKENS";
    if (!limited && item.finishReason !== "STOP") throw invalid();
    const content = record(item.content);
    if (content.role !== "model") throw invalid();
    text = list(content.parts)
      .map((p) => {
        fields(p, ["text", "thought", "thoughtSignature"]);
        return p.thought ? "" : plain(p.text);
      })
      .join("");
    input = count(u.promptTokenCount);
    cached = optional(u.cachedContentTokenCount);
    reasoning = optional(u.thoughtsTokenCount);
    output = count(u.candidatesTokenCount) + reasoning;
    modality(u.promptTokensDetails, input);
    modality(u.candidatesTokensDetails, output - reasoning);
    modality(u.cacheTokensDetails, cached);
    total = count(u.totalTokenCount);
  } else if (model.provider === "deepseek-api") {
    const u = record(r.usage);
    fields(u, [
      "prompt_tokens",
      "completion_tokens",
      "total_tokens",
      "prompt_cache_hit_tokens",
      "prompt_cache_miss_tokens",
      "completion_tokens_details",
      "prompt_tokens_details",
    ]);
    input = count(u.prompt_tokens);
    cached = count(u.prompt_cache_hit_tokens);
    if (
      cached + count(u.prompt_cache_miss_tokens) !== input ||
      (u.prompt_tokens_details !== undefined && breakdown(u.prompt_tokens_details, "cached_tokens", input) !== cached)
    )
      throw invalid();
    output = count(u.completion_tokens);
    reasoning = breakdown(u.completion_tokens_details, "reasoning_tokens", output);
    total = count(u.total_tokens);
    const item = one(r.choices);
    limited = item.finish_reason === "length";
    if (!limited && item.finish_reason !== "stop") throw invalid();
    const message = record(item.message);
    if (message.role !== "assistant" || message.tool_calls || message.function_call) throw invalid();
    text = plain(message.content);
  } else {
    const u = record(r.usage);
    fields(u, [
      "input_tokens",
      "output_tokens",
      "input_tokens_details",
      "output_tokens_details",
      "total_tokens",
      "cost_in_usd_ticks",
      "num_sources_used",
      "num_server_side_tools_used",
    ]);
    if (
      optional(u.num_sources_used) ||
      optional(u.num_server_side_tools_used) ||
      (r.service_tier != null && r.service_tier !== "default" && r.service_tier !== "standard")
    )
      throw invalid();
    // Two independent counters determine the third exactly. Do not require
    // redundant totals, guess a split from text, or ignore conflicting evidence.
    const gpt = model.provider === "openai-api";
    input = count(gpt && u.input_tokens === undefined ? count(u.total_tokens) - count(u.output_tokens) : u.input_tokens);
    output = count(gpt && u.output_tokens === undefined ? count(u.total_tokens) - input : u.output_tokens);
    total = count(gpt && u.total_tokens === undefined ? input + output : u.total_tokens);
    // No cache evidence means full input price. All output, including
    // reasoning, is priced at the same rate.
    cached = breakdown(gpt ? (u.input_tokens_details ?? undefined) : u.input_tokens_details, "cached_tokens", input, gpt);
    reasoning = breakdown(gpt ? (u.output_tokens_details ?? undefined) : u.output_tokens_details, "reasoning_tokens", output);
    if (gpt)
      detailsKnown =
        u.input_tokens_details != null &&
        record(u.input_tokens_details).cached_tokens !== undefined &&
        u.output_tokens_details != null &&
        record(u.output_tokens_details).reasoning_tokens !== undefined;
    limited = r.status === "incomplete" && record(r.incomplete_details).reason === "max_output_tokens";
    if (!limited && (r.status !== "completed" || r.incomplete_details != null)) throw invalid();
    text = list(r.output)
      .map((item) => {
        if (item.type === "reasoning") return "";
        if (item.type !== "message" || item.role !== "assistant") throw invalid();
        return list(item.content)
          .map((p) => {
            if (p.type !== "output_text") throw invalid();
            return plain(p.text);
          })
          .join("");
      })
      .join("");
  }
  const tokens = { input, output, cached, reasoning, tariff: model.tariff };
  const priced = price(tokens);
  if (!priced || total !== input + output || output > max || text.length > 131072 || (output <= reasoning && text)) throw invalid();
  return { text, limited, detailsKnown, usage: { tokens, receipt, cents: priced.cents, evidence: JSON.stringify(tokens) } };
}
