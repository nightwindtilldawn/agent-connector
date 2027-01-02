// One isolated preview profile per provider. Only synthetic leases exist here.
// No renderer-selected path, upstream, reporting input or stored credentials.
import { join } from "node:path";
import { mkdirSync, lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { accountFile } from "../src/api-routes/account-protection.ts";
import { apiProviders } from "../src/api-routes/provider-catalog.ts";
import { previewChat } from "../src/api-routes/provider-chat.ts";
import { simulation } from "../src/api-routes/provider-simulation.ts";

const provider = process.argv[2];
if (!apiProviders.some((p) => p.id === provider)) throw Error();
const root = join(process.env.LOCALAPPDATA, "AgentConnector-Offline-Preview-v1", provider);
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
process.on("message", (input) => {
  try {
    if (!chat) chat = previewChat(db, provider, input, simulation(db, provider), 1500);
    else if (input !== null) chat.change(input);
    process.send(chat.view());
  } catch {
    process.send(null);
  }
});
process.once("disconnect", async () => {
  await chat?.close();
  db.close();
  lock.close();
  process.exit(0);
});
