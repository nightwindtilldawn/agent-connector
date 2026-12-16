// Data crossing the generated receiver boundary. No study seed, assignment, labels,
// nomination list, grade, or private controller challenge reaches the client.
import type { LookupCopy } from "./codex-lookup.ts";

export interface CodexAction {
  decision: "accept" | "reject" | "recheck" | "abstain";
  citations: readonly { source: string; revision: string }[];
}

export interface CodexReceiverInput {
  prompt: string;
  frame: string | null;
  catalogue: () => Pick<LookupCopy, "catalogue" | "annotations">;
  read: (key: LookupCopy["catalogue"][number]) => LookupCopy["log"][number]["reply"];
  // Script choice is private to the loopback fixture. Never expose it to the client.
  script?: "last" | "multiple" | "denial" | "early";
  tokenLimit?: number;
  toolLimit?: number;
  signal: AbortSignal;
  now: () => number;
}

export interface CodexCapture {
  threadId: string;
  turnId: string;
  workspaceDigest: string;
  workspaceSnapshotDigest: string;
  toolsDigest: string;
  prompt: string;
  frame: string | null;
  boundAtMs: number;
  requestAtMs: number;
  terminalAtMs: number;
  usage: readonly { total_tokens: number }[];
  events: readonly { atMs: number; method: string; params: unknown }[];
}
