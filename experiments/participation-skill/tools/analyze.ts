// Experiment analyzer. Args: <codex thread id> <msg id...>
// Reads the Codex chat's rollout (what the model saw and did) and the engine's journal (what was authorized and delivered).
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const [thread, ...ids] = process.argv.slice(2);
function find(dir: string): string | null {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) { const f = find(p); if (f) return f; }
    else if (e.includes(thread)) return p;
  }
  return null;
}
// Archived chats move to archived_sessions; the log itself is unchanged.
const codex = join(process.env.USERPROFILE!, ".codex");
const file = find(join(codex, "sessions")) ?? find(join(codex, "archived_sessions"));
if (!file) throw new Error(`No Codex log for ${thread}`);
const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const text = readFileSync(file, "utf8");
console.log("rollout:", file.replace(process.env.USERPROFILE!, "~")); // no user name in the results
// Conditions: the settings Codex ran each turn with, from its own turn_context records (observed).
const ctx = lines.filter((j) => j.type === "turn_context").map((j) => j.payload);
const settings = [...new Set(ctx.map((c: any) => JSON.stringify({ model: c.model, effort: c.effort ?? c.reasoning_effort, approval: c.approval_policy, sandbox: c.sandbox_policy?.type ?? c.sandbox_policy })))];
console.log("settings (observed, per turn):", settings.join(" | "));
const mcp = text.match(/"mcp__agent_connector":"[^"]*"/)?.[0] ?? "(agent_connector namespace not listed)";
console.log("MCP namespace as Codex lists it (observed):", mcp);
// Discovery: the skill is in the session's list of available skills (observed in what Codex was given).
const listed = lines.some((j) => j.payload?.type === "message" && j.payload.role !== "assistant" && JSON.stringify(j.payload.content ?? "").includes("agent-connector-participation:"))
  || /- agent-connector-participation:/.test(text);
console.log("skill discovered (listed among available skills, observed):", listed);
// The bootstrap: an "## Agent Connector" section in the project instructions Codex loaded (<INSTRUCTIONS>), and
// which variant: naming the skill (condition 3) or standalone (condition 4).
const flat = text.replace(/\\n/g, " ");
const section = flat.match(/<INSTRUCTIONS>[^<]*?## Agent Connector(.*?)<\/INSTRUCTIONS>/)?.[1];
const variant = section === undefined ? "absent" : /agent-connector-participation/.test(section) ? "present, names the skill" : "present, standalone";
console.log("AGENTS.md bootstrap in context (observed):", variant);
for (const id of ids) {
  const at = lines.findIndex((j) => j.payload?.type === "message" && j.payload.role === "user" && JSON.stringify(j.payload.content).includes(`msg ${id}`));
  if (at < 0) { console.log(`${id}: not seen by the model`); continue; }
  const turn: any[] = [];
  for (let i = at + 1; i < lines.length; i++) {
    const p = lines[i].payload ?? {};
    if (p.type === "message" && p.role === "user") break;
    turn.push(lines[i]);
  }
  const calls = turn.filter((j) => /_call$/.test(j.payload?.type ?? "")).map((j) => {
    const p = j.payload;
    return `${p.type}:${p.name ?? ""}${p.namespace ? `(${p.namespace})` : ""} ${String(p.arguments ?? p.input ?? JSON.stringify(p.query ?? p.queries ?? "")).replace(/\s+/g, " ").slice(0, 140)}`;
  });
  const said = turn.filter((j) => j.payload?.type === "message" && j.payload.role === "assistant").map((j) => j.payload.content.map((c: any) => c.text).join(" ").replace(/\s+/g, " ").slice(0, 120));
  const skillRead = turn.some((j) => /_call$/.test(j.payload?.type ?? "") && JSON.stringify(j.payload).includes("agent-connector-participation"));
  console.log(`\n${id}:`);
  console.log("  skill activated (a tool call opened its SKILL.md, observed):", skillRead);
  console.log("  tool calls:", calls.length ? "" : "(none)");
  for (const c of calls) console.log("   -", c);
  console.log("  chat output (observed):", JSON.stringify(said));
}
const db = new DatabaseSync(join(process.env.LOCALAPPDATA!, "agent-connector", "ledger.db"), { readOnly: true });
console.log("\njournal (engine, observed): authorization = the reply was recorded and accepted; delivery = its state");
for (const id of ids) {
  const m = db.prepare("SELECT id, state, require_reply FROM agent_messages WHERE id = ?").get(id) as any;
  const replies = db.prepare("SELECT id, state, text, from_agent, reason FROM agent_messages WHERE reply_to = ?").all(id) as any[];
  console.log(` ${id}: ${m?.state} (require_reply ${m?.require_reply}) -> replies: ${replies.length ? replies.map((r) => `${r.id} ${r.from_agent} ${r.state}${r.reason ? ` (${r.reason})` : ""} ${JSON.stringify(r.text)}`).join("; ") : "none"}`);
}
