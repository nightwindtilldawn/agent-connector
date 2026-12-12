import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, copyFileSync, readdirSync, constants } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parse } from "smol-toml";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalPath } from "./messaging/projects.ts";
import { config } from "./config.ts";
import { readSecret, rotateSecret } from "./secret-file.ts";
import { grokKeyFile } from "./messaging/integrations/grok.ts";

import { grokTls } from "./relay/grok-tls.ts";

const begin = "# >>> Agent Connector Grok MCP";
const end = "# <<< Agent Connector Grok MCP";

const isTable = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
/** A shallow copy of `entries` with `like`'s prototype (smol-toml's tables have none), so deep comparisons hold. */
const sameKind = (like: object, entries: object): Record<string, unknown> => Object.assign(Object.create(Object.getPrototypeOf(like)), entries);
/** A parsed config with an empty `mcp_servers` table dropped, so "removed our only server" compares equal either way. */
function withoutEmptyServers(config: Record<string, unknown>) {
  const out = sameKind(config, config);
  if (isTable(out.mcp_servers) && Object.keys(out.mcp_servers).length === 0) delete out.mcp_servers;
  return out;
}

/**
 * Grok rewrites config.toml when a setting changes in its UI (Shift+Tab saves the permission mode, for example). The
 * rewrite keeps our server but drops the comment markers around it, as `[mcp_servers.agent_connector]` and
 * `[mcp_servers.agent_connector.headers]` tables. This says whether the unmarked entry has exactly the shape the
 * installer writes (our relay URL on a valid port, our credential file, the session header and nothing else) and
 * returns its URL. A shape alone proves nothing about who wrote it: manageGrok adopts it only with its installation
 * record (installationFile).
 */
export function rewrittenEntryUrl(parsed: Record<string, unknown>, keyFile: string): string | null {
  const servers = parsed.mcp_servers;
  if (!isTable(servers) || !Object.hasOwn(servers, "agent_connector")) return null;
  const entry = servers.agent_connector;
  if (!isTable(entry) || !isDeepStrictEqual(Object.keys(entry).sort(), ["bearer_token_file", "headers", "url"])) return null;
  const port = typeof entry.url === "string" ? /^https:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp\/grok$/.exec(entry.url)?.[1] : undefined;
  if (!port || Number(port) > 65535 || entry.bearer_token_file !== keyFile) return null;
  // smol-toml's tables have a null prototype, so compare keys and value, not the object.
  const headers = entry.headers;
  if (!isTable(headers) || !isDeepStrictEqual(Object.keys(headers), ["x-mcp-session-id"]) || headers["x-mcp-session-id"] !== "{{session_id}}") return null;
  return entry.url as string;
}

/**
 * The file without the unmarked `[mcp_servers.agent_connector]` and `[mcp_servers.agent_connector.headers]` tables:
 * their header lines, assignments and blank lines go; comments stay where they are (one may explain the next table);
 * a leading byte-order mark stays. Throws when the result doesn't parse to exactly the original minus our entry.
 */
