import { collectWindow, type CostWindow } from "./provider-costs.ts";
import type { TextModel } from "./provider-models.ts";
import { textReceipt } from "./provider-text.ts";

const invalid = () => Error("OpenAI response unavailable.");
type Fetch = (request: Request) => Promise<Response>;
const api = "https://api.openai.com/v1/";

// JSON.parse validates the syntax but silently keeps the last value for a
// repeated name. Check the original wire data before using any parsed fields.
// Only decoded names within the same object collide. Skip quoted answer text.
function eventRecord(data: string) {
  const parsed = JSON.parse(data);
  const objects: Set<string>[] = [];
  for (let i = 0; i < data.length; i++) {
    if (data[i] === "{") objects.push(new Set());
    else if (data[i] === "}") objects.pop();
    else if (data[i] === '"') {
      const start = i++;
      while (i < data.length && data[i] !== '"') {
        if (data[i] === "\\") i++;
        i++;
      }
      let next = i + 1;
      while (next < data.length && /\s/.test(data[next])) next++;
      if (data[next] !== ":") continue;
      const names = objects.at(-1);
      const name = JSON.parse(data.slice(start, i + 1));
      if (!names || names.has(name)) throw invalid();
      names.add(name);
      // A tiny positive value such as 1e-999 would otherwise parse as zero.
      if (name === "cache_write_tokens") {
        let value = next + 1;
        while (value < data.length && /\s/.test(data[value])) value++;
        if (Number.parseFloat(data.slice(value)) === 0 && (data[value] !== "0" || /[.eE]/.test(data[value + 1]))) throw invalid();
      }
    }
  }
  return parsed;
}

// Only closed UTC days are comparable. Ask for current and prior months
// independently so an empty current day cannot erase an earlier correction.
export async function openAICosts(project: string, key: string, send: Fetch, now = new Date()) {
  const reports: CostWindow[] = [];
  const year = now.getUTCFullYear(),
    month = now.getUTCMonth();
  const midnight = Date.UTC(year, month, now.getUTCDate());
  for (const m of [month - 1, month]) {
    const start = Date.UTC(year, m, 1);
    const end = Math.min(midnight, Date.UTC(year, m + 1, 1));
    if (start === end) continue;
    try {
      const result = await collectWindow({ provider: "openai-api", account: project, start, end }, 0, key, {
        request: (req) => send(new Request(req, { signal: AbortSignal.timeout(15000) })),
        async readExport() {
          throw invalid();
        },
      });
      reports.push(result);
    } catch {
      // Never substitute zero for an inaccessible report.
    }
  }
  return reports;
}

export async function checkGPTModel(model: TextModel, key: string, project: string | undefined, send: Fetch, signal: AbortSignal) {
  if (model.provider !== "openai-api" || !/^[a-z0-9.-]+$/.test(model.id)) throw invalid();
  const request = new Request(api + "models/" + model.id, {
    signal,
    redirect: "error",
    headers: { authorization: "Bearer " + key, ...(project ? { "OpenAI-Project": project } : {}) },
  });
  const response = await send(request);
  if (response.status !== 200 || response.redirected || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) throw invalid();
  const record = await response.json();
  if (record?.object !== "model" || record.id !== model.id || signal.aborted) throw invalid();
}

export type GPTStage =
  | "event JSON"
  | "unexpected usage"
  | "headers"
  | "stream read"
  | "event sequence"
  | "output evidence"
  | "completion"
  | "missing completion"
  | "trailing data"
  | "token usage"
  | "cache write usage"
  | "text mismatch";

