// Prints a one-time sign-in link for the preview engine: node link.mjs   (reads state.json beside it)
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = fileURLToPath(new URL(".", import.meta.url));
const { data, repo } = JSON.parse(readFileSync(join(here, "state.json"), "utf8"));
const { pairingLink, readWorkbenchKey, runningEngine } = await import(pathToFileURL(join(repo, "app/engine.mjs")).href);
const engine = await runningEngine(data);
if (!engine) { console.error("The preview engine isn't running."); process.exit(1); }
console.log(await pairingLink(engine, readWorkbenchKey(data)));
