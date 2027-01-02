// The engine's parts, put together one way: src/main.ts runs them, and the team rehearsal (test/team/) runs the same
// ones with test agents. What differs between the two is given in the options; everything else is here. It starts no
// server, timer or process of its own.
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { Agent } from "./agents/types.ts";
import { WAKE_REASONS } from "./api-types.ts";
import { openDb, type Db } from "./db.ts";
import { bringBack } from "./deployment/kept.ts";
import { Development, type DevelopmentDeps } from "./development/development.ts";
import { developmentTool } from "./development/tool.ts";
import { recoverBillingRequests } from "./billing-requests.ts";
import { Engine } from "./engine.ts";
import { sameGrokConversation } from "./grok-recovery.ts";
import { Registry } from "./registry/registry.ts";
import { recordedToolStartup, seedAgents, toolStartupFeed } from "./registry/feed.ts";
import { followTurns, tokensBetween, type TurnMeasurer, TurnRecords, unfinishedCounts } from "./turn-records.ts";
import { ownCalls, TurnChanges } from "./turn-changes.ts";
import { WorkspaceSnapshots } from "./workspace-snapshots.ts";
import { isUnavailable, toolAllowed, type AgentIntegration, type Integrations } from "./messaging/integration.ts";
import { listedTools, offeredTool } from "./messaging/agent-api.ts";
import { advertisedNow, Readiness, readinessOf, readinessView, type ReadinessDeps, type ReadinessSubject } from "./messaging/readiness.ts";
import { BindLimiter, Grants } from "./messaging/grants.ts";
import { AgentAccess, type AccessSubject } from "./messaging/access.ts";
import { AuditLog } from "./messaging/audit.ts";
import { PolicyStore } from "./messaging/policy.ts";
import { type AgentSessionPrincipal, sessionKey } from "./messaging/principal.ts";
import { nativeRoot } from "./native-start.ts";
import { Projects } from "./messaging/projects.ts";
import { directoryId } from "./messaging/project-consent.ts";
import { AgentTools, PROJECT_MEMORY_TOOLS, whoamiTool, type AgentTool, type ToolCall } from "./messaging/agent-tools.ts";
import { getRepliesTool, listSessionsTool, sendMessageTool } from "./messaging/messaging-tools.ts";
import { publishPlanTool } from "./plan-reports.ts";
import { Contact } from "./messaging/contact.ts";
import { blockerRecovery, blockerSaid, TeamBaselines } from "./team-baselines.ts";
import { TeamPlans } from "./team-plans.ts";
import { type DevelopmentSeen, TeamAdoption } from "./team-adoption.ts";
import { TeamAttention } from "./team-attention.ts";
import { TeamAutonomy } from "./team-autonomy.ts";
import { TeamLeadership } from "./team-leadership.ts";
import { teamRunTool } from "./team-autonomy-tools.ts";
import { TeamHandoffs, type TeamHandoffsDeps } from "./team-handoffs.ts";
import { openArbitration, ReviewRounds, standingHold } from "./team-review-rounds.ts";
import { leadersPart, type OvernightFor, teamOvernight } from "./team-overnight.ts";
import { usedUpUntil, type UsageWindow } from "./team-provider-stops.ts";
import { workerDelegations } from "./team-workers.ts";
import { TeamRecipients } from "./team-recipient.ts";
import { TeamCoordination, teamCoordinateTool } from "./team-coordination.ts";
import { ArbiterWakes } from "./team-arbiter-wakes.ts";
import { CoordinatorWakes } from "./team-coordinator-wakes.ts";
import { TEAM_SKILLS_TOOL, teamSkillsTool } from "./team-skills-tools.ts";
import { agentsLeftBehind, freeDiskMb as freeDisk, rememberDesktopOnly, sessionInLedger, TeamRuns } from "./team-runs.ts";
import { TeamWakes } from "./team-wakes.ts";
import { type ChecksSource, runWaits } from "./team-waits.ts";
import { teamShows, teamStands, type TurnLogs } from "./team-work.ts";
import { sessionProject } from "./session-projects.ts";
import { headlessRuns } from "./headless-runs.ts";
import { type ReportFor, stopsNow, teamReport } from "./team-report.ts";
import { findingsOf } from "./team-review-history.ts";
import { type SessionKeys, TEAM_REPORT_TOOL, teamReportTool } from "./team-coordinator.ts";
import { Organizer } from "./organize.ts";
import { organizeTools } from "./organize-tools.ts";
import { WorkClaims } from "./working-claims.ts";
import { callerOf, workingStateTools } from "./working-claims-tools.ts";
import { WorkGuidelines } from "./working-guidelines.ts";
import { guidelinesTool } from "./working-guidelines-tools.ts";
import { ledgerOwners } from "./session-hierarchy.ts";
import { hierarchyRelation } from "./working-reviews.ts";
import { WorkingState } from "./working-state.ts";
import { sessionStanding, Workstreams } from "./workstreams.ts";
import { checkouts } from "./workstream-checkouts.ts";
import { logOnce } from "./log-once.ts";
import { SessionView } from "./messaging/session-view.ts";
import { exchangeBudget, sessionRate } from "./messaging/limiters.ts";
import type { TeamLimits } from "./config.ts";
import { Messenger } from "./messaging/messenger.ts";
import { ensureAgentKey, rotateAgentKey } from "./messaging/agent-key.ts";
import type { createWorkbenchClaudeReads } from "./knowledge/workbench-claude-reads.ts";
import { SessionMemory } from "./knowledge/session-memory.ts";

