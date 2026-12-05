// The same stdio server and HTTP client as the installed relay, pointed at a disposable test engine.
import { runRelay } from "../../src/relay/relay.ts";
process.env.AGENT_CONNECTOR_DATA = process.argv[2];
await runRelay({ client: "claude", sessionEnv: "CLAUDE_CODE_SESSION_ID" });
