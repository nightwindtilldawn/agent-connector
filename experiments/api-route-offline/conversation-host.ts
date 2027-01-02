import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { mkdirSync, existsSync, writeFileSync, realpathSync, lstatSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "../../src/db.ts";
import { Registry } from "../../src/registry/registry.ts";
import { conversationFixtureAccount } from "../../src/api-routes/accounts.ts";
import { conversations } from "../../src/api-routes/conversations.ts";
import { conversationProject } from "../../src/api-routes/conversation-project.ts";
import { model, messageEndpoint, readTool, editTool } from "../../src/api-routes/claude-messages.ts";

type Client = Parameters<typeof conversations>[0]["client"];
export const originalNote = "Delivery is planned for Friday.";
// Standalone developer profile. No trial directory, owner credentials, installed project or real network transport.
export function offlineConversations(directory: string, client: Client) {
  const root = resolve(directory);
  const project = join(root, "workspace");
  mkdirSync(project, { recursive: true });
  for (const file of [root, project, join(root, "exclusive.sqlite"), join(root, "chat.sqlite"), join(root, "chat.sqlite-wal"), join(root, "chat.sqlite-shm")]) {
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info && (realpathSync.native(file) !== file || info.isSymbolicLink() || (!info.isDirectory() && info.nlink !== 1)))
      throw Error("Changed offline profile.");
  }
  const lock = new DatabaseSync(join(root, "exclusive.sqlite"));
  const store = conversationFixtureAccount();
  let database: DatabaseSync | undefined;
  const cleanup = () => {
    store.close();
    database?.close();
    lock.close();
  };
  try {
    lock.exec("BEGIN EXCLUSIVE");
    const note = join(project, "notes.txt");
    if (!existsSync(note)) writeFileSync(note, originalNote, { flag: "wx" });
    const db = (database = openDb(join(root, "chat.sqlite")));
    const inference = "synthetic-" + randomUUID();
    const reporting = "synthetic-" + randomUUID();
    const account = store.enable(store.add({ provider: "claude-agent", label: "Offline workspace", inference, reporting }).id);
    const registry = new Registry(db);
    registry.observe({
      kind: "route",
      subject: "claude-agent-qualification",
      field: "entitlement",
      scope: { account: account.id },
      value: true,
      source: { kind: "reader", id: "fixture" },
    });
    registry.promote("Synthetic conversation");
    // Independent simulator records survive restart. A missing exchange can never
    // be reconstructed by copying the gateway's estimate into a statement.
    db.exec("CREATE TABLE IF NOT EXISTS fixture_cost(id TEXT PRIMARY KEY,at INTEGER NOT NULL,micros INTEGER NOT NULL) STRICT");
    let requests = 0;
    const runtime = conversations({
      db,
      client,
      account,
      store,
      project: conversationProject(project, ["notes.txt"]),
      intervalMs: 2500,
      async read() {
        return store.withKey(account, "reporting", (key) => {
          if (key !== reporting) throw Error();
          const through = Date.now() - 1;
          const month = new Date(through).toISOString().slice(0, 7);
          const row = db.prepare("SELECT SUM(micros) AS amount FROM fixture_cost WHERE at BETWEEN ? AND ?").get(Date.parse(month + "-01T00:00:00Z"), through)!;
          if (row.amount === null) return [];
          const cents = Math.round(Number(row.amount) / 10000);
          const includedCents = Math.min(4, cents);
          return [{ provider: account.provider, account: account.id, currency: "USD", month, through, cents, includedCents, paidCents: cents - includedCents }];
        });
      },
      async stream(request) {
        if (request.url !== messageEndpoint || request.method !== "POST" || request.headers.get("x-api-key") !== inference || request.redirect !== "error")
          throw Error();
        requests++;
return fixtureResponse(request,(id,micros)=>db.prepare("INSERT INTO fixture_cost VALUES (?,?,?)").run(id, Date.now(), micros));
      },
    });
    return {
      ...runtime,
      count: () => requests,
      async close() {
        try {
          await runtime.close();
        } finally {
          cleanup();
        }
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export async function fixtureResponse(request:Request, record?:(id:string,micros:number)=>void) {
        const data = await request.json();
        if (data.model !== model || !data.stream || data.max_tokens > 8192) throw Error();
        const last = data.messages.at(-1).content;
        const prompt = typeof last === "string" ? last : "";
        const edit = /^edit notes\.txt:\s*(.+)$/i.exec(prompt);
        const name = data.tools?.length ? (/^read notes\.txt$/i.test(prompt) ? readTool : edit ? editTool : undefined) : undefined;
        const id = randomUUID();
        const limited = /^long reply$/i.test(prompt);
        const history = data.messages.slice(0, -1).filter((m: { role: string }) => m.role === "user");
        const message = Array.isArray(last)
          ? String(last[0].content)
          : limited
            ? "Part one of the supply analysis. The remaining risk is"
            : prompt.startsWith("Continue the previous answer")
              ? "a simultaneous outage. This completes the example."
              : /^format/i.test(prompt)
                ? "### Delivery plan\n\n| Depot | Units |\n| --- | --- |\n| A | 45 |\n| B | 32 |\n\n```math\n\\frac{45}{77}\n```\n\n```js\nconst units = 45 + 32;\n```"
                : "Offline reply to “" +
                  prompt.slice(0, 160) +
                  "”." +
                  (history.length ? " Previous prompt: " + String(history.at(-1).content).slice(0, 120) : "");
        const input = Math.ceil(Buffer.byteLength(JSON.stringify(data)) / 3);
        const output = limited ? data.max_tokens : Math.min(data.max_tokens, Math.ceil(message.length / 3) + 8);
        const signal = request.signal;
        return new Response(
          new ReadableStream({
            async start(c) {
              try {
                const emit = (type: string, fields = {}) =>
                  c.enqueue(new TextEncoder().encode("event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n"));
                emit("message_start", {
                  message: {
                    type: "message",
                    id: "msg_" + id,
                    role: "assistant",
                    model,
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: input, output_tokens: 0, service_tier: "standard" },
                  },
                });
                emit("content_block_start", {
                  index: 0,
                  content_block: name ? { type: "tool_use", id: "toolu_" + id, name, input: {} } : { type: "text", text: "" },
                });
                if (name)
                  emit("content_block_delta", {
                    index: 0,
                    delta: {
                      type: "input_json_delta",
                      partial_json: JSON.stringify({ path: "notes.txt", ...(edit ? { oldText: originalNote, newText: edit[1] } : {}) }),
                    },
                  });
                else
                  for (const text of message.match(/[\s\S]{1,12}/gu) ?? []) {
                    emit("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
                    await wait(/^slow reply$/i.test(prompt) ? 1800 : 25, undefined, { signal });
                  }
                emit("content_block_stop", { index: 0 });
                emit("message_delta", {
                  delta: { stop_reason: name ? "tool_use" : limited ? "max_tokens" : "end_turn", stop_sequence: null },
                  usage: { output_tokens: output },
                });
                record?.(id,input * 3 + output * 15);
                emit("message_stop");
                c.close();
              } catch {
                c.error(Error("Synthetic stream interrupted."));
              }
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
}
export async function rehearsalRequest(request:Request){
  if(!request.headers.get("x-api-key")?.startsWith("sk-ant-synthetic-")||request.redirect!=="error") throw Error();
  if(request.url==="https://api.anthropic.com/v1/models/"+model && request.method==="GET")return Response.json({id:model,type:"model"});
  if(request.url!==messageEndpoint||request.method!=="POST")throw Error();
  return fixtureResponse(request);
}
