// Installs Agent Connector's DeepSeek Harness plugin (deepseek-plugin/), or
// removes it: the module is copied into Agent Connector's data folder under a
// name that carries its version, and one marked row in $DSH_HOME/cordis.patch.yml
// loads it into every Harness host, which reloads when the file changes.
// Harness does not reload a changed file under an id it already runs, so the
// file name and the row id both change with the module's text. Rules follow
// agent-hud-open's clients/deepseek/patch.rs and deepseek_plugin/mod.rs.
//
// The patch file must stay a top-level YAML list: an empty or comments-only
// file stops every Harness profile from starting. So a removal that leaves no
// rows writes `[]`, or deletes a file that held only Agent Connector's row.
//
//   npm run dsh-plugin:install | dsh-plugin:remove | dsh-plugin:status
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { config } from "./config.ts";
import { publishInstallFile, readInstallFile } from "./install-file.ts";

export const DSH_PLUGIN_SOURCE = resolve(import.meta.dirname, "..", "deepseek-plugin", "agent-connector.mjs");
export const dshChannelDir = () => join(config.dataDir, "deepseek-channel");
const pluginDir = () => join(config.dataDir, "deepseek-plugin");
const patchFile = () => join(config.dshHome, "cordis.patch.yml");

const START = "# >>> agent-connector-plugin (added by Agent Connector; npm run dsh-plugin:remove takes it out)";
const END = "# <<< agent-connector-plugin";
const ROW = "agent-connector-plugin";

// With LF line ends whatever the checkout has (git's autocrlf turns them to
// CRLF on Windows), so the version below names the code, not its line ends.
const script = () => readFileSync(DSH_PLUGIN_SOURCE, "utf8").replace(/\r\n/g, "\n");
const hash = (s: string, n: number) => createHash("sha256").update(s).digest("hex").slice(0, n);
export const pluginVersion = () => hash(script(), 12);
const pluginFile = (version = pluginVersion()) => join(pluginDir(), `agent-connector-${version}.mjs`);
/** JSON's double quotes, which YAML reads the same, backslashes included. */
const quoted = (s: string) => JSON.stringify(s);

/** The row that loads the module, pointed at the shared folder. */
export function block(file = pluginFile(), channel = dshChannelDir()) {
  return managedBlock(file, channel, pluginVersion());
}
function managedBlock(file: string, channel: string, version: string) {
  const id = `${ROW}-${version}-${hash(channel, 6)}`;
  return [START, "- insert:", `    - id: ${id}`, `      name: ${quoted(file)}`, "      config:", `        channel: ${quoted(channel)}`, END, ""].join("\n");
}

/** The file's text without Agent Connector's block, and whether it had one. */
function strip(text: string): { rest: string; found: boolean } {
  let rest = "";
  let inside = false;
  let found = false;
  for (const line of text.split(/(?<=\n)/)) {
    const bare = line.trimEnd();
    if ((bare === START && found) || (bare === END && !inside)) throw new Error("Ambiguous Agent Connector markers in cordis.patch.yml. Fix it by hand.");
    if (bare === START) inside = found = true;
    else if (inside && bare === END) inside = false;
    else if (!inside) rest += line;
  }
  if (inside) throw new Error("cordis.patch.yml has Agent Connector's start line but no end line; fix it by hand.");
  return { rest, found };
}

const content = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
const withNewline = (t: string) => (t && !t.endsWith("\n") ? t + "\n" : t);

/** The patch file's new text with the block in (`add`) or out; null deletes the file. */
export function editPatch(original: string | null, add: string | null): string | null {
  const { rest, found } = strip(original ?? "");
  if (rest.includes(ROW)) throw new Error("cordis.patch.yml loads an Agent Connector plugin outside its marked block; change it by hand.");
  const lines = content(rest);
  if (add === null) {
    if (!found) return original;
    if (!lines.length) return rest.trim() ? withNewline(rest) + "[]\n" : null;
    return rest;
  }
  if (!lines.length) return withNewline(rest) + add;
  if (lines.length === 1 && lines[0] === "[]") return rest.replace(/^[ \t]*\[\][ \t]*(\r?\n|$)/m, add); // an empty flow list can't be followed by rows
  // A block list Harness already reads: rows start with "- " at the left edge.
  if (lines[0] === "-" || lines[0].startsWith("- ")) {
    if (!/^- /m.test(rest)) throw new Error("cordis.patch.yml isn't a list Agent Connector can add to safely; add the row by hand.");
    return withNewline(rest) + add;
  }
  throw new Error("cordis.patch.yml isn't a list Agent Connector can add to safely; add the row by hand.");
}

/** Take the candidate list before publication. Never sweep up a later update's newly staged copy. */
function previousCopies(next: string | null) {
  const referenced = next?.toLowerCase();
  return readdirSync(pluginDir()).filter((name) => /^agent-connector-[a-f0-9]{12}\.mjs$/.test(name) && !referenced?.includes(name));
}

function prune(published: string | null, copies: string[]) {
  for (const name of copies) {
    if (readInstallFile(patchFile()) !== published) throw new Error("cordis.patch.yml changed during cleanup. Check it and try again.");
    rmSync(join(pluginDir(), name), { force: true });
  }
}

/** Where the row that loads the plugin goes, for Settings to show. */
export const dshPatchPath = () => patchFile();

/** Passive disk evidence only. Never import a plugin or follow a path from YAML.
 * Harness check-ins contain a host and time but no loaded module identity. */
