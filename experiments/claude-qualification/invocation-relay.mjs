// The same stdio server and HTTP client as the installed relay, pointed at a disposable test engine.
import { runRelay } from "../../src/relay/relay.ts";
import { writeFile } from "node:fs/promises";
process.env.AGENT_CONNECTOR_DATA = process.argv[2];
// Optional coordinator-owned startup marker in this disposable launch's profile. Never supplied by a sample call.
if (process.argv[3]) await writeFile(process.argv[3], String(process.pid), { flag: "wx" });
await runRelay({ client: "claude", sessionEnv: "CLAUDE_CODE_SESSION_ID" });
