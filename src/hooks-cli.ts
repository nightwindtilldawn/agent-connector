// npm run hooks:install | hooks:remove | hooks:status [claude|codex]
import { HOOK_AGENTS, hookCommand, hookStatus, installHook, removeHook, type HookAgent } from "./hooks-install.ts";

const action = process.argv[2] ?? "status";
const agent = (process.argv[3] ?? "claude") as HookAgent;
const NAMES: Record<HookAgent, string> = { claude: "Claude Code", codex: "Codex" };
if (!HOOK_AGENTS.includes(agent)) {
  console.error(`Unknown agent "${agent}": use ${HOOK_AGENTS.join(" or ")}.`);
  process.exit(1);
}
try {
  const status = action === "install" ? installHook(agent) : action === "remove" ? removeHook(agent) : hookStatus(agent);
  console.log(`${NAMES[agent]} hook settings: ${status.settings}`);
  if (status.error) console.log(`Problem: ${status.error}`);
  console.log(`Approval hook: ${status.installed ? (status.outdated ? "installed, but for another copy" : "installed") : "not installed"}`);
  if (action === "install") console.log(`Command: ${hookCommand(agent)}`);
  if (action === "install" && agent === "codex")
    console.log('Codex runs it once you trust it: in Codex, click "Review hooks" above the message box, then "Allow all".');
} catch (error) {
  console.error(`Could not ${action} the hook: ${(error as Error).message}`);
  process.exit(1);
}
