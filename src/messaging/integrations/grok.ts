import { join } from "node:path";
import { grokExecutable, grokRows, grokSessionId } from "../../agents/grok-presence.ts";
export { grokSessionId } from "../../agents/grok-presence.ts";
import { grokTurnOpen } from "../../agents/grok.ts";
import { openGrokSessions } from "../../live.ts";
import { config } from "../../config.ts";
import { processEvidence, processSince, STRICT_EVIDENCE_MS } from "../../live.ts";
import type { TurnEvidence } from "../../turn-records.ts";
import { canonicalPath } from "../projects.ts";
import { isUnavailable, type AgentIntegration, type SessionLog, type Unavailable } from "../integration.ts";
export const grokKeyFile = (dir: string) => join(dir, "grok-mcp-tls-key");
const pending = (reason: string, retryAfterMs = 1000): Unavailable => ({ ok: false, unavailable: true, reason, retryAfterMs });
const mismatch = { ok: false as const, reason: "Grok session does not match the runtime evidence." };

/** A log that goes on this long after its session's process was last seen running is written by another one. */
const ELSEWHERE_MS = 60_000;

/**
 * What Grok's own registry shows for a session now, for turn records (src/turn-records.ts). It names each open
 * session's process, and Windows says whether that process still runs. "gone" is said of that process alone.
 *
 * A session that isn't listed isn't proof of anything: a Grok run without its screen, or hosted by another program,
 * needn't be listed. So the process a session was last listed with is remembered: when the row goes (Grok quits, or
 * the next one tidies up after a crash), that process is asked about. One never seen listed by this engine run
 * stays unknown, and so does one whose log went on well after that process was last seen running.
 */
export function grokTurnEvidence(home: string, log: SessionLog, evidence = processEvidence, now: () => number = Date.now) {
  const listed = new Map<string, { pid: number; opened: number; seen?: number }>();
  return async (id: string): Promise<TurnEvidence> => {
    if (!grokSessionId.test(id)) return "unknown";
    let row: { pid: number; opened: number } | undefined;
    try {
      row = grokRows(home).get(id);
    } catch {
      // The registry can't be read whole now. The process it named before can still be asked about.
    }
    let last = listed.get(id);
    if (row && (row.pid !== last?.pid || row.opened !== last.opened)) listed.set(id, (last = { pid: row.pid, opened: row.opened }));
    if (!last) return "unknown";
    const found = await processSince(evidence, last.pid, last.opened);
    const { file, at } = log(id) ?? { file: null, at: null };
    if (found === "gone") return last.seen !== undefined && at !== null && at > last.seen + ELSEWHERE_MS ? "unknown" : "gone";
    if (found === "unknown") return "unknown";
    last.seen = now();
    if (!row || !file) return "unknown";
    return grokTurnOpen(file) ? "busy" : "idle";
  };
}