export function withoutRewrittenEntry(text: string, parsed: Record<string, unknown>, parse: (s: string) => Record<string, unknown>) {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines = text.slice(bom.length).split(/(?<=\n)/);
  const header = /^[ \t]*\[[ \t]*mcp_servers\.agent_connector(?:\.headers)?[ \t]*\][ \t]*(?:#.*)?\r?\n?$/;
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (/^[ \t]*\[/.test(line)) skipping = header.test(line);
    if (!skipping || /^[ \t]*#/.test(line)) kept.push(line);
  }
  let result = kept.join("");
  // Blank lines the removed tables leave at the end of the file.
  if (/\n$/.test(text)) result = result.replace(/(?:\r?\n[ \t]*)+$/, "") + (result.trim() ? (text.endsWith("\r\n") ? "\r\n" : "\n") : "");
  result = bom + result;
  const servers = parsed.mcp_servers as Record<string, unknown>;
  const { agent_connector: _ours, ...others } = servers;
  const expected = sameKind(parsed, { ...parsed, mcp_servers: sameKind(servers, others) });
  if (!isDeepStrictEqual(withoutEmptyServers(parse(result)), withoutEmptyServers(expected)))
    throw Error("Grok rewrote the Agent Connector entry in a form that can't be removed safely; remove [mcp_servers.agent_connector] by hand.");
  return result;
}

/**
 * Which Grok config files this data folder installed into, and with which URL: written by install, an entry dropped
 * by remove. One data folder (one credential) can serve several Grok homes, so the record is a list, and the
 * credential is discarded only when the last installation is removed. An entry leaves only by removal against its
 * own file: a home that is absent for now (a disconnected drive, a file being replaced) keeps its entry. Files are
 * named by their canonical absolute path (canonicalPath: on-disk case, links resolved), so another spelling of the
 * same file matches and the same relative spelling from two folders doesn't. A record that is there but can't be read
 * stops install, remove and rotate before they change anything, so ownership is never lost by misreading it.
 * revoke-credential still discards the credential: that is an explicit request.
 */
export const installationFile = (dir: string) => join(dir, "grok-installation.json");
export interface Installation {
  config: string;
  url: string;
  /**
   * When install first wrote this entry into that file (ms). Grok loads its MCP servers when a session starts (E6),
   * so a session opened earlier never loaded this one. Absent when that time isn't known (an entry from before this
   * field, or one adopted without it): then nothing is said about a session's age.
   */
  installedAt?: number;
}
/**
 * The canonical identity of a config file. For a file (or folders) that doesn't exist now, its nearest existing
 * folder's canonical path with the rest as written, so a home that's gone can still be removed by its path.
 */
export function fileIdentity(file: string): string {
  let path = resolve(file);
  const rest: string[] = [];
  for (;;) {
    const canonical = canonicalPath(path);
    if (canonical) return rest.length ? join(canonical, ...rest.reverse()) : canonical;
    const parent = dirname(path);
    if (parent === path) return resolve(file);
    rest.push(basename(path));
    path = parent;
  }
}
/** The record: an empty list when there is none; `unreadable` when one is there but can't be read or understood. */
function readInstallations(dir: string): { installations: Installation[] } | { unreadable: string } {
  let text: string;
  try {
    text = readFileSync(installationFile(dir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { installations: [] };
    return { unreadable: (error as Error).message };
  }
  try {
    const v = JSON.parse(text);
    const valid = (i: unknown) =>
      !!i &&
      typeof (i as Installation).config === "string" &&
      typeof (i as Installation).url === "string" &&
      ((i as Installation).installedAt === undefined || Number.isSafeInteger((i as Installation).installedAt));
    if (v?.schema === "grok-installation/1" && Array.isArray(v.installations) && v.installations.every(valid)) return { installations: v.installations };
  } catch {}
  return { unreadable: "it isn't a grok-installation/1 record" };
}
/**
 * When this data folder's entry was first written into that Grok home's config, for telling which open sessions
 * predate it. Undefined when there is no installation there, its time isn't known, or the record can't be read.
 */
export function grokInstalledAt(home = config.grokHome, dir = config.dataDir): number | undefined {
  try {
    const read = readInstallations(dir);
    if ("unreadable" in read || !read.installations.length) return undefined;
    const here = fileIdentity(join(home, "config.toml"));
    return read.installations.find((i) => i.config === here)?.installedAt;
  } catch {
    return undefined;
  }
}
function writeInstallations(dir: string, installations: Installation[]) {
  const target = installationFile(dir);
  if (!installations.length) return rmSync(target, { force: true });
  const tmp = `${target}.${randomUUID()}`;
  writeFileSync(tmp, JSON.stringify({ schema: "grok-installation/1", installations }) + "\n", { flag: "wx" });
  renameSync(tmp, target);
}

export function manageGrok(action: string, _legacyId?: string, home = config.grokHome, dir = config.dataDir, port = config.relayPort, now = Date.now()) {
  const key = grokKeyFile(dir),
    file = join(home, "config.toml");
  if (action !== "status") mkdirSync(dir, { recursive: true });
  if (action === "install" && (!Number.isInteger(port) || port < 1 || port > 65535 || port === config.port))
    throw Error("Invalid or conflicting Grok relay port");
  // SQLite releases the OS lock on process death. The database file may remain.
  const lock = action === "status" ? undefined : new DatabaseSync(join(dir, "grok-install-lock.db"));
  let homeLock: DatabaseSync | undefined;
  try {
    lock?.exec("BEGIN IMMEDIATE");
    if (["revoke", "deny-session", "allow-session"].includes(action))
      throw Error("Manage integration and session access through M2 workbench revoke/restore. To discard only the installation bearer use revoke-credential.");
    if (action === "revoke-credential") {
      rmSync(key, { force: true });
      rmSync(join(dir, "grok-mcp-key"), { force: true });
      return;
    }
    if (action !== "status") {
      mkdirSync(home, { recursive: true });
      homeLock = new DatabaseSync(join(home, ".agent-connector-install-lock.db"));
      homeLock.exec("BEGIN IMMEDIATE");
    }
    const readConfig = () => (existsSync(file) ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file)) : "");
    const current = readConfig();
    const block = [
      begin,
      "[mcp_servers.agent_connector]",
      `url = "https://127.0.0.1:${port}/mcp/grok"`,
      `bearer_token_file = ${JSON.stringify(key)}`,
      'headers = { "x-mcp-session-id" = "{{session_id}}" }',
      end,
    ].join("\n");
    const parseConfig = (s: string) => parse(s.replace(/^\uFEFF/, ""));
    const parsed = parseConfig(current);
    const markers = [...current.matchAll(/^# (?:>>>|<<<) Agent Connector Grok MCP\r?$/gm)];
    if (markers.length && (markers.length !== 2 || markers[0][0].trimEnd() !== begin || markers[1][0].trimEnd() !== end))
      throw Error("Ambiguous Grok MCP installation block");
    const pos = markers[0]?.index ?? -1;
    const stop = markers[1]?.index ?? -1;
    // Without markers, Grok may have rewritten our block (rewrittenEntryUrl). It is ours only when this data folder's
    // installation record names this file and that URL; then the file without it is the base. An entry of our shape
    // with no such record is someone else's to remove: it is reported, never adopted.
    const shapedUrl = pos < 0 ? rewrittenEntryUrl(parsed, key) : null;
    // Other homes' installations are kept whatever happens to this one. Every change needs the record read; status
    // needs it only to judge an unmarked entry.
    const here = fileIdentity(file);
    const read = action !== "status" || shapedUrl !== null ? readInstallations(dir) : { installations: [] };
    if ("unreadable" in read)
      throw Error(
        `Can't read the Grok installation record ${installationFile(dir)} (${read.unreadable}). Nothing was changed; repair or remove that file, then retry.`,
      );
    const recorded = read.installations;
    const elsewhere = recorded.filter((i) => i.config !== here);
    const owned = shapedUrl !== null && recorded.some((i) => i.config === here && i.url === shapedUrl);
    const unproven = shapedUrl !== null && !owned;
    const rewritten = owned ? withoutRewrittenEntry(current, parsed, parseConfig) : null;
    const base = rewritten ?? (pos < 0 ? current : current.slice(0, pos) + current.slice(stop + end.length).replace(/^\r?\n/, ""));
    const installed = pos >= 0 || rewritten !== null;
    // The URL of the entry that was in the file before this run, when it is ours.
    let installedUrl = owned ? shapedUrl : null;
    const unprovenHelp = `${file} has an [mcp_servers.agent_connector] entry without the installer's markers, and this data folder has no record of installing it. Remove that entry (and its headers table) by hand, then run install.`;
    const unmanaged = parseConfig(base);
    let legacy = false;
    const oldKey = join(dir, "grok-mcp-key");
    if (pos >= 0) {
      const owned = parsed.mcp_servers as Record<string, unknown> | undefined;
      const entry = owned?.agent_connector as Record<string, unknown> | undefined;
      legacy = entry?.bearer_token_file === oldKey && typeof entry.url === "string" && entry.url.startsWith("http://");
      if (
        !entry ||
        entry.bearer_token_file !== (legacy ? oldKey : key) ||
        typeof entry.url !== "string" ||
        !/^https?:\/\/127\.0\.0\.1:\d+\/mcp\/grok$/.test(entry.url)
      )
        throw Error("Unrecognized managed Grok configuration");
      if (!legacy && !entry.url.startsWith("https://")) throw Error("Unsafe Grok credential URL");
      installedUrl = entry.url;
      const expected = block.replace(JSON.stringify(key), JSON.stringify(legacy ? oldKey : key)).replace(`https://127.0.0.1:${port}/mcp/grok`, entry.url);
      if (current.slice(pos, stop + end.length).replace(/\r\n/g, "\n") !== expected) throw Error("Edited managed Grok configuration");
      const rebuilt = parseConfig(base + "\n" + expected);
      if (!isDeepStrictEqual(rebuilt, parsed)) throw Error("Removal would affect unrelated TOML settings");
    }
    if (action === "install" && Object.hasOwn(unmanaged, "mcp_servers")) {
      const servers = unmanaged.mcp_servers;
      if (!servers || typeof servers !== "object" || Array.isArray(servers) || servers instanceof Date) throw Error("Expected mcp_servers to be a TOML table");
      if (Object.hasOwn(servers, "agent_connector")) throw Error(unproven ? unprovenHelp : "Unmanaged MCP entry already exists");
    }
    if (action === "status")
      return legacy
        ? "legacy HTTP installation; upgrade required"
        : unproven
          ? "not managed: " + unprovenHelp
          : !installed
            ? "not installed"
            : !readSecret(key)
              ? "revoked"
              : rewritten !== null
                ? "installed (Grok rewrote the managed block; install restores its markers); each session must bind"
                : "installed; each session must bind";
    if (action === "rotate") {
      if (legacy || !installed || !readSecret(key)) throw Error("Install explicitly before rotating");
      rotateSecret(key);
      return;
    }
    if (action !== "install" && action !== "remove") throw Error("Expected install, status, rotate, remove, or revoke-credential");
    if (action === "remove" && unproven) throw Error(unprovenHelp);
    if (action === "remove" && !installed) {
      writeInstallations(dir, elsewhere);
      if (elsewhere.length) return `Nothing installed in ${file}. Kept the credential: it is still installed in ${elsewhere.map((i) => i.config).join(", ")}.`;
      rmSync(oldKey, { force: true });
      rmSync(key, { force: true });
      return;
    }
    if (action === "install") {
      grokTls();
      const markers = join(dir, "revoked-sessions");
      if (existsSync(markers) && readdirSync(markers).length) throw Error("Reconcile legacy session denials with M2 AgentAccess before installing.");
    }
    const next = action === "remove" ? base : base + (base && !base.endsWith("\n") ? "\n" : "") + block + "\n";
    if (current !== next) {
      parseConfig(next);
      if (existsSync(file)) {
        const backup = file + ".agent-connector-backup";
        if (!existsSync(backup)) copyFileSync(file, backup, constants.COPYFILE_EXCL);
      }
      // Validate before publishing the credential, and publish configuration only after the key exists.
      let createdKey = false;
      const tmp = file + ".agent-connector-" + randomUUID();
      try {
        writeFileSync(tmp, next, { mode: 0o600, flag: "wx" });
        if (readConfig() !== current) throw Error("Grok configuration changed during update");
        if (action === "install" && !readSecret(key)) {
          rotateSecret(key);
          createdKey = true;
        }
        renameSync(tmp, file);
      } catch (error) {
        if (createdKey) rmSync(key, { force: true });
        throw error;
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    if (legacy || action === "install") rmSync(oldKey, { force: true });
    if (action === "remove") {
      writeInstallations(dir, elsewhere);
      if (!elsewhere.length) rmSync(key, { force: true });
    }
    if (action === "install" && !readSecret(key)) rotateSecret(key);
    // What lets a later run recognize this entry if Grok rewrites the file without the markers.
    if (action === "install") {
      const identity = fileIdentity(file);
      const url = `https://127.0.0.1:${port}/mcp/grok`;
      // Installing over the same entry keeps its first time (unknown stays unknown: open sessions may have loaded
      // it). A new entry, or a new URL, starts now: no session open before this has it.
      const installedAt = installedUrl === url ? recorded.find((i) => (i.config === identity || i.config === here) && i.url === url)?.installedAt : now;
      writeInstallations(dir, [
        ...elsewhere.filter((i) => i.config !== identity),
        { config: identity, url, ...(installedAt !== undefined && { installedAt }) },
      ]);
      return "Installed. Grok loads tool servers when a session starts: open a new Grok session to use Agent Connector. Sessions already open stay view-only.";
    }
  } finally {
    homeLock?.close();
    lock?.close();
  }
}

if (import.meta.main) console.log(manageGrok(process.argv[2], process.argv[3]) ?? "Done.");