// Only a complete terminal response can produce a receipt. The final message,
// request identity, model and usage must agree with the streamed text.
export async function gptStream(
  model: TextModel,
  response: Response,
  max: number,
  progress: (text: string) => void,
  stage?: (code: GPTStage) => void,
  signal?: AbortSignal,
) {
  stage?.("headers");
  if (
    model.provider !== "openai-api" ||
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") ?? "")
  )
    throw invalid();
  let id = "",
    text = "",
    buffer = "",
    done = false,
    size = 0,
    sequence = -1;
  let terminal: Response | undefined;
  // This route requests one plain text message with no tools or reasoning.
  // Optional item/part completion frames are independent evidence, not deltas.
  let messageId: string | undefined,
    itemStatus: string | undefined,
    phase = 0,
    emptyItem = false;
  const identify = (value: unknown) => {
    if (value === undefined) return;
    if (typeof value !== "string" || !value || (messageId && messageId !== value)) throw invalid();
    messageId = value;
  };
  function advance(next: number) {
    if (phase > next || (phase === next && next !== 3)) throw invalid();
    phase = next;
  }
  function message(item: { id?: unknown; type?: unknown; role?: unknown; status?: unknown; content?: { type?: unknown; text?: unknown }[] }, added = false) {
    if (item?.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) throw invalid();
    identify(item.id);
    if (added) {
      if (item.content.length || (item.status !== undefined && item.status !== "in_progress")) throw invalid();
      return;
    }
    if (item.status !== undefined) {
      if ((item.status !== "completed" && item.status !== "incomplete") || (itemStatus && item.status !== itemStatus)) throw invalid();
      itemStatus = item.status;
    }
    if (item.content.length === 0 && !text && (phase < 2 || emptyItem)) {
      emptyItem = true;
      return;
    }
    if (emptyItem) throw invalid();
    if (item.content.length !== 1 || item.content[0]?.type !== "output_text" || item.content[0].text !== text) throw invalid();
  }
  function event(frame: string) {
    stage?.(terminal ? "trailing data" : "event sequence");
    let name = "",
      data = "";
    for (const line of frame.split(/\r?\n/)) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:") && !name) name = line.slice(6).trim();
      else if (line.startsWith("data:") && !data) data = line.slice(5).trim();
      else throw invalid();
    }
    if (!data && !name) return;
    if (done) throw invalid();
    if (terminal && data === "[DONE]" && !name) {
      done = true;
      return;
    }
    if (terminal) throw invalid();
    stage?.("event JSON");
    const e = eventRecord(data);
    stage?.("event sequence");
    // Some examples start at one. Once created, require every event in order.
    if (!id && e?.sequence_number === 1) sequence = 0;
    if (!e || typeof e.type !== "string" || (name && name !== e.type) || !Number.isSafeInteger(e.sequence_number) || e.sequence_number !== ++sequence)
      throw invalid();
    if (e.usage != null || (e.type !== "response.completed" && e.type !== "response.incomplete" && e.response?.usage != null)) {
      stage?.("unexpected usage");
      throw invalid();
    }
    if (!id) {
      if (e.type !== "response.created" || e.response?.model !== model.id || typeof e.response?.id !== "string" || !e.response.id || e.response.store === true)
        throw invalid();
      if ((e.response.status !== undefined && e.response.status !== "in_progress") || e.response.error || e.response.incomplete_details) throw invalid();
      id = e.response.id;
      progress("");
      return;
    }
    if (e.response && (e.response.id !== id || e.response.model !== model.id)) throw invalid();
    stage?.("output evidence");
    if ((e.output_index !== undefined && e.output_index !== 0) || (e.content_index !== undefined && e.content_index !== 0)) throw invalid();
    identify(e.item_id);
    switch (e.type) {
      case "response.in_progress":
        if (phase || e.response?.status !== "in_progress" || e.response.error || e.response.incomplete_details) throw invalid();
        return;
      case "response.output_item.added":
        advance(1);
        message(e.item, true);
        return;
      case "response.content_part.added":
        advance(2);
        if (e.part?.type !== "output_text" || e.part.text !== "") throw invalid();
        return;
      case "response.output_text.done":
        advance(4);
        if (e.text !== text) throw invalid();
        return;
      case "response.content_part.done":
        advance(5);
        if (e.part?.type !== "output_text" || e.part.text !== text) throw invalid();
        return;
      case "response.output_item.done":
        message(e.item);
        advance(6);
        return;
      case "response.output_text.delta":
        advance(3);
        if (typeof e.delta !== "string" || text.length + e.delta.length > 131072) throw invalid();
        if (e.delta) {
          text += e.delta;
          progress(text);
        }
        return;
      case "response.completed":
      case "response.incomplete": {
        stage?.("completion");
        const r = e.response;
        if (
          !r ||
          r.id !== id ||
          r.object !== "response" ||
          e.type !== "response." + r.status ||
          r.error ||
          (r.max_output_tokens != null && r.max_output_tokens !== max) ||
          r.store === true
        )
          throw invalid();
        if (!Array.isArray(r.output) || r.output.length > 1 || (!r.output.length && (phase || messageId))) throw invalid();
        if (r.output.length) message(r.output[0]);
        if (itemStatus && itemStatus !== r.status) throw invalid();
        const details = r.usage?.input_tokens_details;
        if (details && Object.hasOwn(details, "cache_write_tokens") && details.cache_write_tokens !== 0) {
          stage?.("cache write usage");
          throw invalid();
        }
        terminal = Response.json(r);
        return;
      }
      default:
        throw invalid();
    }
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  stage?.("stream read");
  const reader = response.body.getReader();
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  let drained = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value: bytes } = await reader.read();
      // Cancellation can resolve an outstanding read with done=true, even
      // after a terminal event. It does not establish a clean end of stream.
      signal?.throwIfAborted();
      if (done) {
        drained = true;
        break;
      }
      size += bytes.length;
      if (size > 8000000) throw invalid();
      buffer += decoder.decode(bytes, { stream: true });
      let sep: RegExpExecArray | null;
      while ((sep = /\r?\n\r?\n/.exec(buffer))) {
        event(buffer.slice(0, sep.index));
        stage?.("stream read");
        buffer = buffer.slice(sep.index + sep[0].length);
      }
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    if (!drained) stop();
    reader.releaseLock();
  }
  stage?.(terminal ? "trailing data" : "missing completion");
  if ((buffer + decoder.decode()).trim() || !terminal) throw invalid();
  stage?.("token usage");
  const result = await textReceipt(model, terminal, max);
  if (result.text !== text) {
    stage?.("text mismatch");
    throw invalid();
  }
  return result;
}

// Fixed origin and paths, with no redirect, provider selection or retry.
export function openAITransport(project: string | undefined, send: Fetch) {
  const route: Fetch = (req) => {
    const url = new URL(req.url);
    if (url.origin !== "https://api.openai.com" || req.redirect !== "error" || url.hash) throw invalid();
    if (url.pathname === "/v1/organization/costs") {
      if (!project || req.method !== "GET" || url.searchParams.get("project_ids") !== project) throw invalid();
    } else if (
      req.headers.get("OpenAI-Project") !== (project ?? null) ||
      url.search ||
      !((req.method === "POST" && url.pathname === "/v1/responses") || (req.method === "GET" && /^\/v1\/models\/[a-z0-9.-]+$/.test(url.pathname)))
    )
      throw invalid();
    return send(req);
  };
  return { send: route, collect: (key: string) => (project ? openAICosts(project, key, route) : Promise.resolve([])) };
}