export function grokIntegration(
  recordedWorkspace: (id: string) => string | undefined,
  home = config.grokHome,
  evidence = processEvidence,
  executable = grokExecutable,
  /** When Agent Connector's server was first written into this home's Grok config, if known (src/grok-install.ts). */
  installedAt: () => number | undefined = () => undefined,
  log: SessionLog = () => undefined,
): AgentIntegration {
  // Read at most once a second: the footer is asked for every open session on every listing.
  let lifecycle = { at: 0, since: undefined as number | undefined, opened: new Map<string, number>() };
  /** Whether this open session predates the installation, so it never loaded the server (grok-cli-integration §5.4). */
  function predatesInstallation(id: string) {
    if (Date.now() - lifecycle.at > 1000) {
      const since = installedAt();
      const opened = new Map<string, number>();
      if (since !== undefined) {
        try {
          for (const [session, row] of grokRows(home)) opened.set(session, row.opened);
        } catch {} // no registry now: nothing is said
      }
      lifecycle = { at: Date.now(), since, opened };
    }
    const opened = lifecycle.opened.get(id);
    return lifecycle.since !== undefined && opened !== undefined && opened < lifecycle.since;
  }
  async function qualify(id: unknown) {
    if (typeof id !== "string" || !grokSessionId.test(id)) return mismatch;
    try {
      const row = grokRows(home).get(id);
      if (!row) return pending("Grok session is absent from the registry. Retry after discovery.");
      const proc = (await evidence.get([row.pid], STRICT_EVIDENCE_MS)).get(row.pid);
      if (!proc || proc.kind === "unavailable") return pending("Grok process evidence is temporarily unavailable.", proc?.retryAfterMs);
      if (proc.kind === "none") return mismatch;
      if (!proc.path) return pending("The process image is unavailable.");
      const ticks = BigInt(proc.start);
      const expected = canonicalPath(executable());
      const actual = canonicalPath(proc.path);
      if (!actual) return pending("Grok process image cannot be resolved.");
      if (!expected) return pending("Configured Grok executable is unavailable.");
      if (ticks <= 116444736000000000n || ticks / 10000n - 11644473600000n > BigInt(row.opened) || actual !== expected) return mismatch;
      const current = grokRows(home).get(id);
      if (!current) return pending("Grok session discovery is pending.");
      if (current.pid !== row.pid || current.opened !== row.opened || current.workspace !== row.workspace) return mismatch;
      const workspace = canonicalPath(row.workspace);
      const recorded = canonicalPath(recordedWorkspace(id));
      if (!workspace || !recorded) return pending("Grok workspace discovery is pending.");
      if (workspace !== recorded) return mismatch;
      return {
        ok: true as const,
        session: { agent: "grok", sessionId: id, title: null, workspace },
        anchor: { pid: row.pid, start: proc.start, opened: row.opened, workspace },
      };
    } catch {
      return pending("Grok runtime evidence is temporarily unavailable.");
    }
  }
  return {
    id: "grok",
    name: "Grok",
    billing: { note: "Regular CLI sessions are send-only. A hosted owner session requires a separately qualified and selected Grok Build installation." },
    tools: [
      "whoami",
      "list_sessions",
      "send_message",
      "publish_plan",
      "list_tasks",
      "claim_task",
      "report_progress",
      "release_task",
      "assign_task",
      "review_task",
      "propose_plan",
      "get_guidelines",
    ],
    workbench: {
      state(id, file) {
        if (!openGrokSessions().has(id)) return "closed";
        return file && grokTurnOpen(file) ? "running" : "idle";
      },
      footer: (s) =>
        s.state === "closed"
          ? { kind: "ended", title: "Session ended · Grok CLI", resumeCli: "grok" }
          : predatesInstallation(s.sessionId)
            ? {
                kind: "readonly",
                title: "Open a new session to use Agent Connector · Grok CLI",
                help: [
                  "This session was opened before Agent Connector was installed in Grok. Grok loads its tool servers only when a session starts, so this one stays view-only. Open a new Grok session in this folder: ",
                  { code: "grok" },
                ],
              }
            : undefined,
    },
    turnEvidence: grokTurnEvidence(home, log, evidence),
    sessions: { eligibility: qualify },
    identity: {
      grantContextKey: (c) => "grok:" + c.meta?.grokSessionId,
      async resolve(c) {
        const r = await qualify(c.meta?.grokSessionId);
        if (!r.ok) return r;
        return {
          ok: true,
          anchor: r.anchor,
          principal: {
            kind: "agent-session",
            agent: "grok",
            sessionId: r.session.sessionId,
            workspace: r.session.workspace,
            trust: "routing",
            evidence: [{ kind: "client-asserted", source: "Grok MCP session header checked against runtime and workspace" }],
          },
        };
      },
      async stillMatches(p, old, c) {
        if (!old || p.sessionId !== c.meta?.grokSessionId) return false;
        const r = await qualify(p.sessionId);
        if (!r.ok) return isUnavailable(r) ? r : false;
        return old.pid === r.anchor.pid && old.start === r.anchor.start && old.opened === r.anchor.opened && old.workspace === r.anchor.workspace;
      },
    },
  };
}
