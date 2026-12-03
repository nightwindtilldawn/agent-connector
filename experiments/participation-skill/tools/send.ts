// Experiment sender: one message from this Claude Code session through the real relay. Args: <to> <reply|noreply> <text>
import { RelayClient } from "../../../src/relay/relay.ts";
const [to, mode, ...words] = process.argv.slice(2);
const client = new RelayClient({ client: "claude", sessionEnv: "CLAUDE_CODE_SESSION_ID" });
const r = await client.call("send_message", { to, text: words.join(" "), require_reply: mode === "reply" }, undefined);
console.log(JSON.stringify(r.result));
