// Interactive owner maintenance, outside the app. Never runs at startup.
import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { accountFile } from "../src/api-routes/account-protection.ts";
import { applyRecovery, previewRecovery } from "./gpt-recovery.ts";

const [action, month, requests, tokens, cents, binding] = process.argv.slice(2);
const apply = action === "--apply";
if (process.platform !== "win32" || (!apply && action !== "--inspect") || process.argv.length !== (apply ? 8 : 7) || (apply && !/^[a-f0-9]{64}$/.test(binding)))
  throw Error("Expected --inspect MONTH REQUESTS TOTAL_TOKENS DISPLAYED_CENTS or --apply with the inspected binding.");
const reading = { month, requests: Number(requests), tokens: Number(tokens), displayedCents: Number(cents) };
const root = join(process.env.LOCALAPPDATA, "AgentConnector-GPT-Supervised");
lstatSync(join(root, "api-accounts", "accounts.sqlite"));
const file = accountFile(root);
for (const suffix of [".lock", "-wal", "-shm", "-journal", ".lock-journal"]) {
  const entry = lstatSync(file + suffix, { throwIfNoEntry: false });
  if ((suffix === ".lock" && !entry) || (entry && (!entry.isFile() || entry.nlink !== 1))) throw Error("Unexpected GPT profile.");
}
const lock = new DatabaseSync(file + ".lock");
try {
  lock.exec("BEGIN EXCLUSIVE");
  const db = new DatabaseSync(file, { readOnly: !apply });
  try {
    if (apply) db.exec("PRAGMA synchronous=FULL");
    if (db.prepare("PRAGMA quick_check").get().quick_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get())
      throw Error("Ledger integrity check failed.");
    console.log(JSON.stringify(apply ? applyRecovery(db, reading, binding) : previewRecovery(db, reading)));
  } finally {
    db.close();
  }
} finally {
  lock.close();
}
