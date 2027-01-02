// For a real engine in a test (node --import): while the file named by LEDGER_OUT_OF_REACH exists, every use of the
// engine's ledger fails, as on a disk without space, or while another program holds it.
import { existsSync } from "node:fs";
import { DatabaseSync, StatementSync } from "node:sqlite";

const marker = process.env.LEDGER_OUT_OF_REACH;
const refuse = () => {
  if (existsSync(marker)) throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
};
for (const [of, names] of [
  [DatabaseSync.prototype, ["exec", "prepare"]],
  [StatementSync.prototype, ["run", "get", "all", "iterate"]],
])
  for (const name of names) {
    const real = of[name];
    of[name] = function (...args) {
      refuse();
      return real.apply(this, args);
    };
  }
