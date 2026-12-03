// A real server for engine-start.test.ts. It exits once it is listening, or
// when CHILD_EXIT_FILE appears, so the test can see the exit cleanup run.
// Windows does not deliver a catchable signal to a spawned process.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { Requests } from "../src/requests.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { startServer } from "../src/server.ts";

const dataDir = process.env.CHILD_DATA ?? "";
const port = Number(process.env.CHILD_PORT);
const exitFile = process.env.CHILD_EXIT_FILE;
const db = openDb(join(dataDir, "ledger.db"));
const server = startServer({
  db,
  integrations: new Integrations(),
  engine: new Engine(db, []),
  requests: new Requests(),
  webDir: dataDir,
  dataDir,
  port,
});
server.on("error", (error: NodeJS.ErrnoException) => {
  console.error(error);
  process.exit(1);
});
server.on("listening", () => {
  console.log("listening");
  if (!exitFile) process.exit(0);
  const timer = setInterval(() => {
    if (existsSync(exitFile)) process.exit(0);
  }, 20);
  timer.unref();
});
