// The Team page's data, put together from what the engine answered (web/src/team-source.ts) and what the workbench
// already holds: the board, the sessions, the owner's placements and the permission requests. One pure function, so
// every join is tested without a window (test/team-requests.test.ts, test/team-page-work.test.ts). It only joins by
// ids the engine gave. It makes nothing up: what this engine doesn't answer is null, and the page says so.
//
// The board and the run's answer are read at different moments. What a task's buttons act on (its proposal and
// verdicts, claim and revision) is taken from the run's answer alone, and while the board shows it otherwise the task
// is marked `settling`, which takes its buttons away (web/src/team-view.ts, taskActs).
import type {
  Board,
  BoardColumn,
  BoardTask,
  DesignationView,
  LiveState,
  NoteView,
  RequestView,
  ReviewView,
  TaskEvidence,
  TeamRunTask,
  TeamTaskView,
} from "../../src/api-types.ts";
import type { ConversationItem } from "./api.ts";
import { reportTarget } from "./report-view.ts";
import { rolesFor } from "./roles-view.ts";
import { taskNeeds, teamShown } from "./team-view.ts";
import { transcriptFrame } from "./transcriptFrame.ts";
import type {
  CriterionClaim,
  CriterionFinding,
  EarlierRun,
  TeamAnswers,
  TeamCriterion,
  TeamEntry,
  TeamLeader,
  TeamPageData,
  TeamRole,
  TeamSession,
  TeamTask,
  UpdateReport,
} from "./team-contract.ts";
import { unanswered } from "./waiting.ts";

/** What the workbench gives the page beside the page's own reads. */
export interface TeamContext {
  project: string;
  board: Board;
  /** The workbench's session list, with the titles the owner gave. `working`: a turn is running now. */
  sessions: ReadonlyArray<{ key: string; agent: string; title: string | null; state: LiveState; working: boolean }>;
  /** The workstream each task is placed in by the owner, by task id. A task without a placement isn't in it. */
  placed: ReadonlyMap<string, string>;
  /** What sessions ask the owner, whatever session asks, answered or not. */
  requests: ReadonlyArray<Pick<RequestView, "id" | "agent" | "sessionId" | "kind" | "toolName" | "delivery">>;
  agentName: (agent: string) => string;
}

/** What leading a run needs, and what assigning directly and reviewing need: read from what a role or a designation grants. */
const LEAD = "propose";
const OFFER = "offer";
const REVIEW = "review";

const grants = (d: DesignationView, action: string) => d.actions.some((a) => a.action === action);

/** The board's review that counts most now: the latest counting verdict on this proposal, or null. */
const countingVerdict = (reviews: readonly ReviewView[]): ReviewView | null =>
  reviews.findLast((r) => r.counts === true && r.review !== null && r.review.verdict === r.state) ?? null;

const same = (a: readonly string[] | null, b: readonly string[]) => a?.length === b.length && a.every((text, i) => text === b[i]);

/** What a session reported of each criterion in its notes, for the task's revision. */
function notedOf(t: BoardTask): Map<number, CriterionClaim> {
  const worker = new Map<number, CriterionClaim>();
  // Oldest first, so the newest word on a criterion stands. A report names criteria by position in its own revision:
  // one written against another revision says nothing about these.
  for (const n of [...t.notes].sort((a, b) => a.at - b.at))
    if (n.report?.revision === t.revision) for (const c of n.report.criteria ?? []) worker.set(c.index, c.status);
  return worker;
}

/** The run's latest verdict that counts now, by the engine's own word: one given before the owner changed the reviewer doesn't. */
const standingVerdict = (w: TeamTaskView) => w.reviews.findLast((r) => r.counts) ?? null;
const pendingOf = (w: TeamTaskView) => (w.proposal?.state === "pending" ? w.proposal : null);
const claimOf = (w: TeamTaskView) => (w.claim?.state === "active" ? w.claim : null);

/** Whether the board shows a task as the run's answer does, in everything the owner can act on. */
const agrees = (t: BoardTask, w: TeamTaskView): boolean =>
  t.revision === w.revision &&
  t.status === w.status &&
  (t.claim?.id ?? null) === (claimOf(w)?.id ?? null) &&
  (t.proposal?.id ?? null) === (pendingOf(w)?.id ?? null);

