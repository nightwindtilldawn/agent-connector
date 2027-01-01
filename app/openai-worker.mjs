// Private desktop IPC only. This process never exposes a vault operation to
// the renderer. The native parent alone can return a one-use confirmation.
import { join } from "node:path";
import { mkdirSync, lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { accountFile } from "../src/api-routes/account-protection.ts";
import { openAISession } from "../src/api-routes/openai-session.ts";
import { supervisedChat } from "../src/api-routes/provider-chat.ts";

const rehearsal = process.argv[2] === "--rehearse";
if (!process.send || (!rehearsal && process.argv[2] !== "--supervised")) throw Error("Desktop required.");
const send = rehearsal ? (await import("../experiments/api-route-offline/openai-fixture.mjs")).fixtureRequest : (request) => fetch(request);
const root = join(process.env.LOCALAPPDATA, rehearsal ? "AgentConnector-GPT-Rehearsal" : "AgentConnector-GPT-Supervised");
mkdirSync(root, { recursive: true });
const file = accountFile(root);
for (const suffix of [".lock", "-wal", "-shm"]) {
  const entry = lstatSync(file + suffix, { throwIfNoEntry: false });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw Error();
}
const lock = new DatabaseSync(file + ".lock");
lock.exec("BEGIN EXCLUSIVE");
const db = openDb(file);
let chat;
process.on("message", (msg) => {
  try {
    if (!chat) {
      if (msg.op !== "start") throw Error();
      const access = openAISession(join(process.env.LOCALAPPDATA, "AgentConnector-API-Setup"), msg.input, rehearsal);
      chat = supervisedChat(db, access, send);
    } else if (msg.op === "prepare") {
      process.send({ approval: chat.prepare(msg.input) });
      return;
    } else if (msg.op === "confirm") chat.confirm(msg.nonce);
    else if (msg.op === "dismiss") chat.dismiss();
    else if (msg.op === "change") chat.change(msg.input);
    else if (msg.op !== "view") throw Error();
    process.send({ view: chat.view() });
  } catch {
    chat?.dismiss();
    process.send(null);
  }
});
process.once("disconnect", async () => {
  await chat?.close();
  db.close();
  lock.close();
  process.exit(0);
});
