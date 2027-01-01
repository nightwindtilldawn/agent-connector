// Only for a native read that asked the host. Never interpret shell text or
// install an "always allow" rule in the provider's profile.
import { lstatSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/** A file or a folder that may be where a secret is kept. */
const SECRET = /(?:^|[\\._-])(?:credentials?|secrets?|id_rsa|id_ed25519|tokens?|pem|key|pfx|p12)(?:[\\._-]|$)/i;
/** The tokens of a style sheet are colours and sizes. */
const STYLE = /\.(?:css|less|sass|scss)$/i;
const PROGRAM = /\.(?:[cm]?[jt]sx?|cc?|cpp|cs|go|hpp|h|java|kt|php|py|rb|rs|svelte|swift|vue)$/i;
/**
 * In a program's own name, what the program does with secrets, or that it tests one. Add a word only if it can't say
 * whose, which or where a secret is: "secrets_local.py", "token_api.py" and "api-key.ts" may hold one.
 */
const WORKS_ON =
  /(?<=^|[._-])(?:(?:credentials?|secrets?|tokens?|key)[_-](?:algorithm|cache|chain|descriptor|file|identifier|management|manager|provider|ring|usage)s?|(?:tokens?|key)\.(?:spec|test))(?=[._-])/gi;

function ordinaryName(path: string) {
  const parts = path.split(sep);
  if (parts.some((p) => !p || p.startsWith(".") || /[. ]$|[/:*?"<>|\p{Cc}\p{Cf}]/u.test(p) || /^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)/i.test(p)))
    return false;
  if (STYLE.test(path)) return true;
  const name = parts.pop()!;
  return !SECRET.test([...parts, PROGRAM.test(name) ? name.replace(WORKS_ON, "") : name].join(sep));
}

export function readIdentity(workspace: string, file: unknown): string | undefined {
  if (typeof file !== "string" || !/^[A-Za-z]:\\/.test(workspace)) return;
  const root = workspace.endsWith(sep) ? workspace : workspace + sep;
  if (!file.startsWith(root) || file.length > 1024) return;
  if (!ordinaryName(file.slice(root.length))) return;
  const parts = file.slice(root.length).split(sep);
  try {
    if (realpathSync.native(workspace) !== workspace) return;
    let path = workspace;
    for (const part of parts) {
      path = join(path, part);
      if (lstatSync(path).isSymbolicLink()) return;
    }
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || !stat.ino || realpathSync.native(file) !== file) return;
    return JSON.stringify([file, String(stat.dev), String(stat.ino)]);
  } catch {
    return;
  }
}

const record = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
// Bind both halves of the request. The pinned client omits promptId on
// permission cards but supplies it on the preceding tool_call notice.
export function readPath(call: Record<string, unknown>, remote?: string) {
  const meta = record(call._meta),
    tool = record(meta?.["x.ai/tool"]),
    raw = record(call.rawInput);
  if (
    tool?.version !== 1 ||
    tool.namespace !== "grok_build" ||
    tool.name !== "read_file" ||
    tool.kind !== "read" ||
    tool.read_only !== true ||
    !raw ||
    typeof raw.target_file !== "string" ||
    typeof call.toolCallId !== "string" ||
    !call.toolCallId ||
    call.content !== undefined
  )
    return;
  const file = raw.target_file;
  if (!remote)
    return call.title === "read_file" && Object.keys(raw).length === 1 && tool.input === undefined && (call.kind === undefined || call.kind === "read")
      ? file
      : undefined;
  const input = record(tool.input);
  if (
    call.kind !== "read" ||
    meta?.["x.ai/requestingSessionId"] !== remote ||
    raw.variant !== "ReadFile" ||
    Object.keys(raw).length !== 2 ||
    !input ||
    Object.keys(input).length !== 1 ||
    input.path !== file ||
    call.title !== "Read `" + file + "`"
  )
    return;
  const locations = call.locations;
  if (locations !== undefined && (!Array.isArray(locations) || locations.length !== 1 || record(locations[0])?.path !== file)) return;
  return file;
}

/** One file read as Unified 2.0.15 describes it, with the client's own repeats made comparable. */
export function nativeRead(call: Record<string, unknown>) {
  const tool = record(record(call._meta)?.["x.ai/tool"]);
  const { target_file, offset, limit, variant = "ReadFile", ...rest } = record(call.rawInput) ?? {};
  if (
    tool?.version !== 1 ||
    tool.namespace !== "grok_build" ||
    tool.name !== "read_file" ||
    tool.kind !== "read" ||
    tool.read_only !== true ||
    Object.keys(rest).length ||
    variant !== "ReadFile" ||
    typeof target_file !== "string" ||
    !target_file ||
    target_file.length > 1024 ||
    [offset, limit].some((n) => n !== undefined && !Number.isSafeInteger(n)) ||
    (call.title !== "read_file" && call.title !== "Read `" + target_file + "`")
  )
    return;
  return { file: target_file, shape: JSON.stringify([target_file, offset, limit]) };
}

// The client repeats a short file several times in one message.
export const LARGEST_READ = 1024 * 1024;

/**
 * Whether a read stays on an ordinary file inside the workspace. A path that does not exist yet is
 * allowed, so the client can report that itself. Links, hidden files and secret-looking names are not.
 */
export function workspaceRead(workspace: string, file: string): boolean {
  // The client may expand a home folder or resolve a drive on its own.
  if (file !== file.trim() || file.startsWith("~") || (!/^[A-Za-z]:[\\/]/.test(file) && (/^[\\/]/.test(file) || file.includes(":")))) return false;
  const root = workspace.endsWith(sep) ? workspace : workspace + sep;
  const path = resolve(workspace, file);
  if (path.slice(0, root.length).toLowerCase() !== root.toLowerCase()) return false;
  const inside = path.slice(root.length);
  if (!ordinaryName(inside)) return false;
  let at = workspace;
  try {
    if (realpathSync.native(workspace) !== workspace) return false;
    for (const part of inside.split(sep)) {
      at = join(at, part);
      if (lstatSync(at).isSymbolicLink()) return false;
    }
    const real = realpathSync.native(at);
    return real.toLowerCase() === at.toLowerCase() && !!readIdentity(workspace, real) && lstatSync(real).size <= LARGEST_READ;
  } catch (error) {
    return at !== workspace && (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
