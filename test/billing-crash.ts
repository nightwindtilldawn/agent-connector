// Deliberately abandon a disposable ledger at a specific point in the real writer.
// The parent checks the exit code, WAL contents and behavior on the next Engine start.
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";

const [, , file, task, stage] = process.argv;
const db = openDb(file);
const requests = new Billing(db).requests;
if (stage === "before hold" || stage === "before report") {
  db.function("interrupt", () => process.exit(stage === "before hold" ? 86 : 88));
  db.exec(`CREATE TEMP TRIGGER interrupt_write BEFORE INSERT ON audit_log
    WHEN NEW.action='billing-request' AND NEW.outcome='${stage === "before hold" ? "held" : "reported"}'
    BEGIN SELECT interrupt(); END`);
}
await requests.forward(
  { task, attempt: "retry", identity: "sample", ceiling: 15 },
  () => true,
  async (report) => {
    if (stage === "after hold") process.exit(87);
    const result = await report({ receipt: "synthetic receipt", cents: 10, evidence: "synthetic usage" });
    if (stage === "after report" && result === "counted") process.exit(89);
  },
);
throw Error("Writer did not reach the requested crash point.");
