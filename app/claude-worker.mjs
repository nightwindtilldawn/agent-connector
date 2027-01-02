// Only the private Windows host can grant a paid send. The SDK receives a
// short-lived loopback token, never a vault credential or a project path.
import { join, dirname } from "node:path";
import { mkdirSync, lstatSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { accountFile } from "../src/api-routes/account-protection.ts";
import { openClaudeSession } from "../src/api-routes/openai-session.ts";
import { supervisedConversations } from "../src/api-routes/conversations.ts";
import { conversationProject } from "../src/api-routes/conversation-project.ts";
import { openClaudeClient } from "../src/api-routes/claude-sdk.ts";

const rehearsal = process.argv[2] === "--rehearse";
if (!process.send || (!rehearsal && process.argv[2] !== "--supervised")) throw Error();
const stream = rehearsal ? (await import("../experiments/api-route-offline/conversation-host.ts")).rehearsalRequest : (request) => fetch(request);
const root = join(process.env.LOCALAPPDATA, rehearsal ? "AgentConnector-Claude-Rehearsal" : "AgentConnector-Claude-Trial");
mkdirSync(root, { recursive: true });
const folder = dirname(accountFile(root));
function safe(file) {
  const name = join(folder, file);
  const entry = lstatSync(name, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1 || realpathSync.native(name).toLowerCase() !== name.toLowerCase())) throw Error();
  return name;
}
for (const suffix of ["-wal", "-shm", "-journal"]) safe("trial.sqlite" + suffix);
const lock = new DatabaseSync(safe("trial-lock.sqlite"));
lock.exec("BEGIN EXCLUSIVE");
const db = openDb(safe("trial.sqlite"));
let chat,
  client,
  access,
  busy = false;
const lifetime = new AbortController();
process.on("message", async (msg) => {
  if (busy) return;
  busy = true;
  try {
    if (!chat) {
      if (msg.op !== "start" || access) throw Error();
      access = openClaudeSession(join(process.env.LOCALAPPDATA, "AgentConnector-API-Setup"), msg.input, rehearsal);
      client = await openClaudeClient(AbortSignal.any([lifetime.signal, AbortSignal.timeout(30000)]));
      const id = createHash("sha256")
        .update(JSON.stringify([access.account.id, access.account.revision]))
        .digest("hex");
      const notes = join(folder, "notes-" + id);
      mkdirSync(notes, { recursive: true });
      if (realpathSync.native(notes).toLowerCase() !== notes.toLowerCase() || !lstatSync(notes).isDirectory()) throw Error();
      const file = join(notes, "notes.txt");
      if (!lstatSync(file, { throwIfNoEntry: false })) writeFileSync(file, rehearsal ? "Delivery is planned for Friday." : "Private notes.", { flag: "wx" });
      const project = conversationProject(realpathSync.native(notes), ["notes.txt"]);
      lifetime.signal.throwIfAborted();
      chat = await supervisedConversations({
        db,
        access,
        client,
        project,
        stream: (request) => {
          lifetime.signal.throwIfAborted();
          return stream(new Request(request, { signal: AbortSignal.any([lifetime.signal, request.signal]) }));
        },
      });
    } else if (msg.op === "prepare") {
      process.send({ approval: chat.prepare(msg.input) });
      return;
    } else if (msg.op === "confirm") chat.confirm(msg.nonce);
    else if (msg.op === "dismiss") chat.dismiss();
    else if (msg.op === "change") chat.change(msg.input);
    else if (msg.op !== "view") throw Error();

    process.send({ view: { provider: "claude-agent", supervised: { rehearsal }, claude: chat.view() } });
  } catch {
    chat?.dismiss();
    if (process.connected) process.send(null);
  } finally {
    busy = false;
  }
});
process.once("disconnect", async () => {
  lifetime.abort();
  await chat?.close();
  await client?.close();
  access?.store.close();
  db.close();
  lock.close();
  process.exit(0);
});
