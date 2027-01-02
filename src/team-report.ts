// The consolidated report (docs/team-report.md): what a project's runs did over a stretch of time, across its
// workstreams, in one answer the owner reads in the morning. It is put together from what the ledger already holds and
// each part's own read of it: the runs and who led them, each task as the Team page shows it, what was done under each
// run's autonomy policy, the stalls, and the headless runs in the project.
//
// It is a read. It decides nothing, writes nothing, and grades nobody: every line is a fact from a record, and what an
// agent said is marked as said. What waits for the owner comes first, since that is what the owner can act on.
import type {
  AgentTokens,
  HeadlessRuns,
  HeadlessState,
  HeldWith,
  OvernightLine,
  OvernightReadiness,
  ReviewFindings,
  TeamReport,
  TeamReportRun,
  TeamReportTask,
  TeamRun,
  TeamRunRecord,
  TeamTaskView,
  TurnEnding,
} from "./api-types.ts";
import { TEAM_REPORT_SCHEMA } from "./api-types.ts";
import type { Db } from "./db.ts";
import type { AutonomyAct, AutonomyView } from "./team-autonomy.ts";

export const REPORT_HOURS = { min: 1, max: 168, default: 12 } as const;
/** Runs listed in one report, newest first. More are counted. */
export const REPORT_RUNS = 20;

export interface ReportDeps {
  runs(project: string): TeamRun[];
  record(run: string): TeamRunRecord;
  tasks(run: string): TeamTaskView[];
  /** The project a task is in now, or null. A run's task that was moved out of the run's project is only said to be moved. */
  project(task: string): string | null;
  /** What a run was allowed without asking. Absent: this engine has no autonomy. */
  autonomy?(run: string): AutonomyView;
  /** Everything done under a run's policies between two times, oldest first: asked for the stretch, never cut from a listing. */
  acts?(run: string, from: number, to: number): AutonomyAct[];
  /** The project's headless runs written to since a time: all of them, not a page of a listing. */
  headless?(project: string, since: number): HeadlessRuns;
  /** The tasks a task waits for, by id, as its record has them. Absent: no dependencies between runs are listed. */
  dependencies?(task: string): string[];
  /**
   * Who did a finished task of a run: the session whose proposal of it was confirmed in that run, and whose
   * confirmation still stands. Null where there is none: a task the owner marked done by hand, one reopened after its
   * confirmation and then completed by hand, one completed before it was the run's. Absent: read from the task's own view.
   */
  doneBy?(task: string, run: string): string | null;
  /** What became of the blocking findings of a task's counting reviews (findingsOf), or null with none. Absent: nothing is said of them. */
  findings?(task: string): ReviewFindings | null;
  /** How many turns of these sessions neither finished nor were stopped between two times, by how they ended (unfinishedCounts). */
  unfinished?(sessions: string[], from: number, to: number): Partial<Record<TurnEnding, number>>;
  /** What these sessions reported to have used between two times, by agent (tokensBetween). */
  tokens?(sessions: string[], from: number, to: number): AgentTokens[];
  /**
   * What stops a run now, as the unattended check said it just before (stopsNow): null where that couldn't be read.
   * Absent for an agent, which is told of none of it.
   */
  stops?(run: string): OvernightLine[] | null;
  clock(): number;
}

/** Who a report is put together for. With neither, it is the owner's own, in the desktop app. */
export interface ReportFor {
  /**
   * Which sessions the reader may be told of (a browser isn't told of a session only the desktop app shows). One it
   * may not is named nowhere: not as a task's worker or reviewer, not as a leader, not in what an act records.
   */
  visible?: (session: string) => boolean;
  /** For an agent (the coordinator): a run for a workstream the owner hides from agents is left out, whole. */
  agents?: boolean;
  /** The sessions whose own client waits for the owner's answer to a prompt: the server's to give (src/team-overnight.ts). */
  prompting?: () => Set<string>;
}

// ---- what stops a run now: the unattended check's answer, not a second list ----

