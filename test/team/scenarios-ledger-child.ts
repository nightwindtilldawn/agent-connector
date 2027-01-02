// A process that ends in the middle of an upgrade of the ledger, as in a power cut or a killed app (scenario 28,
// test/team/scenarios-ledger.test.ts): node scenarios-ledger-child.ts <ledger> <step>. It applies the steps before
// that one, does all of that one's work, and is gone before the transaction could end.
import "./homes.ts";
import { writeSync } from "node:fs";
import { openDb } from "../../src/db.ts";
import { MIGRATIONS } from "../../src/migrations.ts";

const [file, step] = process.argv.slice(2);
openDb(
  file!,
  MIGRATIONS.filter((m) => m.version <= Number(step)).map((m) => ({
    ...m,
    up(db) {
      // Hardly any page is kept in memory, so what the step writes is on the disk before the process goes.
      if (m.version === Number(step)) db.exec("PRAGMA cache_size = 1");
      m.up(db);
      if (m.version !== Number(step)) return;
      writeSync(1, db.isTransaction ? "in the step's transaction" : "outside any transaction");
      process.kill(process.pid, "SIGKILL");
    },
  })),
);
writeSync(1, "the upgrade ended");