/** Where a task stands by the run's answer. What it waits on is the board's to say, while nobody holds it. */
function columnOf(t: BoardTask | undefined, w: TeamTaskView): BoardColumn {
  if (w.status !== "open") return w.status as BoardColumn;
  const claim = claimOf(w);
  if (claim) return claim.progress as BoardColumn;
  return t && t.status === "open" && !t.claim ? t.column : "ready";
}

/** Each criterion of a run's task with the worker's claim and the finding of the verdict that counts, by the run's answer. */
function rubricOf(t: BoardTask | undefined, w: TeamTaskView): TeamCriterion[] {
  const noted = t && agrees(t, w) ? notedOf(t) : new Map<number, CriterionClaim>();
  // Confirming a proposal makes the task's next revision, so a confirmed one is about these criteria when the ones it
  // was made against read the same. Any other that isn't pending is an earlier attempt.
  const texts = w.rubric.map((r) => r.criterion);
  const current = pendingOf(w) ? w.proposal?.revision === w.revision : w.status === "done" && same(t?.context?.confirmed?.snapshot ?? null, texts);
  const verdict = current ? standingVerdict(w) : null;
  return w.rubric.map((r, i) => {
    let reviewer: CriterionFinding | null = null;
    if (verdict && r.findings.some((f) => f.review === verdict.id && f.blocking)) reviewer = "not-met";
    else if (verdict?.verdict === "approved") reviewer = "approved";
    return { text: r.criterion, worker: (current ? r.reported?.status : null) ?? noted.get(i) ?? null, reviewer };
  });
}

/** The same from the board alone, for an engine that doesn't say where a run's tasks stand. */
export function criteriaOf(t: BoardTask): TeamCriterion[] {
  const proposal = t.proposal ?? t.context?.confirmed ?? null;
  const worker = notedOf(t);
  const current = !!proposal && (t.proposal ? proposal.revision === t.revision : same(t.context?.confirmed?.snapshot ?? null, t.acceptance));
  if (current) for (const c of proposal.report?.criteria ?? []) worker.set(c.index, c.status);
  const verdict = current ? countingVerdict(proposal.reviews)?.review : null;
  return t.acceptance.map((text, i) => {
    let reviewer: CriterionFinding | null = null;
    if (verdict?.findings.some((f) => f.blocking && f.criterion === i)) reviewer = "not-met";
    else if (verdict?.verdict === "approved") reviewer = "approved";
    return { text, worker: worker.get(i) ?? null, reviewer };
  });
}

/** Text Agent Connector itself put into a conversation: another agent's message, or anything else under its own heading. */
const framed = (text: string) => transcriptFrame(text) !== null || text.trimStart().startsWith("[Agent Connector ·");

/**
 * What was said in a leader's own conversation while it led the run, from `since` until `until` (null: it still
 * leads): what was written to it, and the last thing the leader said in each turn. A log doesn't say who wrote to it:
 * a client can hold another agent's message as plain text (test/fixtures/peer-plan.ts), as it holds the owner's. What
 * it said between tool calls, its tool calls, and what Agent Connector put there are left out: the leader's
 * conversation has them all.
 */
export function leaderTalk(items: readonly ConversationItem[], session: string, since: number, until: number | null): TeamEntry[] {
  const out: TeamEntry[] = [];
  let last: Extract<TeamEntry, { kind: "leader-said" }> | null = null;
  const close = () => {
    if (last) out.push(last);
    last = null;
  };
  for (const item of items) {
    if (item.at === undefined || item.at < since || (until !== null && item.at >= until) || !item.text?.trim()) continue;
    if (item.role === "user") {
      close();
      if (!framed(item.text)) out.push({ kind: "to-leader", id: `talk:${session}:${item.id}`, at: item.at, text: item.text });
    } else if (item.role === "assistant" && !item.tool && !item.planEvent)
      last = { kind: "leader-said", id: `talk:${session}:${item.id}`, at: item.at, session, text: item.text };
  }
  close();
  return out;
}

/** Evidence a proposal came with and no report: each link on a line. */
const linksOf = (evidence: readonly TaskEvidence[]): string | null => evidence.map((e) => `${e.label}: ${e.ref}`).join("\n") || null;

