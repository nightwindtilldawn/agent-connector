import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canonicalPath } from "../messaging/projects.ts";
import { WORKBENCH_CLAUDE_OBSERVE_PROFILE, WORKBENCH_CLAUDE_READ_PROFILE } from "./claude-task-launcher.ts";

export const CLAUDE_READ_MARKER = "claude-memory-reads.json";
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);

function readMarker(file: string) {
  try {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return "absent";
    if (!st.isFile() || st.size === 0 || st.size > 4096) return "invalid";
    const pin = JSON.parse(readFileSync(file, "utf8"));
    if (
      !pin ||
      Object.keys(pin).sort().join(",") !== "collection,collectionName,enrollment,profile,projectRoot,version" ||
      pin.version !== 1 ||
      (pin.profile !== WORKBENCH_CLAUDE_READ_PROFILE && pin.profile !== WORKBENCH_CLAUDE_OBSERVE_PROFILE) ||
      pin.collectionName !== "Task evidence" ||
      !uuid(pin.collection) ||
      !uuid(pin.enrollment) ||
      typeof pin.projectRoot !== "string" ||
      !/^[a-z]:[\\/]/i.test(pin.projectRoot) ||
      canonicalPath(pin.projectRoot) !== pin.projectRoot
    )
      return "invalid";
    return {
      root: pin.projectRoot as string,
      enrollment: pin.enrollment,
      collection: pin.collection,
      observations: pin.profile === WORKBENCH_CLAUDE_OBSERVE_PROFILE,
    };
  } catch {
    return "invalid";
  }
}

export interface ClaudeReadDeployment {
  pin?: { root: string; enrollment: string; collection: string };
  /** Only a marker naming the observe profile enables unverified observations; each task still needs the owner's opt-in. */
  observations?: boolean;
  current(): boolean;
}

/** Desktop launches the same engine as the CLI. An installed marker always takes precedence over the qualification flag. */
export function workbenchReadDeployment(dataDir: string, args: string[]): ClaudeReadDeployment | null {
  const explicit = args.length === 1 && args[0] === "--claude-memory-reads";
  if (process.platform !== "win32" || (args.length && !explicit)) return null;
  const file = join(dataDir, CLAUDE_READ_MARKER);
  const initial = readMarker(file);
  if (initial === "invalid" || (initial === "absent" && !explicit)) return null;
  let withdrawn = false;
  const pin = initial === "absent" ? undefined : Object.freeze({ root: initial.root, enrollment: initial.enrollment, collection: initial.collection });
  return {
    pin,
    observations: initial !== "absent" && initial.observations,
    current() {
      if (!withdrawn && !isDeepStrictEqual(initial, readMarker(file))) withdrawn = true;
      return !withdrawn;
    },
  };
}
