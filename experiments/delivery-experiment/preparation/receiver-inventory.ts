// Everything an R1 receiver can see on each harness, taken from the pinned runner's own registries and builders, not
// from any decision's evidence. A snapshot decision establishes absence only if its evidence covers all of it
// (probes.ts snapshotNotApplicable); otherwise all four snapshot probes stay required on that harness.
//
// Both arms are covered: a receiver in B gets the case tools, and in D also the delivery surface. Each surface names
// the source files that build it, so evidence can bind to a builder by its digest when the surface is built at run time.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { CASE_OPERATIONS } from "../../../src/knowledge/case-packet.ts";
import { nativePilotTools } from "../../../src/knowledge/claude-read-launch.ts";
import { MEMORY_PUSHED_REFERENCE_OPERATIONS } from "../../../src/knowledge/memory-operations.ts";
import type { SurfaceKind } from "../probes.ts";
import type { Harness } from "../protocol.ts";

export interface InventorySurface {
  kind: SurfaceKind;
  name: string;
  /** Repository paths of the code that builds the surface. */
  builders: readonly string[];
}

export interface ReceiverInventory {
  /** The tools the receiver is offered, by the name it sees. */
  tools: readonly string[];
  surfaces: readonly InventorySurface[];
}

const B = {
  claudeLauncher: "src/knowledge/claude-task-launcher.ts",
  claudePilot: "src/knowledge/claude-read-pilot.ts",
  claudeTools: "src/knowledge/claude-read-launch.ts",
  relay: "src/relay/relay.ts",
  codexLauncher: "src/knowledge/codex-task-launcher.ts",
  casePacket: "src/knowledge/case-packet.ts",
  memoryOperations: "src/knowledge/memory-operations.ts",
  toolText: "src/tool-text.ts",
  // The payload builders: the packet's entries and the follow-up read payloads (task-reads), which entries are selected
  // and their spans (context-selectors), and the read's evidence projection (pinned-source).
  taskReads: "src/knowledge/task-reads.ts",
  contextSelectors: "src/knowledge/context-selectors.ts",
  pinnedSource: "src/knowledge/pinned-source.ts",
  protocol: "experiments/delivery-experiment/protocol.ts",
  receiverPrompt: "experiments/delivery-experiment/execution/receiver-prompt.ts",
} as const;

/**
 * The R1 receiver prompt's own builder: the module live orchestration will use to compose each receiver's task prompt
 * (the case task, the arm's handoff and the shared citation instruction). Live orchestration isn't built, so this file
 * doesn't exist yet. A builder that doesn't exist has no digest, so no evidence can establish snapshot absence until
 * the prompt builder exists, is reviewed, and its digest is verified.
 */
export const RECEIVER_PROMPT_BUILDER = B.receiverPrompt;

/**
 * Every source of the receiver's task prompt: the pilot runner composes task.prompt (prefixing the pull instruction
 * for a pulled packet), from the R1 receiver prompt with the shared citation instruction; each launcher sends it.
 */
const TASK_PROMPT_BUILDERS = [B.claudePilot, B.receiverPrompt, B.protocol] as const;

const isCaseTool = (name: string) => /(^|__)case_(list|read)$/.test(name);
/** Every file that builds the packet's content, wherever it is delivered. */
const PACKET_BUILDERS = [B.taskReads, B.contextSelectors, B.toolText] as const;
const responseBuilders = (name: string, carrier: readonly string[]) =>
  isCaseTool(name) ? [B.casePacket, ...carrier] : [B.memoryOperations, ...PACKET_BUILDERS, B.pinnedSource, ...carrier];

/** Claude's receiver tools: the pilot runner's B list (case tools) and D list (case tools, memory_context, memory_read_reference). */
const claudeTools = Object.freeze([...new Set([...nativePilotTools.none, ...nativePilotTools.reference])]);
/** Codex's receiver tools: the dynamic tools its pilot declares, the case tools and the pushed-reference read. */
const codexTools = Object.freeze([...CASE_OPERATIONS, ...MEMORY_PUSHED_REFERENCE_OPERATIONS].map((o) => o.name));

export const RECEIVER_INVENTORY: Readonly<Record<Harness, ReceiverInventory>> = Object.freeze({
  claude: Object.freeze({
    tools: claudeTools,
    surfaces: Object.freeze([
      { kind: "prompt", name: "bootstrap", builders: [B.claudeLauncher] },
      // The task prompt, sent by the launcher once the session is ready.
      { kind: "prompt", name: "task-prompt", builders: [B.claudeLauncher, ...TASK_PROMPT_BUILDERS] },
      // The tool definitions the relay lists, as the receiver sees them.
      { kind: "tool-response", name: "tools/list", builders: [B.claudeTools, B.casePacket, B.memoryOperations, B.relay] },
      ...claudeTools.map((t) => ({ kind: "tool-response" as const, name: t, builders: responseBuilders(t, [B.claudePilot, B.relay]) })),
    ] satisfies InventorySurface[]),
  }),
  codex: Object.freeze({
    tools: codexTools,
    surfaces: Object.freeze([
      // The task prompt, sent by the launcher as the turn's own text item.
      { kind: "prompt", name: "task-prompt", builders: [B.codexLauncher, ...TASK_PROMPT_BUILDERS] },
      { kind: "frame", name: "thread/start", builders: [B.codexLauncher] },
      { kind: "frame", name: "task.ready", builders: [B.codexLauncher] },
      // The packet-bearing frame: the pushed context, then the task prompt, in one turn.
      { kind: "frame", name: "turn/start", builders: [B.codexLauncher, ...PACKET_BUILDERS, ...TASK_PROMPT_BUILDERS] },
      ...codexTools.map((t) => ({ kind: "tool-response" as const, name: t, builders: responseBuilders(t, [B.codexLauncher]) })),
    ] satisfies InventorySurface[]),
  }),
});

/**
 * Every builder file the inventory names that exists in this checkout, with its current digest. A builder that doesn't
 * exist is left out, so no surface it builds can be covered.
 */
export function builderDigests(): Record<string, string> {
  const root = new URL("../../../", import.meta.url);
  const out: Record<string, string> = {};
  for (const inv of Object.values(RECEIVER_INVENTORY))
    for (const s of inv.surfaces)
      for (const path of s.builders) {
        if (path in out || !existsSync(new URL(path, root))) continue;
        out[path] = createHash("sha256").update(readFileSync(new URL(path, root))).digest("hex");
      }
  return out;
}