/** What the holders and reviewers of one task sent, as updates. */
function updatesOf(t: BoardTask, workstream: string | null, since: number): TeamEntry[] {
  const out: TeamEntry[] = [];
  const add = (
    id: string,
    at: number,
    session: string,
    did: Extract<TeamEntry, { kind: "update" }>["did"],
    summary: string | null,
    original: string | null,
    report: UpdateReport | null = null,
  ) => {
    if (at >= since) out.push({ kind: "update", id, at, session, did, task: t.id, workstream, summary, original, report });
  };
  // The board keeps the reason of the block that stands now with the claim, not with its note. A note with no words and
  // no report says nothing: a completion proposal leaves one, and the proposal is its own update.
  const note = (n: NoteView, session: string, blocker: string | null) => {
    const blocked = n.progress === "blocked";
    const text = n.text ?? (blocked ? blocker : null);
    const report = n.report ? { task: reportTarget(t, n.report.revision), progress: n.report } : null;
    if (blocked || text || report) add(`note:${n.seq}`, n.at, session, blocked ? "blocked" : "progress", n.report?.summary ?? null, text, report);
  };
  if (t.claim) {
    const { holder, blocker } = t.claim;
    const last = t.notes.find((n) => n.progress === "blocked")?.seq;
    for (const n of t.notes) note(n, holder, n.seq === last ? blocker : null);
  }
  for (const c of t.endedClaims) for (const n of c.notes) note(n, c.holder, null);
  const confirmed = t.context?.confirmed ?? null;
  const proposals = [t.proposal && t.claim ? { p: t.proposal, by: t.claim.holder } : null, confirmed ? { p: confirmed, by: confirmed.reportedBy } : null];
  for (const x of proposals) {
    if (!x) continue;
    const { id, at, report, evidence } = x.p;
    const shown = report && { task: reportTarget(t, report.revision), completion: report, evidence };
    add(`proposal:${id}`, at, x.by, "proposed", report?.summary ?? null, report ? null : linksOf(evidence), shown);
  }
  const reviews = new Map(
    [...t.earlierReviews, ...(t.proposal?.reviews ?? []), ...(confirmed?.reviews ?? []), ...(t.context?.history ?? [])].map((r) => [r.id, r]),
  );
  for (const r of reviews.values())
    if (r.review && r.verdictAt !== null)
      add(`review:${r.id}`, r.verdictAt, r.reviewer, r.review.verdict, r.review.summary ?? null, r.review.findings.map((f) => f.text).join("\n") || null);
  return out;
}

