import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, copyFileSync, constants } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parse } from "smol-toml";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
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
  if (action === "install" && (!Number.isInteger(port) || port < 1 || port > 65535 || port === config.port))
    throw Error("Invalid or conflicting Grok relay port");
  // SQLite releases the OS lock on process death. The database file may remain.
  const lock = new DatabaseSync(join(dir, "grok-install-lock.db"));
  let homeLock: DatabaseSync | undefined;
  try {
    lock.exec("BEGIN IMMEDIATE");
    if (action === "deny-session" || action === "allow-session") {
      if (!id || !grokSessionId.test(id)) throw Error("Invalid Grok session ID");
      setSessionAllowed(dir, "grok:" + id, action === "allow-session");
      return;
    }
    if (action === "revoke") {
      rmSync(key, { force: true });
      return;
    }
    mkdirSync(home, { recursive: true });
    homeLock = new DatabaseSync(join(home, ".agent-connector-install-lock.db"));
    homeLock.exec("BEGIN IMMEDIATE");
    const readConfig = () => (existsSync(file) ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file)) : "");
    const current = readConfig();
    const block = [
      begin,
      "[mcp_servers.agent_connector]",
      `url = "http://127.0.0.1:${port}/mcp/grok"`,
      `bearer_token_file = ${JSON.stringify(key)}`,
      'headers = { "x-mcp-session-id" = "{{session_id}}" }',
      end,
    ].join("\n");
    const parsed = parse(current);
    const markers = [...current.matchAll(/^# (?:>>>|<<<) Agent Connector Grok MCP\r?$/gm)];
    if (markers.length && (markers.length !== 2 || markers[0][0].trimEnd() !== begin || markers[1][0].trimEnd() !== end))
      throw Error("Ambiguous Grok MCP installation block");
    const pos = markers[0]?.index ?? -1;
    const stop = markers[1]?.index ?? -1;
    const base = pos < 0 ? current : current.slice(0, pos) + current.slice(stop + end.length).replace(/^\r?\n/, "");
    const unmanaged = parse(base);
    if (pos >= 0) {
      const owned = parsed.mcp_servers as Record<string, unknown> | undefined;
      const entry = owned?.agent_connector as Record<string, unknown> | undefined;
      if (!entry || entry.bearer_token_file !== key || typeof entry.url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\/mcp\/grok$/.test(entry.url))
        throw Error("Unrecognized managed Grok configuration");
      const expected = block.replace(`http://127.0.0.1:${port}/mcp/grok`, entry.url);
      if (current.slice(pos, stop + end.length).replace(/\r\n/g, "\n") !== expected) throw Error("Edited managed Grok configuration");
      const rebuilt = parse(base + "\n" + expected);
      if (!isDeepStrictEqual(rebuilt, parsed)) throw Error("Removal would affect unrelated TOML settings");
    }
    if (action === "install" && Object.hasOwn(unmanaged, "mcp_servers")) {
      const servers = unmanaged.mcp_servers;
      if (!servers || typeof servers !== "object" || Array.isArray(servers) || servers instanceof Date) throw Error("Expected mcp_servers to be a TOML table");
      if (Object.hasOwn(servers, "agent_connector")) throw Error("Unmanaged MCP entry already exists");
    }
    if (action === "status") return pos < 0 ? "not installed" : readSecret(key) ? "installed; each session must bind" : "revoked";
    if (action === "rotate") {
      if (pos < 0 || !readSecret(key)) throw Error("Install explicitly before rotating");
      rotateSecret(key);
      return;
    }
    if (action !== "install" && action !== "remove") throw Error("Expected install, status, rotate, revoke, remove, deny-session or allow-session");
    if (action === "remove" && pos < 0) {
      rmSync(key, { force: true });
      return;
    }
    const next = action === "remove" ? base : base + (base && !base.endsWith("\n") ? "\n" : "") + block + "\n";
    if (current !== next) {
      parse(next);
      if (existsSync(file)) {
        const backup = file + ".agent-connector-backup";
        if (!existsSync(backup)) copyFileSync(file, backup, constants.COPYFILE_EXCL);
      }
      const tmp = file + ".agent-connector-" + randomUUID();
      try {
        writeFileSync(tmp, next, { mode: 0o600, flag: "wx" });
        if (readConfig() !== current) throw Error("Grok configuration changed during update");
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    if (action === "remove") rmSync(key, { force: true });
    if (action === "install" && !readSecret(key)) rotateSecret(key);
  } finally {
    homeLock?.close();
    lock.close();
  }
}

if (import.meta.main) console.log(manageGrok(process.argv[2], process.argv[3]) ?? "Done.");
