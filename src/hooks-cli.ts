// npm run hooks:install | hooks:remove | hooks:status
import { hookCommand, hookStatus, installHook, removeHook } from "./hooks-install.ts";

const action = process.argv[2] ?? "status";
try {
  const status = action === "install" ? installHook() : action === "remove" ? removeHook() : hookStatus();
  console.log(`Claude Code settings: ${status.settings}`);
  if (status.error) console.log(`Problem: ${status.error}`);
  console.log(`Approval hook: ${status.installed ? (status.outdated ? "installed, but for another copy" : "installed") : "not installed"}`);
  if (action === "install") console.log(`Command: ${hookCommand()}`);
} catch (error) {
  console.error(`Could not ${action} the hook: ${(error as Error).message}`);
  process.exit(1);
}