export interface ComposeOptions {
  /** The ledger's file: opened here, and brought up to date if an earlier version wrote it. */
  ledger: string;
  dataDir: string;
  /** The agents whose logs the engine reads. */
  agents: Agent[];
  /** The agents that take part in messaging, each with the capabilities it has. */
  integrations: (db: Db) => Integrations;
  /** The owner's Claude reads, once the server has started them: a reset or a revocation reaches them too. */
  reads?: () => ReturnType<typeof createWorkbenchClaudeReads> | undefined;
  /** Free memory now, in megabytes: under the limit, a team wake-up waits. Default: the operating system's own reading. */
  freeMemoryMb?: () => number;
  /** The least that is free on the drives of these folders now, in megabytes: under the limit, a team wake-up waits. Default: the operating system's own reading. */
  freeDiskMb?: (folders: readonly string[]) => number | undefined;
  /** The usage windows of an agent's account, as its provider last said (src/team-provider-stops.ts). A hint for when to ask, never an allowance. */
  usage?: (agent: string) => readonly UsageWindow[];
  /** The owner's limits for team wake-ups (src/config.ts). Default: TEAM_DEFAULTS. */
  teamLimits?: TeamLimits;
  /** Where development coordination reads checks from, and how it runs the owner's. Default: GitHub Actions, and a shell. */
  development?: Pick<DevelopmentDeps, "sources" | "run" | "clock">;
  /**
   * Behaviour that is built and stays off until it is independently reviewed (docs/team-reassignment.md). Nothing that
   * starts an engine for an owner passes this: not src/main.ts, not the desktop app, and no setting, file or
   * environment variable is read for it. Only the rehearsal harness does (test/team/harness.ts).
   * `proactiveReassignment`: a run's policy may let its leader hand a task to another session (src/team-handoffs.ts).
   * `handoffProbe`: called at each named step of a handoff, for fault injection.
   */
  qualified?: { proactiveReassignment?: true; handoffProbe?: TeamHandoffsDeps["probe"] };
}

export type EngineParts = ReturnType<typeof composeEngine>;