export function dshPluginReport() {
  let expected: string | null = null;
  let configured: string | null = null;
  const report = <T extends string>(state: T) => ({ state, expected, configured, loaded: "unknown" as const });
  let source: string;
  try {
    source = script();
    expected = hash(source, 12);
  } catch {
    return report("source-unreadable");
  }
  let text: string;
  try {
    if (!statSync(config.dshHome).isDirectory()) return report("patch-unreadable");
  } catch (e) {
    return report((e as NodeJS.ErrnoException).code === "ENOENT" ? "no-harness" : "patch-unreadable");
  }
  try {
    const patch = lstatSync(patchFile());
    if (!patch.isFile() || patch.size > 1024 * 1024) return report("patch-unreadable");
    text = readFileSync(patchFile(), "utf8").replace(/\r\n/g, "\n");
  } catch (e) {
    return report((e as NodeJS.ErrnoException).code === "ENOENT" ? "off" : "patch-unreadable");
  }
  const lines = text.split("\n");
  const start = lines.indexOf(START);
  const end = lines.indexOf(END);
  if (start < 0 && end < 0 && !text.includes(ROW) && !/agent-connector-[a-f0-9]{12}\.mjs/.test(text)) return report("off");
  if (start < 0 || end <= start || lines.lastIndexOf(START) !== start || lines.lastIndexOf(END) !== end) return report("mismatch");
  const rest = [...lines.slice(0, start), ...lines.slice(end + 1)].join("\n");
  // Only the generated block is understood here. Reject ambiguous document
  // boundaries and non-list rows. Never certify unrelated YAML by substring.
  if (rest.includes(ROW) || /agent-connector-[a-f0-9]{12}\.mjs/.test(rest)) return report("mismatch");
  const other = rest.split("\n").filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  if (other.length && (!/^- /.test(other[0]) || other.some((line) => !/^(?:- | +\S)/.test(line)))) return report("mismatch");
  const row = lines.slice(start, end + 1).join("\n");
  configured = /^ {4}- id: agent-connector-plugin-([a-f0-9]{12})-[a-f0-9]{6}$/m.exec(row)?.[1] ?? null;
  if (!configured) return report("mismatch");
  // Compare the whole managed block, including channel, location and ID.
  const name = (v: string) => `agent-connector-${v}.mjs`;
  const file = join(pluginDir(), name(configured));
  const canonical = managedBlock(file, dshChannelDir(), configured).trimEnd();
  if (row !== canonical) return report("mismatch");
  try {
    if (!lstatSync(pluginDir()).isDirectory()) return report("file-unreadable");
    const copy = lstatSync(file);
    if (!copy.isFile() || copy.size > 1024 * 1024) return report("file-unreadable");
    const bytes = readFileSync(file);
    if (createHash("sha256").update(bytes).digest("hex").slice(0, 12) !== configured) return report("file-changed");
    if (configured !== expected) return report("different");
    if (!bytes.equals(Buffer.from(source))) return report("file-changed");
    return report(other.length ? "other-rows" : "installed");
  } catch (e) {
    return report((e as NodeJS.ErrnoException).code === "ENOENT" ? "file-missing" : "file-unreadable");
  }
}

/** Older Settings pages index a fixed table by state. Keep its keys stable,
 * and send finer diagnostics separately. A hash does not imply older/newer. */
export function dshPluginView() {
  const { state: diagnostic, ...info } = dshPluginReport();
  const state = diagnostic === "installed" || diagnostic === "no-harness" ? diagnostic : "off";
  return { state, diagnostic, ...info } as const;
}

export function dshPluginInstalled(): boolean {
  return dshPluginReport().state === "installed";
}

export function installDshPlugin(): string[] {
  if (!existsSync(config.dshHome)) throw new Error(`DeepSeek Harness's folder ${config.dshHome} isn't there; install and open the Harness first.`);
  const source = script();
  const version = hash(source, 12);
  const file = pluginFile(version);
  const before = readInstallFile(patchFile());
  const after = editPatch(before, managedBlock(file, dshChannelDir(), version));
  mkdirSync(pluginDir(), { recursive: true });
  mkdirSync(dshChannelDir(), { recursive: true });
  const copies = previousCopies(after);
  publishInstallFile(file, readInstallFile(file), source);
  publishInstallFile(patchFile(), before, after);
  prune(after, copies);
  return [`Plugin: ${file}`, `Shared folder: ${dshChannelDir()}`, `${before === after ? "Already listed in" : "Added to"} ${patchFile()}`];
}

export function removeDshPlugin(): string[] {
  const before = readInstallFile(patchFile());
  const after = editPatch(before, null);
  const copies = existsSync(pluginDir()) ? previousCopies(after) : [];
  publishInstallFile(patchFile(), before, after);
  prune(after, copies);
  return [
    before === after
      ? "cordis.patch.yml had no Agent Connector row."
      : after === null
        ? `Removed ${patchFile()} (it held only Agent Connector's row).`
        : `Took Agent Connector's row out of ${patchFile()}.`,
    "Unreferenced plugin copies removed.",
  ];
}

if (import.meta.main) {
  const action = process.argv[2] ?? "status";
  try {
    if (action === "install") for (const s of installDshPlugin()) console.log(s);
    else if (action === "remove") for (const s of removeDshPlugin()) console.log(s);
    else console.log("Connector plugin on disk", dshPluginReport());
    if (action === "install") console.log("Harness may reload the plugin. If a session is still unreachable after 10 seconds, restart DeepSeek Harness.");
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
