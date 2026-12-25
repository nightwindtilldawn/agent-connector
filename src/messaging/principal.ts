// Who acts: the user, an agent session, Agent Connector itself, or a caller
// that couldn't be identified (docs/stage-7-design.md §7.1).
//
// An agent session's identity is built from evidence, and its trust follows
// from the evidence: an identifier the client supplies is only asserted; one
// the engine confirmed itself from the client's runtime (its process tree, its
// own session files) is corroborated; verified is reserved for a stronger
// mechanism (Stage 8). Policy reads `trust`, never the evidence directly, so a
// stronger kind of evidence can be added without changing what reads it.

import type { ProjectRef } from "./projects.ts";

export type TrustLevel = "routing" | "corroborated" | "verified";

export interface IdentityEvidence {
  kind: "client-asserted" | "runtime-corroborated" | "cryptographic";
  /** Where it came from, e.g. "env:CLAUDE_CODE_SESSION_ID", "process-ancestry+claude-session-file". */
  source: string;
}

export interface AgentSessionPrincipal {
  kind: "agent-session";
  agent: string;
  sessionId: string;
  /** The session's own folder, when known; canonical once the engine placed it (§7.3). */
  workspace: string | null;
  /** The project the workspace is in, as placed when the relay bound (re-derived at dispatch); null: none. */
  project?: ProjectRef | null;
  evidence: IdentityEvidence[];
  trust: TrustLevel;
}

export type Principal = { kind: "user" } | AgentSessionPrincipal | { kind: "system"; component: string } | { kind: "unidentified"; reason: string };

const RANK: Record<TrustLevel, number> = { routing: 0, corroborated: 1, verified: 2 };

/** The trust evidence supports: the strongest kind present. */
export function trustOf(evidence: IdentityEvidence[]): TrustLevel {
  if (evidence.some((e) => e.kind === "cryptographic")) return "verified";
  if (evidence.some((e) => e.kind === "runtime-corroborated")) return "corroborated";
  return "routing";
}

/** Whether `have` meets `need`. */
export const meetsTrust = (have: TrustLevel, need: TrustLevel) => RANK[have] >= RANK[need];

/** A session's key as the rest of the app writes it: "<agent>:<session id>". */
export const sessionKey = (p: { agent: string; sessionId: string }) => `${p.agent}:${p.sessionId}`;

/** A session key as a caller gives it, in its two parts: the agent's id, then the session's. */
export const SESSION_KEY = /^([\w-]{1,40}):([\w-]{1,128})$/;
