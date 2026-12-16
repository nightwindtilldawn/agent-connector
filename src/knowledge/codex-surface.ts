import { readFileSync } from "node:fs";
import { parseQualifiedBuilds, type QualifiedBuild } from "./qualified-builds.ts";

export const CODEX_BUILD_VERSION = /^\d+\.\d+\.\d+(?:-[0-9a-z.]+)?$/;

// A surface names the reviewed wire contract, independently of which builds reproduce it.
// Existing profiles must keep their exact identity. Future interfaces need a distinct label and qualification.
const labels = {
  legacy: "0.174.0-alpha.17",
  message_user: "message-user-v1",
} as const;
export type CodexToolSurface = keyof typeof labels;
export type CodexBuild = QualifiedBuild & { readonly toolSurface?: CodexToolSurface };

export function codexSurfaceLabel(surface: CodexToolSurface) {
  if (typeof surface !== "string" || !Object.hasOwn(labels, surface)) throw Error("Codex tool surface unavailable.");
  return labels[surface];
}

// Only the generated registry understands this field. Missing means the original flat interface.
// The shared parser still checks every other field and rejects duplicate versions or digests across surfaces.
export function parseCodexLoopbackBuilds(raw: unknown): readonly CodexBuild[] {
  const invalid: readonly CodexBuild[] = Object.freeze([]);
  if (!Array.isArray(raw)) return invalid;
  const entries = [];
  const surfaces: (CodexToolSurface | undefined)[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return invalid;
    const { toolSurface, ...rest } = entry;
    if (Object.hasOwn(entry, "toolSurface") && (typeof toolSurface !== "string" || !Object.hasOwn(labels, toolSurface))) return invalid;
    entries.push(rest);
    surfaces.push(toolSurface);
  }
  const builds = parseQualifiedBuilds(entries, CODEX_BUILD_VERSION);
  return Object.freeze(builds.map((build, i) => Object.freeze({ ...build, ...(surfaces[i] && { toolSurface: surfaces[i] }) })));
}

export function loadCodexLoopbackBuilds(registry: URL) {
  try {
    return parseCodexLoopbackBuilds(JSON.parse(readFileSync(registry, "utf8")));
  } catch {
    return parseCodexLoopbackBuilds(null);
  }
}
