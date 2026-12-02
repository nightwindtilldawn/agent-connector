import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, openSync, closeSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.ts";
import { readSecret, rotateSecret } from "./secret-file.ts";
import { grokKeyFile, grokSessionId } from "./messaging/integrations/grok.ts";

import { setSessionAllowed } from "./messaging/session-access.ts";

const begin = "# >>> Agent Connector Grok MCP";
const end = "# <<< Agent Connector Grok MCP";
export function manageGrok(action: string, id?: string, home = config.grokHome, dir = config.dataDir, port = config.relayPort) {
  const key = grokKeyFile(dir),
    file = join(home, "config.toml");
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, "grok-install.lock");
  const fd = openSync(lock, "wx", 0o600);
  try {
    if (action === "deny-session" || action === "allow-session") {
      if (!id || !grokSessionId.test(id)) throw Error("Invalid Grok session ID");
      setSessionAllowed(dir, "grok:" + id, action === "allow-session");
      return;
    }
    if (action === "revoke") {
      rmSync(key, { force: true });
      return;
    }
    const current = existsSync(file) ? readFileSync(file, "utf8") : "";
    const block = [
      begin,
      "[mcp_servers.agent_connector]",
      `url = "http://127.0.0.1:${port}/mcp/grok"`,
      `bearer_token_file = ${JSON.stringify(key)}`,
      'headers = { "x-mcp-session-id" = "{{session_id}}" }',
      end,
    ].join("\n");
    const pos = current.indexOf(begin),
      stop = current.indexOf(end);
    if (pos < 0 !== stop < 0 || (pos >= 0 && (stop < pos || current.indexOf(begin, pos + 1) >= 0 || current.indexOf(end, stop + 1) >= 0)))
      throw Error("Ambiguous Grok MCP installation block");
    const base = pos < 0 ? current : current.slice(0, pos) + current.slice(stop + end.length).replace(/^\r?\n/, "");
    if (action === "status") return pos < 0 ? "not installed" : readSecret(key) ? "installed; each session must bind" : "revoked";
    if (action === "rotate") {
      if (pos < 0 || !readSecret(key)) throw Error("Install explicitly before rotating");
      rotateSecret(key);
      return;
    }
    if (action !== "install" && action !== "remove") throw Error("Expected install, status, rotate, revoke, remove, deny-session or allow-session");
    if (action === "remove") {
      rmSync(key, { force: true });
      if (pos < 0) return;
    }
    if (action === "install" && /^\s*\[mcp_servers\.(?:agent_connector|"agent_connector"|'agent_connector')\]/m.test(base))
      throw Error("Unmanaged MCP entry already exists");
    mkdirSync(home, { recursive: true });
    const next = action === "remove" ? base : base + (base && !base.endsWith("\n") ? "\n" : "") + block + "\n";
    if (current !== next) {
      const tmp = file + ".agent-connector-" + process.pid;
      try {
        writeFileSync(tmp, next, { mode: 0o600, flag: "wx" });
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    if (action === "install" && !readSecret(key)) rotateSecret(key);
  } finally {
    closeSync(fd);
    rmSync(lock);
  }
}

if (import.meta.main) console.log(manageGrok(process.argv[2], process.argv[3]) ?? "Done.");
