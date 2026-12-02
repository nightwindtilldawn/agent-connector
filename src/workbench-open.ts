// npm run open: opens the workbench in the default browser, signed in by a
// one-time link (docs/stage-7-design.md §7.11). For running the engine without
// the app (npm start); the app's tray has the same thing as "Open in browser".
// `npm run open -- --dev` signs in the hot-reload page (npm run dev:web) instead.
import { dataDirOf, pairingLink, readWorkbenchKey, runningEngine } from "../app/engine.mjs";
import { openLink } from "./open-app.ts";

const dataDir = dataDirOf();
const engine = await runningEngine(dataDir);
const key = readWorkbenchKey(dataDir);
if (!engine || !key) {
  console.error("Agent Connector isn't running. Start it first (npm start, or the app).");
  process.exit(1);
}
try {
  const link = await pairingLink(engine, key, process.argv.includes("--dev") ? 5173 : engine.port);
  openLink(link);
  console.log("Opened the workbench in your browser. The sign-in link works once, within 2 minutes:");
  console.log(link);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