/** How long the report waits for the check of one run. A client that doesn't answer costs its line, never the report. */
const STOPS_PATIENCE = 10_000;
/** The check's lines the report says in its own lists: a run held, and a task that waits for the owner. A policy has its line with the run. */
const SAID = new Set(["run-ended", "run-paused", "turn-limit", "task-waits"]);

/**
 * What the unattended check (src/team-overnight.ts) says stops each open run now, read before the report is put
 * together: that check asks the sessions' clients, and the report reads only the ledger. Null for a run whose check
 * failed or didn't answer in time, which is said and never read as nothing.
 */
export async function stopsNow(
  runs: readonly Pick<TeamRun, "id" | "state">[],
  check: (run: string) => Promise<OvernightReadiness | null>,
  patience = STOPS_PATIENCE,
): Promise<ReadonlyMap<string, OvernightLine[] | null>> {
  const read = async (run: string): Promise<OvernightLine[] | null> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((done) => {
      timer = setTimeout(done, patience, null);
    });
    try {
      return (await Promise.race([check(run), late]))?.lines.filter((l) => l.when === "now") ?? null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const open = runs.filter((r) => r.state !== "ended");
  return new Map(await Promise.all(open.map(async (r) => [r.id, await read(r.id)] as const)));
}

const STOPPED_WORDS = { paused: "is paused", ended: "has ended", "turn-limit": "has used every turn of its limit" } as const;

// ---- one text for a cause, wherever it is said ----
//
// Why a run goes no further, in the words the morning report says it in. The readiness check for leaving a run
// unattended (src/team-overnight.ts) names the same causes before the night, and says them with these very functions:
// what the owner read before leaving is what the report says in the morning.

/** How a run is named among a project's runs: by its workstream, or as the project's own. */
export const whereWords = (workstream: { id: string; name: string | null } | null | undefined) =>
  workstream ? `Workstream ${JSON.stringify(workstream.name ?? workstream.id)}` : "Project run";

/** A run that goes no further until the owner acts: what is so, and what makes it go on. */
export function heldWords(where: string, why: TeamReport["held"][number]["why"], turns: { used: number; limit: number }): { says: string; can: string } {
  return why === "paused"
    ? { says: `${where}: paused.`, can: "It goes on when you resume it." }
    : { says: `${where}: every turn of its limit is used (${turns.used} of ${turns.limit}) and work is left.`, can: "It goes on when you raise the limit." };
}

/**
 * Whether a task is one that waits for the owner: not done, and marked or listed for the owner. One that is held while
 * its leader or an arbiter is at it is listed too, and it isn't the owner's yet.
 */
export const waitsForOwner = (t: { status: string; needsOwner: readonly string[]; listed: unknown; heldWith?: HeldWith }) =>
  t.status !== "done" && (t.needsOwner.length > 0 || (t.listed !== null && (t.heldWith ?? "with-owner") === "with-owner"));

/** Whose step a held task waits for, where it isn't the owner's. */
const HELD_WORDS: Partial<Record<HeldWith, string>> = {
  "with-leader": "held after review rounds without progress: its leader is asked",
  "with-arbiter": "held after review rounds without progress: an arbiter is asked",
};

/** What a task is listed for, where the engine also names what stands behind it: an approval that can't complete it, say. */
const CAUSED: readonly string[] = [
  "rule-cannot-complete",
  "completion-waiting",
  "reviewer-cannot-review",
  "worker-cannot-claim",
  "worker-cannot-report",
  "worker-blocked",
];
const causeOf = (l: { reason: string; last?: string | null }) => (l.last && CAUSED.includes(l.reason) ? l.last : undefined);

/** A task that isn't done and is marked or listed for the owner, with why: the engine's own codes, written as words. */
export const ownerWaitWords = (w: { key: string; title: string; reasons: readonly string[] }) =>
  `${w.key} ${JSON.stringify(w.title)}: ${w.reasons.map((r) => r.replaceAll("-", " ")).join(", ")}`;

/** Why a task waits for the owner, as the report's list of what waits has it: its marks, then what it is listed for. */
export const ownerReasons = (t: { needsOwner: readonly string[]; listed: { reason: string; last?: string | null; why?: string } | null }): string[] => {
  const why = t.listed && (t.listed.why ?? causeOf(t.listed));
  return [...t.needsOwner, ...(t.listed ? [`${t.listed.reason}${why ? ` (${why})` : ""}`] : [])];
};

/** Whether a run's policy allows anything now, and how many steps were taken under it. */
export const policyWords = (p: { stands: boolean; why: string | null; actsUsed: number }) =>
  `Policy: ${p.stands ? "stands" : `doesn't stand (${p.why})`}, ${plural(p.actsUsed, "act")} used.`;

/** Where runs that haven't ended touch each other: a session with a part in several, a task that waits for another run's. */
function sharedOf(runs: TeamReportRun[], deps: ReportDeps): TeamReport["shared"] {
  const open = runs.filter((r) => r.state !== "ended");
  const parts = new Map<string, Set<string>>();
  const part = (session: string | null, run: string) => {
    if (session) parts.set(session, (parts.get(session) ?? new Set()).add(run));
  };
  for (const r of open) {
    // Who leads it now. A leader the owner removed has no part in the run any more.
    const leads = r.leaders.at(-1);
    part(leads && leads.until === null ? leads.session : null, r.run);
    for (const t of r.tasks) if (t.status !== "done" && t.status !== MOVED) for (const s of [t.worker, t.reviewer]) part(s, r.run);
  }
  // A task that was moved to another project is no place a dependency is said to lead, and waits for nothing here.
  // What it waits for isn't done, and that task's run goes no further by itself: paused, ended, or with every turn used.
  const stoppedOf = (r: TeamReportRun): keyof typeof STOPPED_WORDS | null =>
    r.state === "ended" ? "ended" : r.state === "paused" ? "paused" : r.turns.used >= r.turns.limit ? "turn-limit" : null;
  const where = new Map(
    runs.flatMap((r) =>
      r.tasks
        .filter((t) => t.status !== MOVED)
        .map((t) => {
          const stopped = t.status === "done" ? null : stoppedOf(r);
          return [t.task, { run: r.run, task: t.task, key: t.key, status: t.status, ...(stopped && { stopped }) }] as const;
        }),
    ),
  );
  return {
    sessions: [...parts].filter(([, in_]) => in_.size > 1).map(([session, in_]) => ({ session, runs: [...in_] })),
    dependencies: open.flatMap((r) =>
      r.tasks
        .filter((t) => t.status !== "done" && t.status !== MOVED)
        .flatMap((t) =>
          (deps.dependencies?.(t.task) ?? []).flatMap((d) => {
            const on = where.get(d);
            return on && on.run !== r.run ? [{ run: r.run, task: t.task, key: t.key, on }] : [];
          }),
        ),
    ),
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a run's task is called once it is in another project: its place in the run, and nothing of what it is there. */
export const MOVED = "moved";
/** In place of a plan's key, in "Waits for you": a task the run's leader asked to adopt and the engine left where it is. */
export const NOT_ADOPTED = "not adopted";

function taskOf(
  t: TeamTaskView,
  here: boolean,
  seen: (session: string | null) => string | null,
  doneBy: (task: string) => string | null,
  found: ((task: string) => ReviewFindings | null) | undefined,
): TeamReportTask {
  if (!here)
    return {
      task: t.task,
      key: t.key,
      title: "",
      status: MOVED,
      worker: null,
      reviewer: null,
      sentBack: 0,
      approved: false,
      completed: null,
      needsOwner: [],
      listed: null,
    };
  const counting = t.reviews.filter((r) => r.counts);
  // Who does it now: the session that holds it, or the one the run names for it. A claim that ended names nobody for
  // work that is still open. Done work names who did it, by the proposal that was confirmed: a session that only
  // held it once, or was only named for it, did not finish it, and a task the owner marked done names nobody.
  const worker = t.status === "done" ? doneBy(t.task) : t.claim?.state === "active" ? t.claim.session : t.reservedFor;
  const findings = found?.(t.task);
  return {
    task: t.task,
    key: t.key,
    title: t.title,
    status: t.status,
    worker: seen(worker),
    reviewer: seen(t.reviewer),
    sentBack: t.sentBack,
    approved: counting.some((r) => r.verdict === "approved"),
    completed: t.completed,
    needsOwner: t.needsOwner,
    listed: t.listed ? { reason: t.listed.reason, at: t.listed.at, ...(causeOf(t.listed) && { why: causeOf(t.listed) }) } : null,
    ...(t.hold && { heldWith: t.hold.with }),
    ...(findings && { findings }),
    ...(t.background && { background: t.background }),
  };
}

/** The check's lines for a run as the report lists them: those it doesn't say elsewhere. */
const stopLines = (lines: OvernightLine[] | null) =>
  lines &&
  lines
    .filter((l) => !SAID.has(l.id) && l.part !== "policy")
    .map(({ id, says, can, keys, session }) => ({ id, says, can, ...(keys && { keys }), ...(session && { session }) }));

/** The report for one project over the hours up to now. */
export function teamReport(db: Db, deps: ReportDeps, project: string, hours: number = REPORT_HOURS.default, reader: ReportFor = {}): TeamReport {
  const to = deps.clock();
  const from = to - hours * 3_600_000;
  const streams = new Map(
    (
      db
        .prepare(
          `SELECT w.id, w.name, coalesce(n.hidden, 0) AS hidden FROM workstreams w LEFT JOIN team_workstream_notes n ON n.workstream = w.id
            WHERE w.project = ?`,
        )
        .all(project) as Array<{ id: string; name: string; hidden: number }>
    ).map((w) => [w.id, { name: w.name, hidden: Number(w.hidden) !== 0 }]),
  );
  const seen = (session: string | null) => (session !== null && (reader.visible?.(session) ?? true) ? session : null);
  /** What an act recorded, with any session the reader may not be told of taken out. */
  const told = (detail: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(detail).map(([k, v]) => [k, typeof v === "string" && seen(v) === null ? null : v]));
  // Every run that was open at any time in the stretch. For an agent, none for a workstream hidden from agents.
  const all = deps
    .runs(project)
    .filter((r) => r.startedAt <= to && (r.endedAt === null || r.endedAt >= from))
    .map((run) => ({ run, record: deps.record(run.id) }))
    .filter(({ record }) => !(reader.agents && record.leaderScope && (streams.get(record.leaderScope)?.hidden ?? true)));
  const runs: TeamReportRun[] = all.slice(0, REPORT_RUNS).map(({ run, record }) => {
    const held = deps.tasks(run.id);
    const tasks = held.map((t) =>
      taskOf(
        t,
        deps.project(t.task) === project,
        seen,
        (task) => (deps.doneBy ? deps.doneBy(task, run.id) : t.proposal?.state === "confirmed" ? t.proposal.by : null),
        deps.findings,
      ),
    );
    // Its sessions, and the part of the stretch it was open in: what they did outside it is no part of this run.
    const everyone = () => [...record.sessions.now, ...record.sessions.earlier];
    const during = [Math.max(from, run.startedAt), Math.min(to, run.endedAt ?? to)] as const;
    const view = deps.autonomy?.(run.id);
    const acts = deps.acts?.(run.id, from, to) ?? [];
    const stalls = Number((db.prepare("SELECT count(*) AS n FROM team_stalls WHERE run = ? AND at BETWEEN ? AND ?").get(run.id, from, to) as { n: number }).n);
    return {
      run: run.id,
      workstream: record.leaderScope ? { id: record.leaderScope, name: streams.get(record.leaderScope)?.name ?? null } : null,
      goal: run.goal,
      goalBy: record.goalBy,
      state: run.state,
      reason: run.reason,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      leaders: record.leaders.map((l) => ({ session: seen(l.session), from: l.from, until: l.until })),
      turns: { used: run.turnsUsed, limit: run.turnLimit },
      policy: view?.policy ? { stands: view.stands, why: view.why, until: view.policy.until, actsUsed: view.actsUsed } : null,
      tasks,
      // Every act is the engine's, and its reason one of the engine's fixed sentences: nothing an agent wrote is here.
      acts: acts.map((a) => ({ kind: a.kind, task: a.task, reason: a.reason, detail: told(a.detail), at: a.at })),
      stalls,
      ...(deps.unfinished && { unfinished: deps.unfinished(everyone(), ...during) }),
      // What work cost is the owner's to know: an agent's report says nothing of it.
      ...(deps.tokens && !reader.agents && { tokens: deps.tokens(everyone(), ...during) }),
    };
  });
  const stops =
    reader.agents || !deps.stops ? null : runs.filter((r) => r.state !== "ended").map((r) => ({ run: r.run, lines: stopLines(deps.stops!(r.run)) }));
  const tasks = runs.flatMap((r) => r.tasks.map((t) => ({ run: r, t })));
  const forOwner = tasks
    .filter(({ t }) => waitsForOwner(t))
    .map(({ run, t }) => ({ run: run.run, task: t.task, key: t.key, title: t.title, reasons: ownerReasons(t) }));
  // A task a run's leader asked to adopt that stays where it is (docs/team-adoption.md): no run's task, so it has no
  // key of a plan, and it is the owner's alone to decide. For the owner only: an agent's report says nothing of it.
  if (!reader.agents)
    for (const r of runs)
      for (const a of deps.autonomy?.(r.run).adoptions ?? [])
        if (a.waits) forOwner.push({ run: r.run, task: a.task, key: NOT_ADOPTED, title: a.title ?? a.task, reasons: [...a.reasons] });
  // For an agent, none that is shown in a workstream hidden from agents: not in a count, and so not in the text.
  // Nor one whose place can't be read: it may have been placed in such a workstream, and what isn't known to be shown
  // to agents isn't.
  const found = deps.headless?.(project, from);
  const unplaced = new Set(found?.unplaced ?? []);
  const headless = (found?.runs ?? []).filter(
    (h) => !(reader.agents && (unplaced.has(h.session) || (h.workstream && (streams.get(h.workstream)?.hidden ?? true)))),
  );
  const counts = (kind: "review" | "run"): Record<HeadlessState, number> => {
    const out: Record<HeadlessState, number> = { active: 0, completed: 0, interrupted: 0, unknown: 0 };
    // Written to inside the stretch: one last written to after its end is no part of what happened in it.
    for (const h of headless) if (h.kind === kind && (h.updatedAt ?? 0) >= from && (h.updatedAt ?? 0) <= to) out[h.state]++;
    return out;
  };
  const report: Omit<TeamReport, "text"> = {
    schema: TEAM_REPORT_SCHEMA,
    project,
    from,
    to,
    runs,
    moreRuns: all.length - runs.length,
    totals: {
      runs: runs.length,
      ended: runs.filter((r) => r.state === "ended").length,
      tasks: tasks.length,
      done: tasks.filter(({ t }) => t.status === "done").length,
      sentBack: tasks.reduce((n, { t }) => n + t.sentBack, 0),
      turnsUsed: runs.reduce((n, r) => n + r.turns.used, 0),
      acts: runs.reduce((n, r) => n + r.acts.length, 0),
      stalls: runs.reduce((n, r) => n + r.stalls, 0),
    },
    forOwner,
    held: runs.flatMap((r): TeamReport["held"] =>
      r.state === "paused"
        ? [{ run: r.run, why: "paused" }]
        : r.state === "running" && r.turns.used >= r.turns.limit
          ? [{ run: r.run, why: "turn-limit" }]
          : [],
    ),
    stops,
    shared: sharedOf(runs, deps),
    headless: { reviews: counts("review"), runs: counts("run") },
  };
  return { ...report, text: reportText(report) };
}

const ACT_WORDS: Record<string, string> = {
  "replace-worker": "named another worker",
  "offer-again": "offered a task again to its worker",
  "end-claim": "ended the claim of a worker that was gone",
  "appoint-reviewer": "named a reviewer",
  "replace-reviewer": "named another reviewer",
  failover: "handed the run to the standby leader",
};

/** How a turn that didn't finish ended, in the Team page's words. */
const UNFINISHED: ReadonlyArray<[TurnEnding, string]> = [
  ["error", "ended with an error"],
  ["usage-limit", "stopped at a usage limit"],
  ["interrupted", "interrupted"],
  ["unknown", "ended, and how isn't known"],
];
const amount = (n: number) => n.toLocaleString("en-US");
/** What an agent's sessions reported, or that it isn't known: a session that reported nothing is never counted as none. */
const tokenWords = (t: AgentTokens) =>
  t.unmeasured === t.sessions
    ? `${t.agent} not known`
    : `${t.agent} ${amount(t.input)} input, ${amount(t.cached)} cached input and ${amount(t.output)} output${t.unmeasured ? `, and not known for ${plural(t.unmeasured, "more session")}` : ""}`;
const findingWords = (f: ReviewFindings) => {
  const open = f.raised - f.closed - f.dismissed;
  return `${plural(f.raised, "blocking finding")} raised, ${f.closed} closed${f.dismissed ? `, ${f.dismissed} dismissed by an arbiter` : ""}${open ? `, ${open} open` : ""}`;
};

/** The same report as text an owner can read top to bottom. Fixed wording: nothing in it is an agent's sentence. */
export function reportText(r: Omit<TeamReport, "text">): string {
  const lines: string[] = [];
  const t = r.totals;
  lines.push(`# Team report, ${iso(r.from).slice(0, 16)}Z to ${iso(r.to).slice(0, 16)}Z`, "");
  lines.push(
    `${plural(t.runs, "run")}, ${t.ended} ended. ${t.done} of ${plural(t.tasks, "task")} done. ${plural(t.sentBack, "review")} asked for changes. ` +
      `${plural(t.turnsUsed, "turn")} used. ${plural(t.acts, "act")} under a policy. ${plural(t.stalls, "stall")}.`,
    "",
  );
  const whereOf = (run: TeamReportRun) => whereWords(run.workstream);
  lines.push("## Waits for you", "");
  // What stops several runs at once, as a pause of everything does, is said once with each of them.
  const stops = new Map<string, string[]>();
  for (const run of r.runs) {
    const stop = r.stops?.find((s) => s.run === run.run);
    if (!stop) continue;
    const says = stop.lines?.map(
      (l) => `${[...(l.keys ?? []), ...(l.session ? [l.session] : [])].map((about) => `, ${about}`).join("")}: ${l.says} ${l.can}`,
    ) ?? [": whether something else stops it now couldn't be read."];
    for (const s of says) stops.set(s, [...(stops.get(s) ?? []), whereOf(run)]);
  }
  if (!r.forOwner.length && !r.held.length && !stops.size)
    lines.push(r.stops ? "Nothing." : "No run that is paused or out of turns, and no task. What else stops a run now is in the owner's own report only.", "");
  else {
    for (const h of r.held) {
      const run = r.runs.find((x) => x.run === h.run);
      if (!run) continue;
      const { says, can } = heldWords(whereOf(run), h.why, run.turns);
      lines.push(`- ${says} ${can}`);
    }
    lines.push(...r.forOwner.map((w) => `- ${ownerWaitWords(w)}`), ...[...stops].map(([says, where]) => `- ${where.join(", ")}${says}`), "");
  }
  for (const run of r.runs) {
    const where = whereOf(run);
    const state = run.state === "ended" ? `ended (${run.reason ?? "no reason recorded"})` : run.state;
    lines.push(`## ${where}: ${state}`, "");
    // A goal the coordinator wrote is an agent's words, and is never told as the owner's.
    lines.push(
      `Goal (${run.goalBy === "delegated" ? "the project coordinator's words, under its authority" : "the owner's words"}): ${JSON.stringify(run.goal)}`,
    );
    lines.push(`Turns: ${run.turns.used} of ${run.turns.limit}.`);
    const broke = UNFINISHED.flatMap(([ended, says]) => (run.unfinished?.[ended] ? [`${run.unfinished[ended]} ${says}`] : []));
    if (broke.length) lines.push(`Turns of its sessions that didn't finish: ${broke.join(", ")}.`);
    if (run.tokens?.length) lines.push(`Tokens its sessions reported, all their work in this time counted: ${run.tokens.map(tokenWords).join("; ")}.`);
    if (run.leaders.length > 1)
      lines.push(`Led by ${plural(run.leaders.length, "session")} in turn: ${run.leaders.map((l) => l.session ?? "unknown").join(", then ")}.`);
    if (run.policy) lines.push(policyWords(run.policy));
    lines.push("");
    for (const task of run.tasks) {
      if (task.status === MOVED) {
        lines.push(`- ${task.key}: moved to another project. It is no part of this report.`);
        continue;
      }
      const how =
        task.status === "done"
          ? `done${task.completed ? ` by ${task.completed.by === "rule" ? "the review rule" : "the owner"}` : ""}`
          : task.needsOwner.length
            ? `waits for you: ${task.needsOwner.join(", ")}`
            : task.listed
              ? ((task.heldWith && HELD_WORDS[task.heldWith]) ?? `listed: ${task.listed.reason}${task.listed.why ? ` (${task.listed.why})` : ""}`)
              : task.background
                ? `its worker waits on ${task.background.kind} until ${iso(task.background.until).slice(11, 16)}Z`
                : task.status;
      lines.push(
        `- ${task.key} ${JSON.stringify(task.title)}: ${how}${task.sentBack ? `, sent back ${plural(task.sentBack, "time")}` : ""}${task.findings ? `, ${findingWords(task.findings)}` : ""}`,
      );
    }
    if (run.acts.length) {
      lines.push("", "Done without asking, under your policy:");
      for (const a of run.acts) lines.push(`- ${iso(a.at).slice(11, 16)}Z the engine ${ACT_WORDS[a.kind] ?? a.kind} (${a.reason})`);
    }
    if (run.stalls) lines.push("", `${plural(run.stalls, "stall")} recorded.`);
    lines.push("");
  }
  if (r.moreRuns) lines.push(`${plural(r.moreRuns, "older run")} not listed.`, "");
  if (r.shared.sessions.length || r.shared.dependencies.length) {
    const named = (run: string) => {
      const found = r.runs.find((x) => x.run === run);
      return found ? whereOf(found) : "a run";
    };
    lines.push("## Between runs", "");
    for (const d of r.shared.dependencies)
      lines.push(
        `- ${d.key} in ${named(d.run)} waits for ${d.on.key} in ${named(d.on.run)}, which is ${d.on.status === "done" ? "done" : "not done"}${d.on.stopped ? `, and that run ${STOPPED_WORDS[d.on.stopped]}` : ""}.`,
      );
    for (const s of r.shared.sessions)
      lines.push(`- One session has a part in ${plural(s.runs.length, "run")} that haven't ended: ${s.runs.map(named).join(", ")}.`);
    lines.push("");
  }
  const h = r.headless.reviews;
  const any = h.active + h.completed + h.interrupted + h.unknown;
  if (any) lines.push("## Headless reviews", "", `${h.completed} completed, ${h.active} active, ${h.interrupted} interrupted, ${h.unknown} unknown.`, "");
  return lines.join("\n").trimEnd() + "\n";
}
