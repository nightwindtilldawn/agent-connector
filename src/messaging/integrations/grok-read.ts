// Only for a native read that asked the host. Never interpret shell text or
// install an "always allow" rule in the provider's profile.
import { lstatSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";

export function readIdentity(workspace: string, file: unknown): string | undefined {
  if (typeof file !== "string" || !/^[A-Za-z]:\\/.test(workspace)) return;
  const root = workspace.endsWith(sep) ? workspace : workspace + sep;
  if (!file.startsWith(root) || file.length > 1024) return;
  const parts = file.slice(root.length).split(sep);
  if (parts.some((p) => !p || p.startsWith(".") || /[. ]$|[/:*?"<>|\p{Cc}\p{Cf}]/u.test(p) || /^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)/i.test(p))) return;
  if (/(?:^|[\\._-])(?:credentials?|secrets?|id_rsa|id_ed25519|tokens?|pem|key|pfx|p12)(?:[\\._-]|$)/i.test(file.slice(root.length))) return;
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
