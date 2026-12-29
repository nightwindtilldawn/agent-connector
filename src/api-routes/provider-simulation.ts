import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import type { Db } from "../db.ts";
import type { ApiProvider } from "./provider-catalog.ts";
import type { PreviewTransport } from "./provider-chat.ts";
import { selectedModel } from "./provider-models.ts";
import { collectWindow, type CostWindow } from "./provider-costs.ts";

// Only the simulator writes these records. Do not reconstruct missing bills
// from the gateway, the conversation journal, a balance or a saved key.
export function simulation(db: Db, provider: ApiProvider, delay = 250): PreviewTransport {
  db.exec("CREATE TABLE IF NOT EXISTS simulated_invoice(id TEXT PRIMARY KEY,provider TEXT NOT NULL,at INTEGER NOT NULL,nanos INTEGER NOT NULL) STRICT");
  const account = "offline-conversation-fixture";
  const gemini = provider === "gemini-api",
    deep = provider === "deepseek-api";
  return {
    async send(request) {
      const { signal, headers } = request;
      const key = headers.get(gemini ? "x-goog-api-key" : "authorization");
      if (!key?.startsWith(gemini ? "synthetic-" : "Bearer synthetic-") || request.method !== "POST" || request.redirect !== "error") throw Error();
      const body = await request.json();
      const model = selectedModel(provider, gemini ? new URL(request.url).pathname.split("/").at(-1)?.split(":")[0] : body.model);
      const messages = gemini ? body.contents : deep ? body.messages : body.input;
      const max = gemini ? body.generationConfig.maxOutputTokens : deep ? body.max_tokens : body.max_output_tokens;
      const prompt = (index: number) => (gemini ? messages.at(index).parts[0].text : messages.at(index).content);
      const text =
        (messages.length === 1
          ? "First message received."
          : "Following up on “" +
            Array.from(String(prompt(-3)))
              .slice(0, 50)
              .join("") +
            "”.") +
        " You wrote “" +
        Array.from(String(prompt(-1)))
          .slice(0, 96)
          .join("") +
        "”.";
      const input = Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 3);
      const cached = messages.length === 1 ? 0 : Math.floor(input / 4);
      const output = Math.min(max, Math.ceil(Buffer.byteLength(text) / 4) + 4);
      const id = randomUUID();
      await wait(delay, undefined, { signal });
      db.prepare("INSERT INTO simulated_invoice VALUES (?,?,?,?)").run(
        id,
        provider,
        Date.now(),
        model.input * (input - cached) + model.cached * cached + model.output * output,
      );
      if (gemini)
        return Response.json({
          responseId: id,
          modelVersion: model.id,
          candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
          usageMetadata: {
            promptTokenCount: input,
            cachedContentTokenCount: cached,
            candidatesTokenCount: output - 4,
            thoughtsTokenCount: 4,
            totalTokenCount: input + output,
          },
        });
      if (deep)
        return Response.json({
          id,
          model: model.id,
          choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: input,
            prompt_cache_hit_tokens: cached,
            prompt_cache_miss_tokens: input - cached,
            completion_tokens: output,
            total_tokens: input + output,
          },
        });
      return Response.json({
        id,
        model: model.id,
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        usage: {
          input_tokens: input,
          input_tokens_details: { cached_tokens: cached },
          output_tokens: output,
          output_tokens_details: { reasoning_tokens: 4 },
          total_tokens: input + output,
        },
      });
    },
    async collect(key) {
      if (!key.startsWith("synthetic-")) throw Error();
      const now = Date.now();
      const current = new Date(now);
      const windows: CostWindow[] = [];
      for (const month of [current.getUTCMonth() - 1, current.getUTCMonth()]) {
        const start = Date.UTC(current.getUTCFullYear(), month, 1);
        const finish = Date.UTC(current.getUTCFullYear(), month + 1, 1);
        const latest = db.prepare("SELECT MAX(at) AS at FROM simulated_invoice WHERE provider=? AND at>=? AND at<?").get(provider, start, finish)?.at;
        if (typeof latest !== "number") continue;
        // Invoice capture precedes delivery and settlement. Let the closed
        // interval advance past both. Once the simulator has been quiet for
        // a minute (longer than a turn), replay instead of writing forever.
        const end = Math.min(finish, Math.floor(Math.min(now, latest + 60000) / 1000) * 1000);
        if (end <= latest) continue;
        const window = { provider, account, start, end, revision: 0, complete: true };
        const daily = [];
        for (let at = start; at < end; at += 86400000) {
          const until = Math.min(at + 86400000, end);
          const sum = db.prepare("SELECT SUM(nanos) AS n FROM simulated_invoice WHERE provider=? AND at>=? AND at<?").get(provider, at, until)?.n;
          const usd = Number(sum ?? 0) / 1e9;
          daily.push({ at, until, usd });
        }
        const data = gemini
          ? daily.map(({ at, until, usd }) => ({ start: at, end: until, project: account, service: "Gemini API", currency: "USD", cost: usd }))
          : deep
            ? daily.map(({ at, until, usd }) => ({ start: at, end: until, account, currency: "USD", gross_usd: usd }))
            : provider === "xai-api"
              ? {
                  limitReached: false,
                  timeSeries: [{ group: [], dataPoints: daily.map(({ at, usd }) => ({ timestamp: new Date(at).toISOString(), values: [usd] })) }],
                }
              : {
                  has_more: false,
                  next_page: null,
                  data: daily.map(({ at, until, usd }) => ({
                    start_time: at / 1000,
                    end_time: until / 1000,
                    results: [{ project_id: account, amount: { currency: "usd", value: usd } }],
                  })),
                };
        windows.push(
          await collectWindow(window, 0, key, {
            async request(query) {
              if (query.headers.get("authorization") !== "Bearer " + key || query.redirect !== "error") throw Error();
              return Response.json(data);
            },
            async readExport() {
              return { ...window, data };
            },
          }),
        );
      }
      return windows;
    },
  };
}