/** Builds the parts on one ledger. The server takes what it needs of them: `startServer({ ...parts, ... })`. */
export function composeEngine({
  ledger,
  dataDir,
  agents,
  integrations: register,
  reads,
  freeMemoryMb,
  freeDiskMb = freeDisk,
  usage,
  teamLimits,
  development: outside,
  qualified,
}: ComposeOptions) {
  const db = openDb(ledger);
  // After a restoration to a version that had no place for them: what stays comes back before anything is allowed by it.
  try {
    for (const [table, rows] of Object.entries(bringBack(db, dataDir))) console.log(`[deployment] ${rows} kept rows of ${table} are back.`);
  } catch (error) {
    db.close();
    throw error;
  }
  // Under the directory lock, before any integration can dispatch or poll a recovered task.
  recoverBillingRequests(db);
  const engine = new Engine(db, agents);
  const integrations = register(db);
  if (!integrations.checksBilling) throw new Error("The engine requires billing enforcement.");
  // Subordinate agent sessions never take part in messaging: no messaging without the ledger's session owners.
  if (!integrations.checksOwnership) throw new Error("Agent messaging needs the session owners from the ledger.");
  const access = new AgentAccess(db);
  const projects = new Projects(db);
  const policy = new PolicyStore(dataDir);
  // Team runs (docs/team.md): the turn limit and the pauses join messaging's limiters, so a turn is reserved in the
  // transaction that allows a delivery. With no run and nothing paused, ordinary traffic proceeds without a turn debit.
  const verified = checkouts({ projects, identify: (path) => directoryId(path, !db.isTransaction) });
  const teamRuns = new TeamRuns(db, {
    integrations,
    checkout: verified.verify,
    scopeIdentity: (project) => nativeRoot(projects, project),
    settings: (project) => workClaims.settings(project),
    replyPending: (ref) => workClaims.replyPending(ref),
    // What follows from the owner's acts on a run, in the same transaction: offers, and the reviews a change ends.
    reviewerChanged: (change) => workClaims.reviewerChanged(change),
    agentChanged: (change) => workClaims.agentChanged(change),
    settle: () => workClaims.settleNow(),
    acted: () => workClaims.runActed(),
    approved: (task) => workClaims.taskApproved(task),
    counted: (run) => coordinatorWakes.raise(run),
    turnsLeft: (project, except) => coordinatorWakes.raiseProject(project, undefined, except),
    // A leader whose client isn't given propose_plan could never plan: it isn't given a run that needs one.
    offered: (agent, tool) => offered(agent, tool),
    agents: () => [...new Set([...agents, ...integrations.all()].map((a) => a.id))],
    planRefused: (run) => workClaims.planRefused(run),
    onChange: () => engine.emit("change"),
  });
  // One store of folder snapshots for the turns' own measurements and for Team's looks before and after them.
  const snapshots = new WorkspaceSnapshots(dataDir);
  const teamBaselines = new TeamBaselines(db, {
    snapshots,
    // The folder its client has it in now. The one its log named last is in the ledger.
    folderNow(session) {
      const split = session.indexOf(":");
      return integrations.get(session.slice(0, split))?.sessions?.folderNow?.(session.slice(split + 1));
    },
    placeNow: (folder) => projects.onlyPlace(folder),
    left: (session) => teamWakes.left(session),
    teamOn: (project) =>
      project === undefined ? workClaims.teamAnywhere() : workClaims.settings(project).mode !== "off" && workClaims.settings(project).team !== "off",
    onChange: () => engine.emit("change"),
  });
  // Everything handed over to a session in a project with Team on waits for a look at its folder.
  integrations.beforeHandoff = (agent, sessionId) => teamBaselines.beforeHandoff(`${agent}:${sessionId}`);
  // What an agent was is written down when it registers: one that only the desktop app shows stays untold to a
  // browser once it is released, and once the engine has started again without it.
  const desktopOnly = rememberDesktopOnly(db);
  integrations.registered = (integration) => void (integration.workbench?.desktopOnly === true && desktopOnly(integration.id));
  for (const integration of integrations.all()) integrations.registered(integration);
  const messenger = new Messenger(db, integrations, {
    projects,
    access,
    policy: () => policy.get(),
    limiters: (ledger, exchanges) => [exchangeBudget(exchanges), sessionRate(ledger), teamRuns.limiter],
    // What a message to a blocked worker is recorded as goes by the ledger at that moment (src/working-claims.ts).
    writing: () => workClaims.teamWriting(),
  });
  // Tool readiness (src/messaging/readiness.ts): what relays report at startup, joined when asked with the declared
  // tools, the live grants and the access record. It is shown to the owner, to a session about itself and to a
  // session the owner designated to offer work. Nothing reads it to allow or refuse a call. A team wake-up waits for a
  // session whose client is known not to have listed the tools.
  const readiness = new Readiness();
  const readinessDeps: ReadinessDeps = {
    integrations,
    get grants() {
      return grants;
    },
    access,
    readiness,
    // The registry is opened further down; this runs only when the owner's view is read.
    recorded: (integration) => recordedToolStartup(registry, integration),
    catalog: (integration) =>
      // The server adds the private memory transport to this same object once it starts: its tools stay out of every other list.
      listedTools(tools, integrations, integration, (messaging as { memoryIntegration?: AgentIntegration }).memoryIntegration).map((t) => ({
        ...t,
        requiredTrust: (tools.get(t.name) as AgentTool).requiredTrust,
      })),
  };
  const toolDeps = {
    messenger,
    view: new SessionView(integrations, projects, access),
    integrations,
    policy: () => policy.get(),
    readiness: (sessions: ReadinessSubject[]) => readinessOf(readinessDeps, sessions),
    // A session that could offer a task now: the designated write's own checks, read for this very call. A plain
    // read: listing sessions records no sighting of the Leader and settles nothing.
    seesPeerReadiness: (call: ToolCall) => workClaims.couldAct(callerOf(call), "offer"),
  };
  const tools = new AgentTools()
    .register(whoamiTool)
    .register(listSessionsTool(toolDeps))
    .register(sendMessageTool(toolDeps))
    .register(getRepliesTool(toolDeps))
    .register(publishPlanTool(db, () => engine.emit("change")));
  // Shared Working State: agents claim tasks in their own project, under the owner's per-project setting
  // (docs/working-state-claiming.md). The server's owner routes use the same instances, so an owner edit and its
  // effects on claims commit together.
  const workingState = new WorkingState(db);
  // Uncached: a decision reads the project boundary as it is now. The claims and the guidelines place a session with
  // this one function, so both see the same project for it.
  const projectOf = (workspace: string | null) => (workspace ? (projects.placeUncached(workspace)?.project?.id ?? null) : null);
  const hierarchy = hierarchyRelation(ledgerOwners(db, agents));
  // A session as its integration sees it now. A check that couldn't be made now is reported as that, not as a verdict.
  const sessionNow = async (principal: AgentSessionPrincipal, integration: string) => {
    const sessions = integrations.get(integration)?.sessions;
    const eligible = sessions ? await sessions.eligibility(principal.sessionId) : null;
    if (eligible?.ok) return { workspace: eligible.session.workspace };
    return isUnavailable(eligible) ? { unavailable: true as const } : null;
  };
  // Team plans (docs/team.md): a run's leader proposes with propose_plan, inside the claims' agent write; the owner's
  // approval creates the workstream and the tasks through the owner's own paths, in one transaction.
  // Whether a call of an agent's sessions to a tool would be let through, by the dispatcher's own reading of the tools
  // its integration declares.
  const offered = (agent: string, tool: string) => offeredTool(tools, integrations.get(agent), integrations.get(agent), tool);
  const teamPlans = new TeamPlans(db, {
    state: workingState,
    runs: teamRuns,
    workstreams: {
      ownerWithin: (at, by) => workstreams.ownerWithin(at, by),
      createRefusal: (project, name) => workstreams.createRefusal(project, name),
    },
    settings: (project) => workClaims.settings(project),
    access: (principal, integration) => access.check(principal, integration).ok,
    sessionNow,
    workFolder: async (session, listed) => {
      const blocker = await teamBaselines.suitability(session, listed ? [listed] : []);
      return blocker && `Team couldn't look at its folder, so no task would be offered to it there: ${blockerSaid(blocker)} ${blockerRecovery(blocker)}`;
    },
    // What the card says of a named session comes from the checks its calls get: the claim's and the review's own rules,
    // and the dispatcher's reading of the tools its agent's integration declares.
    review: () => workClaims.planReview(),
    offered,
    delegate: (task, scope, folder, at, component) => workClaims.delegateWithin(task, scope, folder, at, component),
    decided: (decision) => workClaims.planDecided(decision),
    shown: (shown) => workClaims.workstreamShown(shown),
    proposed: (run, at) => coordinatorWakes.raise(run, at),
    organized: (workstream) => organizer.wordsOf(workstream),
    onChange: () => engine.emit("change"),
  });
  // Reading the agents' logs to their end, for completion by a project's rule. Set by watchTurns: until the turns are
  // recorded no history is current, and nothing completes by the rule.
  const turnLogs: { now?: TurnLogs } = {};
  // What a wait on a CI check is told by development coordination (docs/team-recovery.md). Set where that is composed,
  // further down: until then nothing is seen of any check.
  const checksSeen: { by?: ChecksSource } = {};
  // Team wake-ups (docs/team.md): Agent Connector's own short notices that tell a session to call list_tasks. The
  // messenger's sender for them is taken here, once, and held by this module alone. main.ts runs their pass on a timer.
  const teamWakes = new TeamWakes(db, {
    checkout: verified.verify,
    runs: teamRuns,
    integrations,
    access,
    projectNow: (folder) => projects.onlyProject(folder),
    leadsTo: (folder) => projects.leadsTo(folder),
    send: messenger.engineSender("team-wakes"),
    settings: (project) => workClaims.settings(project),
    readiness: (sessions) => readinessOf(readinessDeps, sessions),
    freeMemoryMb,
    // What a turn writes to: the ledger, the temporary folder and its project.
    freeDiskMb: (project) => freeDiskMb([dataDir, tmpdir(), ...(project ? [project] : [])]),
    unseen: (session) => teamBaselines.unseen(session),
    looksAnew: (session) => teamBaselines.looksAnew(session),
    ...(usage && { resets: (agent, at) => usedUpUntil(usage(agent), at) }),
    ...(teamLimits && { limits: () => teamLimits }),
    onChange: () => engine.emit("change"),
  });
  // Waking the project's coordinator, on the turns of a run whose owner said so (docs/team-autonomy.md). Off for every
  // run until then. The coordination service is made further down and only asked when something happens.
  const coordinatorWakes = new CoordinatorWakes(db, {
    coordination: {
      askable: (project, workstream, at) => teamCoordination.askable(project, workstream, at),
      decidesPlan: (run, plan, at) => teamCoordination.decidesPlan(run, plan, at),
      couldFund: (run, at) => teamCoordination.couldFund(run, at),
    },
    wakes: teamWakes,
  });
  // Waking an arbiter a run's leader asked, in the same way and off in the same way. The review rounds and the policies
  // are made further down and only asked when something happens.
  const arbiterWakes = new ArbiterWakes(db, {
    rounds: { waits: (id, at) => reviewRounds.waits(id, at) },
    autonomy: { leaderRounds: (run, at) => teamAutonomy.leaderRounds(run, at) },
    wakes: teamWakes,
  });
  // Every reason a wake-up can have is decided by the module that raises it: whether it still stands, and whether a
  // list_tasks answer showed it.
  const [stands, shows] = [
    {
      ...teamStands(
        db,
        (run, task) => workClaims.owes(run, task),
        (run, task) => workClaims.leaderBlind(run, task),
      ),
      ...coordinatorWakes.stands,
      ...arbiterWakes.stands,
    },
    { ...teamShows(db), ...coordinatorWakes.shows, ...arbiterWakes.shows },
  ];
  for (const reason of WAKE_REASONS) {
    teamWakes.stands.register(reason, stands[reason]);
    teamWakes.shows.register(reason, shows[reason]);
  }
  const openNow = (session: string) => {
    const split = session.indexOf(":");
    return integrations.get(session.slice(0, split))?.sessions?.openNow?.(session.slice(split + 1));
  };
  const sessionsListed = async () => {
    const listed = [];
    for (const integration of integrations.all()) {
      try {
        for (const s of (await integration.sessions?.list?.()) ?? []) if (s.agent === integration.id) listed.push(s);
      } catch {}
    }
    return listed;
  };
  const workClaims = new WorkClaims(db, workingState, {
    organization: {
      answer: (caller, project, args, at) => organizer.answer(caller, project, args, at),
      again: (caller, project, args) => organizer.again(caller, project, args),
      replaced: (project, at) => organizer.replaced(project, at),
    },
    scopeIdentity: (project) => nativeRoot(projects, project),
    scopeProject: (folder) => (folder ? (projects.contactPlacement(folder)?.project?.id ?? null) : null),
    access,
    projectOf,
    projectNow: (workspace) => projects.onlyProject(workspace),
    // For the owner's approval of a request, or designation of a session.
    sessionNow,
    // The one look a designation can make inside its write: whether the session's own source finds it open now. A
    // source with no reading that doesn't wait answers nothing, and that is not taken as open.
    openNow,
    // For the owner's picker of sessions to designate: what each integration's session source lists now, as the
    // session view reads it for list_sessions (src/messaging/session-view.ts). Those sources are guarded, so no
    // subordinate session is listed. An integration that can't list now offers none; designate checks the one chosen.
    sessionsListed,
    // For a leader's offer: messaging's own contact rules, read from messaging's records. Nothing is sent or approved.
    contact: new Contact({
      integrations,
      records: { projects, access, exchanges: messenger.exchanges, journal: messenger.journal },
      policy: () => policy.get(),
    }),
    // For a review: whether the reviewer owns, or works for, a session that held the task, as the ledger's session
    // hierarchy records it now. The same record messaging reads (src/messaging/integrations/index.ts).
    related: (a, b) => (sameGrokConversation(a, b) ? "related" : hierarchy(a, b)),
    // For a plan's card: the grants a session's next call would be decided under. Read when a card is asked for.
    connections: (session) => grants.held(session),
    team: teamRuns,
    plans: teamPlans,
    teamWork: {
      completed: (task, from, at) => teamRuns.taskCompleted(task, from, at),
      causes: teamWakes,
      logs: () => turnLogs.now,
      folders: teamBaselines,
      ownCalls: (session, turnAt, endAt) => ownCalls(db, engine, session, turnAt, endAt),
      offered,
      // Review rounds a run's leader manages: read from the run's policy as it actually stands when a verdict is given.
      leaderRounds: (run, now) => teamAutonomy.leaderRounds(run, now),
      unattended: (run, now) => teamAutonomy.standing(run, now) !== null,
      // Where a channel can tell "can't be read now" from "not known", that read: the first is asked again, the second didn't arrive.
      reply: (agent, session, id) => {
        const replies = integrations.get(agent)?.replies;
        return (replies?.read ? replies.read(session, id) : replies?.status(session, id))?.state;
      },
      heard: (to, only) => messenger.follow(Date.now(), to, only),
      checks: () => checksSeen.by,
      failed: (error) => logOnce("team:work", "[team] couldn't do a run's next step: tried again at the next housekeeping pass", error),
    },
    onChange: () => engine.emit("change"),
  });
  // What is sent for the owner is an answer to what a blocked worker waits for, whichever way it went.
  integrations.replying = (agent, sessionId) => workClaims.replying(`${agent}:${sessionId}`);
  // A turn reserved by an engine that stopped before its handoff was recorded is settled from the journal.
  teamRuns.reconcile();
  // A wake-up an earlier engine left in the middle of its send is recorded as uncertain now, and is never sent again.
  teamWakes.reconcile();
  // Guidelines: the owner's advice to the agents in a project (docs/working-state-teams.md §8). A store of its own:
  // the claims never read it, and list_tasks is given only a version number to show.
  const workGuidelines = new WorkGuidelines(db, { access, projectOf, onChange: () => engine.emit("change") });
  projects.onUnregister = (project) => {
    workClaims.suspendProject(project);
    queueMicrotask(() => engine.emit("change"));
  };
  // The caller's own list_tasks read answers its wake-ups: only that tool is watched, and its answer is untouched.
  // Its advice depends on what the projects have on, so that is read anew each time.
  for (const tool of workingStateTools(
    workClaims,
    workGuidelines,
    {
      takes: (caller) => organizer.takes(caller),
      asks: (caller) => organizer.asks(caller),
    },
    (agent) => !!offered(agent, TEAM_SKILLS_TOOL),
    (agent) => !!offered(agent, TEAM_REPORT_TOOL),
    { asks: (caller) => development.asks(caller) },
    // What a session decides as coordinator only where it holds that role for the project now, by the tool's own check.
    (caller, project, leads) =>
      coordinatorWakes.waits(project, sessionKey(caller.principal), {
        coordinates: workClaims.directs(caller)?.project === project,
        leads: leads && { id: leads.id, leader: leads.designation },
      }),
    (caller, project, leads) => arbiterWakes.waits(project, sessionKey(caller.principal), leads && { id: leads.id, leader: leads.designation }),
  ))
    tools.register(
      tool.name === "list_tasks" ? Object.defineProperty(teamWakes.watching(tool), "guidance", { get: () => tool.guidance, enumerable: true }) : tool,
    );
  tools.register(guidelinesTool(workGuidelines));
  // Agent Connector's own default advice by role in a team run. In no list while no project has Team on.
  tools.register(teamSkillsTool(() => workClaims.teamAnywhere()));
  const sessionMemory = new SessionMemory(
    db,
    () => engine.emit("change"),
    () =>
      integrations.all().flatMap((i) => {
        if (!i.projectTrust || !i.identity?.acceptsSessionBinding || !i.sessions || !PROJECT_MEMORY_TOOLS.every((name) => toolAllowed(i, name))) return [];
        const { profile, recipient } = i.projectTrust;
        return [{ agent: i.id, name: i.name ?? i.id, profile, recipient }];
      }),
  );
  for (const tool of sessionMemory.tools()) tools.register(tool);
  // Workstreams: the owner's organization of tasks and top sessions in the Workbench
  // (docs/workbench-workstreams-and-board-transition.md). A store of its own, for display: no tool is registered for it,
  // and nothing that authorizes, bills, messages or claims reads it. A project id is checked by strict resolution, and
  // a session's standing is the ledger's session hierarchy, read at each write. A checkout is verified with the same
  // strict placement and the folder identities project consent uses: a volume is qualified outside a write only.
  const standing = sessionStanding(db, ledgerOwners(db, agents), integrations);
  const workstreams = new Workstreams(db, { projects, sessions: standing, checkouts: verified, onChange: () => engine.emit("change") });
  // Session organization (docs/adr/0008-session-organization.md): automatic places in those workstreams, for display.
  // Agents reach it through two tools, inside the claims' agent write. Nothing above reads a place to decide anything.
  const organizer = new Organizer(db, {
    integrations,
    state: workingState,
    workstreams,
    claims: () => workClaims,
    access,
    shownIn: (folder) => sessionProject(projects, folder),
    registered: () => JSON.stringify(projects.registered().map((r) => r.root)),
    onlyProject: (folder) => projects.onlyProject(folder),
    standing,
    checkouts: verified,
    offered,
    onChange: () => engine.emit("change"),
  });
  for (const tool of organizeTools(workClaims, organizer)) tools.register(tool);
  // Team autonomy (docs/team-autonomy.md): what the owner allowed a run's leader and the engine to do without asking.
  // With no policy written it reads one row and does nothing, and its tool is in no list.
  const namedOnly = (session: string) => {
    const split = session.indexOf(":");
    return {
      kind: "agent-session" as const,
      agent: session.slice(0, split),
      sessionId: session.slice(split + 1),
      workspace: null,
      evidence: [],
      trust: "routing" as const,
    };
  };
  // Its integration's own verdict on whether the session is there. "Couldn't tell now" is no verdict: nobody is
  // replaced on it, and nobody is named on it.
  const presence = async (session: string) => {
    const principal = namedOnly(session);
    if (!access.check(principal, principal.agent).ok) return "gone" as const;
    const sessions = integrations.get(principal.agent)?.sessions;
    if (!sessions) return "unknown" as const;
    try {
      const eligible = await sessions.eligibility(principal.sessionId);
      return eligible.ok ? ("here" as const) : isUnavailable(eligible) ? ("unknown" as const) : ("gone" as const);
    } catch {
      return "unknown" as const;
    }
  };
  // Who could lead a run (docs/team-autonomy.md, "Who can lead"): one list of requirements for every agent, read from
  // what the engine already knows of a session. It reads only. A session's tools are met on what its own client
  // reported (readiness), and the Capability Registry's record of its agent's clients makes nobody eligible.
  const teamLeadership = new TeamLeadership(db, {
    claims: workClaims,
    access: (session) => access.check(namedOnly(session), namedOnly(session).agent).ok,
    presence,
    offered,
    readiness: (sessions) => readinessOf(readinessDeps, sessions),
    // The same evidence of one session's tool list at this very moment, for the write that hands a run on.
    advertised: (session) => {
      const { agent, sessionId } = namedOnly(session);
      return advertisedNow(readinessDeps, { agent, sessionId, workspace: null, listed: true });
    },
    recorded: (agent) => recordedToolStartup(registry, agent),
    // Who arbitrates, or arbitrated, a dispute over a run's work never leads it (ADR 0011, decisions 2 and 4): read
    // from the arbitrations' own record, whatever became of each.
    arbitrates: (run, session) => !!db.prepare("SELECT 1 FROM team_arbitrations WHERE run = ? AND session = ? LIMIT 1").get(run, session),
  });
  const teamAutonomy = new TeamAutonomy(db, {
    runs: teamRuns,
    claims: workClaims,
    leadership: teamLeadership,
    wakes: teamWakes,
    presence,
    // A failure to look up changes nothing: the write then reads nothing fresh of the session, and names nobody on it.
    lookAgain: async (session) => {
      const split = session.indexOf(":");
      await integrations
        .get(session.slice(0, split))
        ?.sessions?.lookAgain?.(session.slice(split + 1))
        .catch(() => {});
    },
    provider: (agent) => integrations.get(agent)?.billing?.provider ?? agent,
    reviews: (agent) => !!offered(agent, "review_task"),
    stop: (session) => teamWakes.providerStop(session),
    inTurn: (session) => teamWakes.inTurn(session, Date.now()),
    working: (session) => teamWakes.working(session),
    wrote: (run, at) => {
      coordinatorWakes.raise(run, at);
      arbiterWakes.raise(run, at);
    },
    qualified: { reassignment: qualified?.proactiveReassignment === true },
    reassigned: (run) => teamHandoffs.of(run),
    onChange: () => engine.emit("change"),
  });
  // Proactive reassignment (docs/team-reassignment.md): OFF. `qualified` is false in every engine an owner starts, and
  // then this refuses every call, its actions are in no tool, and no policy can say its term.
  const teamHandoffs = new TeamHandoffs(db, {
    qualified: qualified?.proactiveReassignment === true,
    autonomy: teamAutonomy,
    runs: teamRuns,
    claims: workClaims,
    wakes: teamWakes,
    logs: () => turnLogs.now,
    presence,
    openNow,
    probe: qualified?.handoffProbe,
    onChange: () => engine.emit("change"),
  });
  // What a workstream's leader asks the project's coordinator (src/team-attention.ts). The coordination service is
  // made further down and only asked when a leader calls.
  const teamAttention = new TeamAttention(db, {
    coordination: { attending: (project, workstream, at) => teamCoordination.attending(project, workstream, at) },
    runs: teamRuns,
    claims: workClaims,
    asked: (request) => coordinatorWakes.raise(request.run, request.created_at),
    willWake: (run, at) => coordinatorWakes.willWake(run, at),
    onChange: () => engine.emit("change"),
  });
  // Review rounds a run's leader manages, and arbitration (docs/team-review-rounds.md): off for every run whose policy
  // doesn't say a number for them, and then two change requests in a row wait for the owner as before.
  const reviewRounds = new ReviewRounds(db, {
    claims: workClaims,
    autonomy: teamAutonomy,
    runs: teamRuns,
    wakes: arbiterWakes,
    onChange: () => engine.emit("change"),
  });
  // What a run's leader finds under way outside its run, and adopts where the run's policy says so
  // (docs/team-adoption.md). What it reads of branches is set where development coordination is composed, below.
  const branchesSeen: { by?: DevelopmentSeen } = {};
  const teamAdoption = new TeamAdoption(db, {
    autonomy: teamAutonomy,
    runs: teamRuns,
    claims: workClaims,
    development: () => branchesSeen.by,
    onChange: () => engine.emit("change"),
  });
  tools.register(
    teamWakes.watching(
      teamRunTool(teamAutonomy, {
        rounds: reviewRounds,
        attention: teamAttention,
        adoption: teamAdoption,
        sessions: () => teamAutonomy.headless,
        handoffs: teamHandoffs,
        // The check is put together further down, and read only when a leader asks for its run's status.
        unattended: async (run) => {
          const check = await overnight(run);
          return check && leadersPart(check);
        },
      }),
      // One action's answer: a leader's status, or what an arbiter is asked to rule on.
      (out) => coordinatorWakes.readByLeader(out) ?? arbiterWakes.readByArbiter(out),
    ),
  );
  // Development coordination (docs/adr/0010-development-coordination.md): which branches meet, CI, integrations. It reads
  // tasks, claims and roles, and decides none of them. main.ts runs its pass on a timer.
  const development = new Development(db, {
    dataDir,
    access,
    projectOf,
    taskNeeds: (task) => workingState.task(task)?.dependencies ?? [],
    reaches: (designation, task) => workClaims.reaches(designation, task),
    send: messenger.engineSender("development"),
    engine: randomUUID(),
    onChange: () => engine.emit("change"),
    ...outside,
  });
  tools.register(
    developmentTool(
      development,
      ({ principal }, why) => new AuditLog(db).record(principal, "development", null, "refused", why),
      (caller, project) => workClaims.anonymousTo(caller, project),
    ),
  );
  // Team reads five things of it for a holder's wait on a CI check, each as its last look left it, and writes none.
  checksSeen.by = {
    wakes: (project) => development.projects.wakes(project),
    retargeted: (project) => development.branches.retargeted(project),
    branches: (project) => development.branches.rows(project),
    found: (project, commit, branch) => development.ci.found(project, commit, branch),
    untold: (project, commit, branch, session, since) => development.ci.untold(project, commit, branch, session, since),
  };
  // A run's leader is told of branches only where the owner lets agents take part in development coordination, as its
  // own tool tells them. No result counts after another target was chosen until somebody looked, and none of a source
  // the owner turned off.
  branchesSeen.by = (project) =>
    development.projects.of(project).mode !== "coordinate"
      ? null
      : {
          branches: development.branches.rows(project),
          // A branch's checks are the runs that were for that branch. Where a run of the commit says no branch, whose
          // it was can't be told, and nothing is said of the branch's checks (as for a wait: CiMonitor.found).
          checks: (commit, branch) => {
            const found = development.branches.retargeted(project) ? null : development.ci.found(project, commit, branch);
            const checks = found?.read && !found.unattributed ? found.checks : null;
            return checks && { state: checks.state, passed: checks.passed, failed: checks.failed, pending: checks.pending };
          },
        };
  // Who an owner's message from the Team page is for (docs/team-conversation.md): what the page is told of each
  // session it could write to, and the same reading asked again when a message arrives and before it is handed over.
  const teamRecipients = new TeamRecipients(db, {
    projectOf,
    access: (principal, integration) => access.check(principal, integration).ok,
    listed: sessionsListed,
    openNow,
    registration: (agent) => integrations.registration(agent),
    identity: (project) => nativeRoot(projects, project),
    placement: (session) => workstreams.placementMark(session),
  });
  // For taking a session's key out of a goal, a title or a plan a coordinator is shown: every agent's, as the ledger
  // knows its sessions. An agent that was registered once and isn't now still has its records, so the ledger's own
  // names count too.
  const sessionKeys: SessionKeys = {
    agents: () => [...new Set([...[...agents, ...integrations.all()].map((a) => a.id), ...agentsLeftBehind(db, () => false)])],
    known: sessionInLedger(db),
  };
  // The project coordinator's authority (docs/adr/0012-project-coordinator-and-team-conversation.md): what the owner
  // allowed one designated session to decide across a project's workstreams. With no authority written it reads and
  // does nothing, and its tool is in no list until an owner designates a coordinator that may direct.
  const teamCoordination = new TeamCoordination(db, {
    claims: workClaims,
    runs: teamRuns,
    plans: teamPlans,
    state: workingState,
    workstreams,
    identity: (project) => nativeRoot(projects, project),
    leadership: (target, session) => teamLeadership.eligibility(target, session),
    granted: (project, at) => coordinatorWakes.raiseProject(project, at),
    answered: (request) => coordinatorWakes.answered(request, request.settled_at ?? undefined),
    wakeups: (project, at) => coordinatorWakes.report(project, at),
    sessions: sessionKeys,
    onChange: () => engine.emit("change"),
  });
  const coordinateTool = teamCoordinateTool(teamCoordination, (caller) => {
    const who = workClaims.directs(caller);
    const coordination = who && coordinatorWakes.waits(who.project, who.session, { coordinates: true, leads: null });
    return coordination ? { project: who.project, coordination } : null;
  });
  tools.register(teamWakes.watching(coordinateTool, (out) => coordinatorWakes.readByCoordinator(out)));
  /**
   * The readiness check for leaving a run unattended (docs/team-overnight.md): one read, put together from each
   * part's own reader. It writes nothing and allows nothing. `reader` says whose sessions may be named.
   */
  const overnight = (run: string, reader: OvernightFor = {}) =>
    teamOvernight(
      {
        run: (id) => teamRuns.run(id),
        workstream: (id) => {
          const led = teamLeadership.targetOf(id);
          return led?.scope ? { id: led.scope, name: teamPlans.workstreams(led.project).find((w) => w.id === led.scope)?.name ?? null } : null;
        },
        pausedAll: () => teamRuns.pausedAll().paused,
        equipped: async (id, session, known) => {
          const led = teamLeadership.targetOf(id);
          return led && teamLeadership.equipped(led, session, known);
        },
        tasks: (id) => workClaims.runTasks(id),
        planWaits: (id) => !!teamPlans.waitingFor(id),
        autonomy: teamAutonomy,
        hold: (task) => standingHold(db, task),
        arbitration: (task) => openArbitration(db, task),
        arbiters: (id, task) => reviewRounds.arbiters(id, task),
        arbiterWakesLeft: (id, now) => arbiterWakes.room(id, now).left,
        delegations: (id, now) => workerDelegations(db, id, now),
        claimsAsk: (project) => workClaims.claimsAsk(project),
        waits: (id, now) => runWaits(db, id, now),
        development: (project) => development.projects.of(project),
        wakes: (id) => teamWakes.list({ run: id }),
        presence,
        readiness: (sessions) => readinessOf(readinessDeps, sessions),
        coordination: (project) => teamCoordination.view(project),
        asking: (id) => teamAttention.of(id),
        messaging: () => policy.get().enabled,
        stop: (session) => teamWakes.providerStop(session),
        usage,
        clock: () => Date.now(),
      },
      run,
      reader,
    );
  const grants = new Grants();
  const bindLimiter = new BindLimiter();
  // Expired grants and empty rate windows go on a timer (main.ts runs it), not only when presented again.
  const sweep = async () => {
    grants.sweep();
    readiness.sweep();
    bindLimiter.sweep();
    // A claim that lapses in this pass, or an offer that expires, can leave its session room for a run's next task:
    // how it is listed and its folders are read first, so the pass's own transaction offers it.
    await workClaims.readDue();
    workClaims.sweep();
    teamRuns.reconcile();
    workGuidelines.sweep();
    // What a leader asked the coordinator under an authority whose time has passed is over (src/team-attention.ts).
    teamAttention.sweep();
    // And a request to an arbiter whose time has passed, whether or not anybody calls (src/team-review-rounds.ts).
    reviewRounds.sweep();
    try {
      organizer.tick();
    } catch (error) {
      // Where sessions are listed is never worth the rest of the pass. It is tried again at the next one.
      logOnce("organize:tick", "[organize] couldn't look at the projects' sessions: tried again at the next housekeeping pass", error);
    }
    // A reservation holds only while its session could still claim: each pass reads that from the integrations.
    const swept = await workClaims.sweepOffers();
    // After everything due was settled: what the owner allowed beforehand for what now waits (src/team-autonomy.ts).
    await teamAutonomy.pass();
    return swept;
  };
  let agentKey = ensureAgentKey(dataDir);
  const messaging = {
    policy,
    readiness,
    // Each agent's furthest startup phase, summarised in the Capability Registry. Information only: nothing that
    // decides a bind or a call reads it, and no session is named there.
    readinessReported: (integration: string) => toolStartups.note(integration, readiness.furthest(integration)),
    readinessView: () => readinessView(readinessDeps),
    grants,
    access,
    bindLimiter,
    projects,
    tools,
    messenger,
    agentKey: () => agentKey,
    // "Reset agent access": a new agent key, and every grant ends; relays then can't bind with the old key.
    resetAgentKey: () => {
      agentKey = rotateAgentKey(dataDir);
      grants.revokeAll();
      readiness.clear();
      reads?.()?.admission.reset();
      reads?.()?.claudeReadPilot.close();
    },
    onAccessRevoked: (subject: AccessSubject) => {
      readiness.revoke(subject);
      reads?.()?.admission.revokeSubject(subject);
      reads?.()?.claudeReadPilot.revokeSubject(subject);
      // The revocation ended the subject's task claims in storage; the board shows it.
      engine.emit("change");
    },
  };
  // The Provider Capability Registry (docs/provider-capability-registry.md): information only. A failure here never
  // stops a quota reading from being shown.
  const registry = new Registry(db);
  try {
    seedAgents(registry, agents);
  } catch (error) {
    console.error("[registry]", error);
  }
  const toolStartups = toolStartupFeed(registry);
  /** Headless runs (docs/team-headless-runs.md): which sessions a command ran by itself, where they belong and how each ended. */
  const headless = (project?: string | null, visible: (session: string) => boolean = () => true, stretch?: { since: number }) =>
    headlessRuns(
      db,
      {
        headless: (agent, client) => agents.find((a) => a.id === agent)?.headless?.(client) ?? false,
        projectOf: (cwd) => sessionProject(projects, cwd),
        // Every session's place, not the page of them the owner's view lists: an old run keeps its workstream.
        // Whoever reads: where a session is placed doesn't depend on who is told of the session.
        workstreams: (at) => organizer.placed(at),
      },
      project,
      // One stretch of time is read whole, every session written to in it: a count is never of a page.
      ...(stretch ? [Number.POSITIVE_INFINITY, stretch.since] : []),
    );
  /**
   * The consolidated report (docs/team-report.md): what a project's runs did over the last hours, across its
   * workstreams. `reader` says who it is put together for: a browser's sessions, or an agent. `stops`: what the
   * unattended check says stops each open run now, for the owner.
   */
  const reportOf = (project: string, hours?: number, reader: ReportFor = {}, stops?: Awaited<ReturnType<typeof stopsNow>>) =>
    teamReport(
      db,
      {
        // Every run the project ever had: the report takes the ones of its stretch and of its reader itself, so
        // no page of a listing stands between a run that belongs and its reader.
        runs: (at) => teamRuns.list(at, -1),
        record: (run) => teamRuns.record(run),
        tasks: (run) => workClaims.runTasks(run),
        project: (task) => workingState.task(task)?.project ?? null,
        autonomy: (run) => teamAutonomy.view(run),
        acts: (run, from, to) => teamAutonomy.actsIn(run, from, to),
        headless: (at, since) => {
          const runs = headless(at, reader.visible, { since });
          return { ...runs, runs: runs.runs.filter((r) => reader.visible?.(r.session) ?? true) };
        },
        dependencies: (task) => workingState.task(task)?.dependencies ?? [],
        // By the checks a run's leader is shown a completion by: the confirmation still stands, and was made in this run.
        doneBy: (task, run) => workClaims.doneBy(run, task),
        findings: (task) => findingsOf(db, task, workClaims.verdicts(task)),
        unfinished: (sessions, from, to) => unfinishedCounts(db, sessions, from, to),
        tokens: (sessions, from, to) => tokensBetween(db, sessions, from, to),
        // A run that started since the check was read has no answer in it, which isn't that nothing stops it.
        ...(stops && { stops: (run) => stops.get(run) ?? null }),
        clock: () => Date.now(),
      },
      project,
      hours,
      reader,
    );
  const report = async (project: string, hours?: number, reader: ReportFor = {}) =>
    reportOf(project, hours, reader, reader.agents ? undefined : await stopsNow(teamRuns.list(project, -1), (run) => overnight(run, reader)));
  // The project coordinator's read of it (docs/team-coordinator.md). In no list until an owner designates one.
  tools.register(
    teamReportTool({
      any: () => workClaims.teamAnywhere() && workClaims.grantedAnywhere("coordinate"),
      coordinates: (caller) => workClaims.coordinates(caller),
      // An agent's read: no run of a workstream the owner hides from agents.
      report: (project, hours) => reportOf(project, hours, { agents: true }),
      sessions: sessionKeys,
    }),
  );
  return {
    db,
    engine,
    integrations,
    access,
    projects,
    messenger,
    tools,
    workingState,
    workClaims,
    teamRuns,
    teamPlans,
    teamWakes,
    teamAutonomy,
    teamHandoffs,
    teamLeadership,
    teamRecipients,
    teamCoordination,
    coordinatorWakes,
    arbiterWakes,
    turnLogs,
    snapshots,
    teamBaselines,
    workGuidelines,
    sessionMemory,
    workstreams,
    organizer,
    headless,
    report,
    overnight,
    development,
    messaging,
    registry,
    /** The housekeeping pass: call it every GRANT_SWEEP_MS. */
    sweep,
  };
}

