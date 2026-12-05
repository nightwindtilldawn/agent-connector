// Topology control: forward only this synthetic test's stdio to a second-generation relay.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const relay = fileURLToPath(new URL("../../src/relay/relay.ts", import.meta.url));
const child = spawn(process.execPath, [relay, "--client", "claude", "--session-env", "CLAUDE_CODE_SESSION_ID"],
  { stdio: "inherit", windowsHide: true });
const [code] = await once(child, "close");
process.exitCode = code ?? 1;
