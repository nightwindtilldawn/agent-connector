import type { ClaudeTaskReads, ReadObservation } from "./task-reads.ts";

/**
 * The project memory operations a task-scoped agent can call, independent of how its harness delivers them.
 * Each harness adapter establishes who is calling and whether the caller is still current. The adapter then
 * calls `run`, and the store applies grants, accounting, limits and audit. A rejected input shape is denied
 * by the store, with a content-free audit entry.
 */
export interface MemoryOperation {
  name: "memory_search" | "memory_get_source" | "memory_propose" | "memory_context" | "memory_read_reference";
  operation: "search" | "read" | "propose" | "context" | "reference";
  description: string;
  inputSchema: Record<string, unknown>;
  /** Exact argument shape. Anything else is denied before the store sees it. */
  accepts(args: Record<string, unknown>): boolean;
  run(store: ClaudeTaskReads, caller: ReadObservation, args: Record<string, unknown>, requestId: string, current: () => boolean): unknown;
}

const exactly = (args: Record<string, unknown>, keys: string[]) => Object.keys(args).length === keys.length && keys.every((k) => k in args);

export const memorySearch: MemoryOperation = Object.freeze<MemoryOperation>({
  name: "memory_search",
  operation: "search",
  description: "Search the evidence collection authorized for this task. Returns up to ten exact revision and digest handles.",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string", minLength: 1, maxLength: 200 } },
    required: ["query"],
    additionalProperties: false,
  },
  accepts: (args) => exactly(args, ["query"]) && typeof args.query === "string",
  run: (store, caller, args, requestId, current) => store.search(caller, args.query as string, requestId, current),
});

export const memoryGetSource: MemoryOperation = Object.freeze<MemoryOperation>({
  name: "memory_get_source",
  operation: "read",
  description:
    "Retrieve the authorized, current evidence revision identified by a search handle, with any unverified observations " +
    "agent tasks filed on it. Observation start and end count Unicode code points in the quote (end exclusive).",
  inputSchema: {
    type: "object",
    properties: { revision: { type: "string" }, digest: { type: "string" } },
    required: ["revision", "digest"],
    additionalProperties: false,
  },
  accepts: (args) => exactly(args, ["revision", "digest"]) && typeof args.revision === "string" && typeof args.digest === "string",
  run: (store, caller, args, requestId, current) => store.read(caller, args.revision as string, args.digest as string, requestId, current),
});

export const memoryPropose: MemoryOperation = Object.freeze<MemoryOperation>({
  name: "memory_propose",
  operation: "propose",
  description:
    "Record an unverified observation citing an exact span of an evidence revision you retrieved for this task. " +
    "start and end count Unicode code points (end exclusive, at most 256 apart). Reuse the same call to retry.",
  inputSchema: {
    type: "object",
    properties: {
      revision: { type: "string" },
      digest: { type: "string" },
      start: { type: "integer", minimum: 0 },
      end: { type: "integer", minimum: 1 },
    },
    required: ["revision", "digest", "start", "end"],
    additionalProperties: false,
  },
  // The store validates types and bounds; only the key set is fixed here.
  accepts: (args) => exactly(args, ["revision", "digest", "start", "end"]),
  run: (store, caller, args, requestId, current) => store.propose(caller, args, requestId, current),
});

/** Post-admission delivery (docs/post-admission-delivery.md): no arguments, so the agent can't steer the selection. */
export const memoryContext: MemoryOperation = Object.freeze<MemoryOperation>({
  name: "memory_context",
  operation: "context",
  description:
    "Call this first. Returns the context Agent Connector selected for this task: evidence entries with the exact revision " +
    "and digest handles memory_get_source accepts. One packet per task.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  accepts: (args) => exactly(args, []),
  run: (store, caller, _args, requestId, current) => store.context(caller, requestId, current),
});

/**
 * Reads by citation reference (docs/retrieval-and-citations.md): only an entry of the caller's own released and handed
 * packet, and only while its revision is still visible under the live grant. The store refuses any other shape too.
 */
export const memoryReadReference: MemoryOperation = Object.freeze<MemoryOperation>({
  name: "memory_read_reference",
  operation: "reference",
  description:
    "Retrieve the full current evidence revision behind a reference from your context packet, such as ctx-<unit>.2. " +
    "Cite the same reference in your answer.",
  inputSchema: {
    type: "object",
    properties: { ref: { type: "string", pattern: "^ctx-[a-z2-7]{26}\\.[1-9][0-9]?$" } },
    required: ["ref"],
    additionalProperties: false,
  },
  accepts: (args) => exactly(args, ["ref"]) && typeof args.ref === "string",
  run: (store, caller, args, requestId, current) => store.readReference(caller, args.ref as string, requestId, current),
});

export const MEMORY_READ_OPERATIONS: readonly MemoryOperation[] = Object.freeze([memorySearch, memoryGetSource]);
export const MEMORY_OBSERVE_OPERATIONS: readonly MemoryOperation[] = Object.freeze([memorySearch, memoryGetSource, memoryPropose]);
/** Generated data only, in a private engine: the context packet first, then the read tools. */
export const MEMORY_DELIVER_OPERATIONS: readonly MemoryOperation[] = Object.freeze([memoryContext, memorySearch, memoryGetSource]);
/** The same packet on the reference surface, whose follow-up reads go through each entry's reference. */
export const memoryContextReferenced: MemoryOperation = Object.freeze<MemoryOperation>({
  ...memoryContext,
  description:
    "Call this first. Returns the context Agent Connector selected for this task: evidence entries, each with a ref " +
    "such as ctx-<unit>.1. Read an entry's full source with memory_read_reference, and cite entries by ref. One packet per task.",
});
/** Generated data only: R1's D surface for Claude. The packet, then reads through its references; no search, no raw reads. */
export const MEMORY_DELIVER_REFERENCE_OPERATIONS: readonly MemoryOperation[] = Object.freeze([memoryContextReferenced, memoryReadReference]);
/** Generated data only: R1's D surface for a harness the engine pushes the packet to. Reads through its references only. */
export const MEMORY_PUSHED_REFERENCE_OPERATIONS: readonly MemoryOperation[] = Object.freeze([memoryReadReference]);