export function composeTeam(answers: TeamAnswers, context: TeamContext, now = Date.now()): TeamPageData {
  const { project, board } = context;
  const settings = board.projects.find((p) => p.project === project);
  const run = answers.runs.runs.find((r) => r.state !== "ended") ?? answers.runs.runs[0] ?? null;
  const open = run !== null && run.state !== "ended";

  // ---- roles and leaders ----
  const offered = rolesFor(board, project);
  const role = (action: string): TeamRole | null => {
    const found = offered.find((r) => r.actions.includes(action));
    return found ? { id: found.id, label: found.label } : null;
  };
  const teamRole = offered.find((r) => r.actions.includes(LEAD));
  const live = [
    ...board.designations.map((d) => ({ d, scope: null as string | null })),
    ...(board.roleScopes?.grants ?? []).map((d) => ({ d: d as DesignationView, scope: d.scope as string | null })),
  ].filter(({ d }) => d.project === project && d.state === "live");
  const leaderOf = ({ d, scope }: (typeof live)[number]): TeamLeader => {
    const offer = d.actions.find((a) => a.action === OFFER);
    return {
      designation: d.id,
      session: d.session,
      scope,
      lacks: (teamRole?.actions ?? []).filter((a) => !grants(d, a)),
      leads: grants(d, LEAD),
      // A leader offers tasks itself only where the owner lets a designated session offer.
      offers: settings?.offers !== "designated" || !offer ? false : offer.usable,
    };
  };
  const leading = live.filter(({ d }) => grants(d, OFFER) || grants(d, LEAD)).map(leaderOf);
  // The engine says what an open run's leader lacks. A leader the board doesn't show yet is still the run's.
  const runLeader = open && run.leader && run.leaderSession ? leading.find((l) => l.designation === run.leader) : undefined;
  const leader: TeamLeader | null = open
    ? run.leader && run.leaderSession
      ? {
          ...(runLeader ?? { designation: run.leader, session: run.leaderSession, scope: run.leaderScope ?? null, leads: true, offers: null }),
          lacks: run.leaderLacks,
        }
      : null
    : (leading.find((l) => l.scope === null) ?? null);

  // ---- tasks ----
  const byId = new Map(board.tasks.map((t) => [t.id, t]));
  // The workbench also has a default place for tasks the owner put nowhere. That is no workstream of the project.
  const streamOf = (task: string) => {
    const placed = context.placed.get(task);
    return answers.workstreams.some((w) => w.id === placed) ? (placed ?? null) : null;
  };
  /** What a task's buttons act on, and what the card says of it: one answer's word for all of it. */
  const standing = (t: BoardTask | undefined, w: TeamTaskView | undefined): Pick<TeamTask, "column" | "holder" | "blocker" | "proposal" | "criteria"> => {
    if (!w)
      return {
        column: t?.column ?? "waiting",
        holder: t?.claim?.holder ?? null,
        blocker: t?.claim?.blocker ?? null,
        proposal: t?.proposal
          ? {
              id: t.proposal.id,
              verdict: countingVerdict(t.proposal.reviews)?.review?.verdict ?? null,
              confirmable: t.proposal.confirmationNeeds === null,
            }
          : null,
        criteria: t ? criteriaOf(t) : [],
      };
    const [claim, proposal] = [claimOf(w), pendingOf(w)];
    const verdict = standingVerdict(w)?.verdict;
    return {
      column: columnOf(t, w),
      holder: claim?.session ?? null,
      // Its words are the board's, and only the claim's own.
      blocker: claim && t?.claim?.id === claim.id ? t.claim.blocker : null,
      proposal: proposal && {
        id: proposal.id,
        verdict: verdict === "approved" || verdict === "changes-requested" ? verdict : null,
        confirmable: proposal.confirmNeeds === null,
      },
      criteria: rubricOf(t, w),
    };
  };
  const taskOf = (rt: TeamRunTask, w: TeamTaskView | undefined): TeamTask => {
    const t = byId.get(rt.task);
    const part = board.roleScopes?.tasks.find((p) => p.task === rt.task);
    return {
      ...standing(t, w),
      id: rt.task,
      key: rt.key,
      title: w?.title ?? t?.title ?? rt.key,
      objective: t?.objective ?? "",
      workstream: streamOf(rt.task),
      revision: w?.revision ?? t?.revision ?? rt.revision,
      approvedRevision: rt.revision,
      moved: t ? t.project !== project : !w,
      settling: !!w && !(t && agrees(t, w)),
      dependencies: t?.dependencies ?? [],
      agent: rt.agent,
      reviewer: rt.reviewer,
      part: part?.scope ?? null,
      // A role reaches the tasks of its own part and no other, as the engine reads it: one for the whole project
      // doesn't reach a workstream's, and none reaches a part that is suspended or whose folder changed.
      reviewerMay:
        rt.reviewer === null
          ? null
          : part?.verified !== false && live.some(({ d, scope }) => d.session === rt.reviewer && grants(d, REVIEW) && scope === (part?.scope ?? null)),
      needsOwner: rt.needsOwner,
      // The run's mark says whether two reviews disagree with the work: the reviews themselves still do after the owner
      // has settled it. The board's word is for an engine that doesn't say where a run's tasks stand.
      disagreement: rt.needsOwner.includes("disagreement") || (!w && !!t?.reviewDisagreement),
      asks: t ? t.requests.length + t.offers.filter((o) => o.state === "held").length : 0,
    };
  };
  type RunAnswer = TeamAnswers["runs"]["runs"][number];
  const tasksOf = (of: RunAnswer) =>
    of.tasks.map((rt) =>
      taskOf(
        rt,
        of.work?.find((w) => w.task === rt.task),
      ),
    );
  const statesOf = (of: RunAnswer) => (of.work ? Object.fromEntries(of.work.map((w) => [w.task, w])) : null);
  const tasks = run ? tasksOf(run) : [];
  // The page shows one run. What the owner has to settle in another is theirs all the same, and nothing else says so.
  const others = answers.runs.runs.filter((r) => {
    if (r === run) return false;
    const of = { run: r, taskStates: statesOf(r), sessions: [], workstreams: [] };
    return tasksOf(r).some((t) => taskNeeds(of, t).length > 0);
  });
  const earlier = others.map((r): EarlierRun => ({ run: r, tasks: tasksOf(r), states: statesOf(r) }));

  // ---- the conversation ----
  const conversation: TeamEntry[] = [];
  const line = (id: string, at: number, event: Extract<TeamEntry, { kind: "run" }>["event"]) => conversation.push({ kind: "run", id, at, event });
  // The plans of the run that is shown, and of no other: approving one creates its tasks in its own run.
  const planned = answers.plans !== null && answers.plans.run === run?.id ? answers.plans : null;
  const plans = [...(planned?.plans ?? [])].sort((a, b) => a.revision - b.revision);
  if (run) {
    conversation.push({ kind: "owner", id: "goal", at: run.startedAt, text: run.goal });
    line("started", run.startedAt, "started");
    for (const p of plans) {
      line(`plan:${p.id}`, p.proposedAt, p.author === "owner" ? "plan-edited" : "plan-proposed");
      if (p.decidedAt !== null && (p.state === "approved" || p.state === "declined" || p.state === "stale"))
        line(`plan:${p.id}:decided`, p.decidedAt, `plan-${p.state}`);
    }
    if (run.state === "paused" && run.pausedAt !== null) line("paused", run.pausedAt, "paused");
    if (run.endedAt !== null) line("ended", run.endedAt, "ended");
    for (const rt of tasks) {
      const t = byId.get(rt.id);
      if (t && !rt.moved) conversation.push(...updatesOf(t, rt.workstream, run.startedAt));
    }
    // Each leader's words for the time it led, by the engine's own record of it. An engine without one can't say whose
    // words are the run's, so none are shown and the page says so.
    const led = run.leaders ?? [{ designation: "", session: null, from: run.startedAt, until: null }];
    for (const [i, l] of led.entries()) {
      if (i > 0) conversation.push({ kind: "leader-changed", id: `leader:${i}`, at: l.from, to: l.session });
      const talk = l.session === null ? null : answers.talks[l.session];
      const first = talk?.items.find((x) => x.at !== undefined)?.at;
      const why = l.session === null ? "unkept" : !talk ? "unread" : talk.cut && (first === undefined || first > l.from) ? "cut" : null;
      if (why) conversation.push({ kind: "missing", id: `leader:${i}:missing`, at: l.from, of: l.session, why });
      if (talk && l.session !== null) conversation.push(...leaderTalk(talk.items, l.session, l.from, l.until));
      // The next leader and the run's end each have a line of their own.
      if (l.until !== null && l.until !== led[i + 1]?.from && l.until !== run.endedAt) line(`leader:${i}:lost`, l.until, "leader-lost");
    }
  }

  // ---- loops among this project's tasks ----
  const loops = (board.waitingLoops ?? [])
    .filter((l) => l.project === project && l.steps.length > 0)
    .map((l) => {
      const steps = l.steps.map((s) => ({ session: s.session ?? null, task: s.task, waitsOn: s.waitsOn, title: byId.get(s.waitsOn)?.title ?? null }));
      return {
        id: steps.map((s) => `${s.task}>${s.waitsOn}`).join("|"),
        sessions: l.sessions,
        steps,
        cut: l.truncated === true,
      };
    });

  // ---- everyone the page names ----
  const card = planned?.card ?? null;
  const known = new Map(context.sessions.map((s) => [s.key, s]));
  const placed = new Map((answers.candidates ?? []).map((c) => [c.session, c]));
  const facts = new Map((card?.sessions ?? []).map((f) => [f.session, f]));
  const trustOf = (key: string): TeamSession["trust"] => {
    const seen = live.filter(({ d }) => d.session === key && d.lastTrust !== null).sort((a, b) => (b.d.lastSeenAt ?? 0) - (a.d.lastSeenAt ?? 0))[0];
    const trust = facts.get(key)?.trust ?? seen?.d.lastTrust ?? null;
    return trust === "verified" || trust === "corroborated" || trust === "routing" ? trust : null;
  };
  const named = new Set<string>(answers.candidates?.map((c) => c.session) ?? []);
  for (const l of leading) named.add(l.session);
  if (leader) named.add(leader.session);
  for (const p of plans) {
    if (p.author !== "owner") named.add(p.author.session);
    for (const t of p.proposal.tasks) for (const s of [t.agent, t.reviewer]) if (s) named.add(s);
  }
  for (const t of [tasks, ...earlier.map((e) => e.tasks)].flat()) for (const s of [t.agent, t.reviewer, t.holder]) if (s) named.add(s);
  for (const e of conversation) for (const s of ["session" in e && e.session, "to" in e && e.to, "of" in e && e.of]) if (s) named.add(s);
  for (const l of loops) for (const s of l.steps) if (s.session) named.add(s.session);
  // The engine may answer a run's wake-ups with those of another run that hold one of them: they are told apart by their run.
  const wakes = (answers.wakes?.wakes ?? []).filter((w) => w.run === run?.id);
  for (const w of wakes) for (const s of [w.recipient, w.heldBy]) if (s) named.add(s);
  for (const u of answers.wakes?.unsent ?? []) if (u.recipient) named.add(u.recipient);
  for (const w of [run, ...others].flatMap((r) => r?.work ?? []))
    for (const s of [
      w.offer?.to,
      w.claim?.session,
      w.proposal?.by,
      ...w.reviews.map((r) => r.reviewer),
      ...w.found.map((f) => f.session),
      ...(w.late ?? []).map((l) => l.session),
    ])
      if (s) named.add(s);
  for (const t of run?.unfinished?.turns ?? []) named.add(t.session);
  const inRun = new Set<string>([
    ...(leader && open ? [leader.session] : []),
    ...tasks.flatMap((t) => [t.agent, t.reviewer, t.holder].filter((s): s is string => !!s)),
  ]);
  const sessions = [...named].sort().map((key): TeamSession => {
    const s = known.get(key);
    const c = placed.get(key);
    const agent = s?.agent ?? c?.agent ?? key.split(":")[0];
    return {
      session: key,
      agent,
      agentName: context.agentName(agent),
      title: s?.title ?? c?.title ?? null,
      open: s ? s.state !== "closed" : c ? true : null,
      working: s?.working ?? false,
      trust: trustOf(key),
    };
  });

  // Whose deliveries matter here: the open run's sessions, or without one those that could be in the next.
  // Whoever something of this run waits to be sent to: an earlier run's uncertain wake-up to one of them holds it.
  const held = new Set([
    ...wakes.filter((w) => w.state === "waiting").map((w) => w.recipient),
    ...(answers.wakes?.unsent ?? []).flatMap((u) => u.recipient ?? []),
  ]);
  const elsewhere = new Map([...(answers.wakes?.wakes ?? []), ...answers.projectWakes].filter((w) => w.run !== run?.id).map((w) => [w.id, w]));
  const earlierWakes = [...elsewhere.values()]
    .filter((w) => w.state === "uncertain" && w.settledAt === null && held.has(w.recipient))
    .map((w) => ({ ...w, of: answers.runs.runs.find((r) => r.id === w.run) ?? null }));
  const agents = new Set((open ? [...inRun] : (answers.candidates ?? []).map((c) => c.session)).map((key) => sessions.find((s) => s.session === key)?.agent));

  return {
    at: now,
    project,
    team: teamShown(settings) && settings ? settings.team : "off",
    mode: settings?.mode ?? "off",
    pausedAll: answers.runs.pausedAll.paused,
    run,
    runScope: open && run.leaderScope !== undefined ? { workstream: run.leaderScope } : null,
    planBlocked: (open && run.planBlocked?.message) || null,
    planStalled: (open && run.planStalled) || null,
    leader,
    leaders: leading.filter((l) => l.leads).sort((a, b) => Number(a.scope !== null) - Number(b.scope !== null)),
    roles: { lead: role(LEAD), review: role(REVIEW) },
    candidates: answers.candidates?.map((c) => c.session) ?? null,
    sessions,
    workstreams: answers.workstreams.map((w) => ({
      id: w.id,
      name: w.name,
      purpose: w.purpose,
      archived: w.state === "archived",
      hiddenFromAgents: w.hiddenFromAgents,
    })),
    needsPlan: planned?.needsPlan ?? false,
    plans,
    card,
    tasks,
    earlier,
    conversation,
    loops,
    moreLoops: board.waitingLoopsMore === true,
    permissions: unanswered(context.requests)
      .map((r) => ({ id: r.id, session: `${r.agent}:${r.sessionId}`, kind: r.kind, title: r.toolName }))
      .filter((r) => open && inRun.has(r.session)),
    taskStates: run ? statesOf(run) : {},
    wakes: answers.wakes && wakes,
    earlierWakes,
    unsent: answers.wakes?.unsent ?? [],
    messaging: answers.messaging,
    turns: run ? (run.turns ?? null) : [],
    unfinished: run ? (run.unfinished ?? null) : { turns: [], more: 0 },
    billingHeld:
      answers.wakes?.billing.flatMap((b) => (b.refuses !== null && agents.has(b.agent) ? [{ agent: b.agent, agentName: b.name, reason: b.refuses }] : [])) ??
      null,
  };
}
