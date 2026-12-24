// Twelve servers in one process, one after the other, for engine-start.test.ts: a rehearsal that restarts its engine
// does this. It says how many hooks they put on the process's exit, then exits.
import "./team/homes.ts";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { Requests } from "../src/requests.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { startServer } from "../src/server.ts";

const before = process.listenerCount("exit");
for (let i = 0; i < 12; i++) {
  const dataDir = join(process.env.CHILD_DATA ?? "", String(i));
  mkdirSync(dataDir, { recursive: true });
  const db = openDb(join(dataDir, "ledger.db"));
  const server = startServer({
    externalShutdown: true,
    db,
    integrations: new Integrations(),
    engine: new Engine(db, []),
    requests: new Requests(),
    webDir: dataDir,
    dataDir,
    port: 0,
  });
  await once(server, "listening");
}
console.log(`hooks: ${process.listenerCount("exit") - before}`);
process.exit(0);
