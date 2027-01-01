import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
// No sockets. The desktop rehearsal uses the same Responses request parser,
// confirmation handshake, metering and durable journal as supervised chat.
export async function fixtureRequest(req) {
  const url = new URL(req.url);
  if (url.origin !== "https://api.openai.com" || req.redirect !== "error") throw Error();
  if (url.pathname === "/v1/organization/costs") {
    if (!req.headers.get("authorization")?.startsWith("Bearer sk-admin-synthetic-")) throw Error();
    const start = Number(url.searchParams.get("start_time")),
      end = Number(url.searchParams.get("end_time"));
    const data = [];
    for (let day = start; day < end; day += 86400)
      data.push({
        start_time: day,
        end_time: day + 86400,
        results: [{ project_id: url.searchParams.get("project_ids"), amount: { currency: "usd", value: "0.00" } }],
      });
    return Response.json({ has_more: false, data });
  }
  if (!req.headers.get("authorization")?.startsWith("Bearer synthetic-")) throw Error();
  if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) return Response.json({ object: "model", id: url.pathname.split("/").at(-1) });
  if (req.method !== "POST" || url.pathname !== "/v1/responses") throw Error();
  const body = await req.json();
  if (!body.stream || body.store !== false || body.tools || !body.input.length) throw Error();
  const start = { object: "response", id: "resp_" + randomUUID(), model: body.model, max_output_tokens: body.max_output_tokens, store: false };
  const text = body.input.length === 1 ? "Offline GPT first turn." : "Offline GPT follow-up with context.";
  const usage = {
    input_tokens: 64,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens: 12,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 76,
  };
  const item_id = "msg_" + randomUUID();
  const part = { type: "output_text", text };
  const item = { id: item_id, type: "message", role: "assistant", status: "completed", content: [part] };
  const index = { output_index: 0, content_index: 0, item_id };
  const terminal = {
    ...start,
    status: "completed",
    service_tier: "default",
    output: [item],
    usage,
  };
  const frames = [
    { type: "response.created", response: { ...start, status: "in_progress" } },
    { type: "response.in_progress", response: { ...start, status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", ...index, part: { ...part, text: "" } },
    { type: "response.output_text.delta", ...index, delta: text },
    { type: "response.output_text.done", ...index, text },
    { type: "response.content_part.done", ...index, part },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: terminal },
  ];
  return new Response(
    new ReadableStream({
      async start(controller) {
        for (const [sequence_number, frame] of frames.entries()) {
          controller.enqueue(new TextEncoder().encode("event: " + frame.type + "\ndata: " + JSON.stringify({ ...frame, sequence_number }) + "\n\n"));
          await wait(30);
        }
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
