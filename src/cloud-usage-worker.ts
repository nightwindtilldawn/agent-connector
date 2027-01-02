// One reading of a provider's cloud usage, in its own process, so the engine
// never holds the key. It gets what is already known and answers with numbers.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { CLOUD_USAGE_SOURCES } from "./agents/cloud-usage-sources.ts";
import { withUsageKey } from "./api-routes/usage-key.ts";
import type { CloudPass, KnownAgents } from "./cloud-usage.ts";

interface Order {
  source: string;
  dataDir: string;
  known: KnownAgents;
}
const PASS_LIMIT_MS = 4 * 60_000;

/** Starts one reading. Null when the process failed or gave no answer. */
export function readInWorker(order: Order, script = import.meta.filename): Promise<CloudPass | null> {
  const root = process.env.SystemRoot ?? "";
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, "--read"], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { SystemRoot: root, WINDIR: root, PATH: join(root, "System32") },
      timeout: PASS_LIMIT_MS,
    });
    let pass: CloudPass | null = null;
    child.once("message", (value) => {
      pass = value as CloudPass | null;
    });
    child.once("error", () => resolve(null));
    child.once("exit", (code) => resolve(code === 0 ? pass : null));
    child.send(order, (error) => {
      if (error) resolve(null);
    });
  });
}

async function answer({ source: id, dataDir, known }: Order): Promise<CloudPass | null> {
  const source = CLOUD_USAGE_SOURCES.find((s) => s.id === id);
  if (!source) return null;
  const off: CloudPass = { listed: null, unknown: 0, agents: [], more: false, problem: "off" };
  return (await withUsageKey(source, dataDir, (key) => source.read({ key, known, now: Date.now(), fetch }))) ?? off;
}

if (process.send && process.argv[2] === "--read") {
  // The engine stopped: so does this.
  process.once("disconnect", () => process.exit(1));
  process.once("message", async (order) => {
    let pass: CloudPass | null = null;
    try {
      pass = await answer(order as Order);
    } catch {
      // Never forward an error: it could name the key or the account.
    }
    process.send!(pass, () => process.exit(pass ? 0 : 1));
  });
}
