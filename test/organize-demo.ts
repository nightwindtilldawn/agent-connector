// npm run organize:demo [-- --suggest]
//
// The rehearsal of session organization (test/organize-world.ts), served to be looked at: a made-up project with 22
// sessions of five providers. Nothing is live: no agent is started, no provider is asked anything and nothing is sent.
// It works in a new temporary folder, never in Agent Connector's own, and removes it when it is stopped (Ctrl+C).
// AGENT_CONNECTOR_PORT names a free port that isn't Agent Connector's own. With --suggest everything waits for you.
import "./team/homes.ts";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pairingLink } from "../app/engine.mjs";
import { watchTurns } from "../src/compose.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { NO_PAGE, pageBuilt } from "./team/harness.ts";
import { organizeWorld } from "./organize-world.ts";

const port = Number(process.env.AGENT_CONNECTOR_PORT);
const webDir = resolve(import.meta.dirname, "..", "dist", "web");
const refuse = (reason: string): never => {
  console.error(reason);
  process.exit(2);
};
if (!(Number.isInteger(port) && port > 0)) refuse("Set AGENT_CONNECTOR_PORT to a free port that isn't Agent Connector's own.");
if (!pageBuilt(webDir)) refuse(NO_PAGE);

const root = mkdtempSync(join(tmpdir(), "ac-organize-demo-"));
const w = await organizeWorld(root);
const key = randomBytes(24).toString("hex");
const instance = randomBytes(16).toString("hex");
watchTurns(w);
const server = startServer({
  ...w,
  dataDir: join(root, "data"),
  externalShutdown: true,
  requests: new Requests(),
  webDir,
  port,
  workbenchKey: key,
  instance,
});
await Promise.race([once(server, "listening"), once(server, "error").then(([error]) => refuse(`Port ${port}: ${(error as Error).message}`))]);
const streams = await w.before();
w.owner.actions.length = 0;
w.workClaims.setSettings(w.project, { organize: process.argv.includes("--suggest") ? "suggest" : "auto" });
await w.days(streams);
const m = w.measure();
console.log(`${m.right} of the ${m.shouldHavePlace} sessions that belong in a workstream are in theirs, and ${m.waiting} suggestions wait for you.`);
console.log("What the agents say is written in the demo: it shows what Agent Connector does with it, not how well a model sorts.");
const timer = setInterval(() => w.pass(), 5000);
console.log(`Open this once, within 2 minutes: ${await pairingLink({ port, instance, pid: process.pid }, key, port)}`);
console.log("Press Ctrl+C to stop.");
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const)
  process.once(signal, () => {
    clearInterval(timer);
    server.close();
    server.closeAllConnections();
    w.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    process.exit(0);
  });
