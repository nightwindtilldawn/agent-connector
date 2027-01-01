import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { model, messageEndpoint } from "../../src/api-routes/claude-messages.ts";
import { parseClaudeCosts } from "../../src/api-routes/claude-costs.ts";
import type { Sample } from "../../src/api-routes/workbench.ts";
import type { Statement } from "../../src/billing-statements.ts";

// A separate synthetic provider ledger. Receipts come from the stream and
// statements from this ledger. Neither is supplied by the renderer or SDK.
export function providerFixture() {
  const inference = "synthetic-" + randomUUID();
  const reporting = "synthetic-" + randomUUID();
  const costs = new Map<string, number>();
  let requests = 0;
  return {
    inference,
    reporting,
    count: () => requests,
    read(key: string, account: string): Statement[] {
      if (key !== reporting) throw Error();
      const through = Date.now() - 1;
      const month = new Date(through).toISOString().slice(0, 7);
      const cents = costs.get(month);
      if (!cents) return [];
      // Accelerate the provider's reporting clock for the disposable demo.
      const start = month + "-01T00:00:00Z";
      const end = new Date(through + 1).toISOString();
      const workspace = "wrkspc_fixture";
      const page = {
        has_more: false,
        next_page: null,
        data_refreshed_at: end,
        data: [
          {
            starting_at: start,
            ending_at: end,
            group: { workspace_id: workspace },
            cost: { currency: "USD", amount: cents.toFixed(6) },
          },
        ],
      };
      return [
        {
          provider: "claude-agent",
          account,
          month,
          currency: "USD",
          through,
          ...parseClaudeCosts(page, workspace, Date.parse(start), through + 1, Date.now()),
        },
      ];
    },
    async stream(request: Request, sample: Sample, index: number) {
      const signal = request.signal;
      if (
        request.url !== messageEndpoint ||
        request.method !== "POST" ||
        request.redirect !== "error" ||
        request.headers.get("x-api-key") !== inference ||
        signal.aborted
      )
        throw Error();
      const body = await request.text();
      if (JSON.parse(body).service_tier !== "standard_only" || JSON.parse(body).max_tokens !== 128 || body.includes('"cache_control"')) throw Error();
      if (sample === "followup" && JSON.parse(body).messages.length < 3) throw Error("Missing conversation history.");
      const tool = sample === "tool" && index === 0;
      const id = randomUUID();
      const month = new Date().toISOString().slice(0, 7);
      requests++;
      costs.set(month, (costs.get(month) ?? 0) + 2);
      const last = JSON.stringify(JSON.parse(body).messages.at(-1));
      const message =
        sample === "tool"
          ? last.includes("Preview ready.")
            ? "Preview approved."
            : "Preview declined."
          : sample === "followup"
            ? "I resumed our offline conversation."
            : sample === "slow"
              ? "This is a slow reply."
              : "Hello from the offline Claude Agent.";
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            const emit = (type: string, fields = {}) =>
              controller.enqueue(encoder.encode("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n"));
            emit("message_start", {
              message: {
                type: "message",
                id: "msg_" + id,
                role: "assistant",
                model,
                diagnostics: null,
                container: null,
                stop_details: null,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 6500, output_tokens: 0, service_tier: "standard", cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              },
            });
            emit("content_block_start", {
              index: 0,
              content_block: tool ? { type: "tool_use", id: "toolu_" + id, name: "mcp__fixture__preview", input: {} } : { type: "text", text: "", citations: null },
            });
            if (tool) emit("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: "{}" } });
            else
              for (const text of message.split(/(?<= )/)) {
                emit("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
                await wait(sample === "slow" ? 1400 : 100, undefined, { signal });
              }
            emit("content_block_stop", { index: 0 });
            emit("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null, container: null, stop_details: null }, usage: { output_tokens: 33 } });
            emit("message_stop");
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  };
}