/**
 * Each turn, saved at its start and closed with how it ended (turn-records.ts), and what each live turn changes
 * in its workspace (snapshots before and after), measured as it always was. A turn whose process or thread is
 * gone, with no end in its log, is closed soon after (never on a timer's guess), and its files measured then.
 *
 * Completion by a project's rule (src/team-work.ts) reads the same records: it has the logs read to their end here,
 * and is tried again when a turn it waits for ends or is measured.
 *
 * Call it before the first read of the logs. `reconcile` is the pass for turns whose process is gone.
 */
export function watchTurns({
  db,
  engine,
  integrations,
  turnLogs,
  workClaims,
  snapshots,
  teamBaselines,
  teamWakes,
}: Pick<EngineParts, "db" | "engine" | "integrations" | "turnLogs" | "workClaims" | "snapshots" | "teamBaselines" | "teamWakes">) {
  const turnRecords = new TurnRecords(db, {
    async evidence(session, turnAt, readAt) {
      const split = session.indexOf(":");
      const found = (await integrations.get(session.slice(0, split))?.turnEvidence?.(session.slice(split + 1), turnAt, readAt)) ?? "unknown";
      teamWakes.heard(session, turnAt, found);
      return found;
    },
    answered: (agent, parser) => engine.agent(agent)?.lastAnswer?.(parser),
    measured: teamBaselines.goneOnWith(),
    report: (error) => logOnce("turns:record", "[turns] couldn't record a turn mark: kept, and tried again", error),
  });
  const turnChanges = new TurnChanges(db, engine, snapshots);
  // The turn's own measurement is over first, so Team still has the turn when it is asked.
  turnChanges.earlier = (record, folder) => teamBaselines.stateBefore(record, folder);
  turnChanges.overRestart = (...turn) => teamBaselines.overRestart(...turn);
  // Each turn is told to both. The second never throws, so a mark is given again only for the first.
  const both: TurnMeasurer = {
    onTurn(e, taken) {
      turnChanges.onTurn(e, taken);
      teamBaselines.onTurn(e, taken);
    },
    end(...ended) {
      turnChanges.end(...ended);
      teamBaselines.end(...ended);
    },
    settle() {
      turnChanges.settle();
      teamBaselines.settle();
    },
  };
  const reconcile = followTurns(engine, turnRecords, both, (error) =>
    logOnce("turns:measure", "[changes] couldn't take a turn mark: it is given again", error),
  );
  turnLogs.now = {
    // One pass over every log that grew. A session's new log file is found first, as the engine's own passes do.
    refresh: async () => {
      engine.discover();
      engine.poll();
    },
    // A log that began since, found by listing the folders in this very step, holds a session back as one that grew does.
    look: (sessions) => turnRecords.readNow(engine.allFound(sessions)),
  };
  engine.on("change", () => workClaims.turnsChanged());
  return { turnChanges, reconcile };
}
