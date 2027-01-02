import type {
  AgentWriteMode,
  BackgroundEvent,
  TeamMode,
  Decision,
  DesignationCandidate,
  HeldMessageView as HeldMessage,
  RequestView as PendingRequest,
  SessionView as Session,
  StopStatus,
  TokenTotals,
} from "../../src/api-types.ts";
import type { Stats } from "./statsModel.ts";
import type { PlanView } from "../../src/run-plan.ts";
import { planViewFromEngine } from "./plan-view.ts";
import type { EvidenceMatch } from "../../src/evidence-terms.ts";
import { bounded } from "./watchQuery.ts";
export type {
  Decision,
  HeldMessageView as HeldMessage,
  LiveState,
  Question,
  RequestView as PendingRequest,
  SessionView as Session,
  StopStatus,
  TokenTotals,
} from "../../src/api-types.ts";

export interface Summary {
  since: number;
  total: TokenTotals;
  byAgent: Array<{ agent: string } & TokenTotals>;
  byModel: Array<{ agent: string; model: string } & TokenTotals>;
  availability?: Record<string, "unavailable" | "partial">;
}

/** One file a measured turn changed (workspace snapshots before and after it). */
export interface MeasuredFile {
  path: string;
  old?: string;
  status: "A" | "M" | "D" | "R";
  added?: number;
  removed?: number;
  binary: boolean;
  patch?: string;
  clipped?: boolean;
  /** Named by this turn's own tool calls (always true unless the folder was shared). */
  attributed: boolean;
}

/** What one turn changed, measured: complete, partial (late first look), or shared (another session in the folder). */
export interface TurnChanges {
  turnAt: number;
  endAt: number;
  status: "complete" | "partial" | "shared";
  note?: string;
  files: MeasuredFile[];
}

export interface ConversationItem {
  id: string;
  planEvent?: true;
  role: "user" | "assistant" | "tool";
  at?: number;
  text?: string;
  tool?: { name: string; input?: string };
  /** The session's client reported something that ran in the background. Told by the record's own marker, never by `text`. */
  background?: BackgroundEvent;
}

export interface ReplyStatus {
  id: string;
  state: "waiting" | "taken" | "started" | "refused";
  reason?: string;
}

export interface QuotaWindow {
  id: string;
  name: string;
  short: string;
  usedPercent: number;
  resetAt: number | null;
  windowSeconds: number | null;
}

export interface QuotaReading {
  /** A display-only reading can expire before its plan resets. */
  validUntil?: number;
  /** Stop showing percentages before the evidence itself expires. */
  freshUntil?: number;
  staleNotice?: string;
  /** Historical only. Never an input to a remaining percentage or alert. */
  lastUsedPercent?: number;
  agent: string;
  renewalPending?: boolean;
  account?: { id?: string; label?: string; plan?: string };
  windows: QuotaWindow[];
  observedAt: number | null;
  source: string;
  notice?: string;
  error?: string;
  /** One per billing pool and currency, in the provider's own currency (src/balances.ts adds key, reference, spent). */
  balances?: Balance[];
  /** The currency this account's toolbar ring shows, kept by the engine. */
  toolbarCurrency?: string;
  /** Every pool this account has had, listed in the latest reading or not (src/balances.ts). */
  pools?: Pool[];
  /** Observed balance decreases of every pool, by local day, in each pool's own currency. Not billed spending. */
  decreases?: Array<{ key: string; pool: string; currency: string; day: string; amount: number }>;
  /** Other sign-ins of this agent whose balance history is kept apart. */
  otherSignIns?: number;
  /** The balance history couldn't be loaded or saved. */
  balanceRecordError?: string;
}

export interface Pool {
  key: string;
  pool: string;
  currency: string;
  label: string;
  /** The last amount read; for a pool not reported now, as last seen. */
  amount: number;
  seenAt: number;
  /** Listed in the latest reading (a listed zero is a confirmed zero). */
  reported: boolean;
  /** Not reported, and the user stopped counting it in the ring. */
  retired: boolean;
  reference: { amount: number; setAt: number; how: "first" | "highest" | "user" };
}

export interface Balance {
  id: string;
  label: string;
  amount: number;
  currency: string;
  pool?: string;
  key?: string;
  /** What the ring measures against: in this pool's currency, never converted. */
  reference?: { amount: number; setAt: number; how: "first" | "highest" | "user" };
}

/** The ECB's euro reference rates by day: units per 1 EUR. */
export interface FxRates {
  source: string;
  url: string;
  fetchedAt: number | null;
  rates: Record<string, Record<string, number>>;
  error?: string;
}

/** Each agent's approval hook, by agent. */
export type Hooks = Partial<Record<"claude" | "codex", HookStatus>>;

/** The plugins' states, read when Settings asks. */
export interface Integrations {
  /** Claude Code's reply plugin; null when Claude Code couldn't be asked. */
  claudePlugin: { installed: boolean | null; install: string };
  /** Passive Connector plugin evidence only. */
  deepseekPlugin: {
    state: "installed" | "outdated" | "off" | "no-harness";
    diagnostic?: import("./deepseek-plugin.ts").PluginDiagnostic;
    expected?: string | null;
    configured?: string | null;
    loaded?: "unknown";
    file: string;
    install: string;
  };
}

export interface HookStatus {
  /** Codex only: whether Codex will run the hook (it skips one the user hasn't trusted). */
  trust?: "trusted" | "untrusted" | "modified" | "unknown";
  installed: boolean;
  outdated: boolean;
  settings: string;
  error?: string;
}

export class ApiReadError extends Error {
  readonly status: number;
  constructor(path: string, status: number) {
    super(`${path}: ${status}`);
    this.status = status;
  }
}

/** A write the engine answered with a refusal. Any other failure of a write leaves its outcome unknown. */
export class ApiWriteError extends Error {
  readonly status: number;
  /** The refusal's code, and the organization as it is now, where the route answers them. */
  readonly code?: string;
  readonly snapshot?: unknown;
  constructor(message: string, status: number, answer: { code?: unknown; snapshot?: unknown } = {}) {
    super(message);
    this.status = status;
    if (typeof answer.code === "string") this.code = answer.code;
    this.snapshot = answer.snapshot;
  }
}

/** A network or temporary service failure can be retried with the same editor state. */
export function isTransientReadError(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof ApiReadError && (error.status >= 500 || error.status === 408 || error.status === 429));
}

// Signing in (docs/stage-7-design.md §7.11). The desktop app signs its own windows in; a browser is signed in by
// a session cookie the page never sees, which a one-time link (#pair=<code>) gives it. A 401 anywhere means
// this page isn't signed in (any more): the page then says how to sign in.
const signedOutListeners = new Set<() => void>();
let signedOut = false;
function noteStatus(status: number) {
  if (status !== 401 || signedOut) return;
  signedOut = true;
  for (const listener of signedOutListeners) listener();
}
/** Calls `listener` once the engine says this page isn't signed in. */
export function onSignedOut(listener: () => void): () => void {
  signedOutListeners.add(listener);
  return () => signedOutListeners.delete(listener);
}

// The page's half of its session: random, kept in this page's own storage (which, unlike a cookie, belongs to this
// port alone) and sent with every request. The engine accepts the session cookie only together with it.
const BIND_KEY = "agent-connector.workbench-bind";
function bindValue(): string {
  let bind = localStorage.getItem(BIND_KEY);
  if (!bind || !/^[0-9a-f]{64}$/.test(bind)) {
    bind = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(BIND_KEY, bind);
  }
  return bind;
}
const authHeaders = (): Record<string, string> => ({ "x-workbench-bind": bindValue() });

/** Trades a sign-in link's one-time code (?pair=, or #pair=) for this browser's session, and takes it out of the address. */
export async function pairFromLink(): Promise<string | null> {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("pair") ?? new URLSearchParams(url.hash.slice(1)).get("pair");
  if (!code) return null;
  url.searchParams.delete("pair");
  url.hash = "";
  window.history.replaceState(window.history.state, "", url);
  if (!/^[0-9a-f]{32}$/.test(code)) return "This sign-in link isn't complete. Open the workbench from the Agent Connector app again.";
  const res = await fetch("/api/v1/workbench/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, bind: bindValue() }),
  });
  if (res.ok) return null;
  return (await res.json().catch(() => ({}))).error ?? `Signing in failed (${res.status}).`;
}

/** Whether this page may use the engine: false only when the engine says it must sign in first. */
export async function signedIn(): Promise<boolean> {
  const res = await fetch("/api/v1/workbench/session", { headers: authHeaders() });
  noteStatus(res.status);
  if (res.status !== 401) signedOut = false; // signed in (again): a later 401 is news
  return res.status !== 401;
}

async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { signal, headers: authHeaders() });
  noteStatus(res.status);
  if (!res.ok) throw new ApiReadError(path, res.status);
  return res.json();
}

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json", ...authHeaders() }, body: JSON.stringify(body), signal });
  noteStatus(res.status);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiWriteError(data.error ?? `${path}: ${res.status}`, res.status, data);
  return data;
}

const WORKSTREAMS = "/api/v1/workbench/workstreams";
const TASKS = "/api/v1/working-state/tasks";

type SessionMemoryAction =
  | { action: "policy"; revision: number; mode: "manual" | "project"; rules: import("../../src/api-types.ts").MemoryRule[]; trustedRecipients: boolean }
  | { action: "exclude"; agent: string; sessionId: string }
  | { action: "restore"; revision: number; agent: string; sessionId: string }
  | { action: "list"; before?: string | null }
  | { action: "inspect"; code: string }
  | { action: "allow"; id: string; read: boolean; contribute: boolean; trustedSession: true }
  | { action: "revoke"; id: string }
  | { action: "share"; revision: string; digest: string; actionId: string }
  | { action: "hide"; revision: string; digest: string; shareId: string };

export const messaging = {
  get: <T>(route: string, signal?: AbortSignal) => get<T>("/api/v1/messaging/" + route, signal),
  post: <T>(route: string, body: unknown = {}) => post<T>("/api/v1/messaging/" + route, body),
};

const CLAUDE_AGENT = "/api/v1/workbench/claude-agent";
export const api = {
  async claudeAgent(signal: AbortSignal) {
    try {
      return await get<import("../../src/api-routes/workbench.ts").ClaudeView | { available: false }>(CLAUDE_AGENT, signal);
    } catch (e) {
      if (e instanceof ApiReadError && e.status === 404) return { available: false as const };
      throw e;
    }
  },
  changeClaudeAgent: (body: import("../../src/api-routes/workbench.ts").ClaudeAction, signal: AbortSignal) =>
    post<import("../../src/api-routes/workbench.ts").ClaudeView>(CLAUDE_AGENT, body, signal),
  sessionMemory: (enrollment: string, action: SessionMemoryAction, signal?: AbortSignal) =>
    post<import("../../src/api-types.ts").SessionMemoryView>("/api/v1/knowledge/session-memory", { enrollment, ...action }, signal),
  billing: (signal?: AbortSignal) => get<import("../../src/billing-types.ts").BillingView>("/api/v1/billing", signal),
  changeBilling: (body: import("../../src/billing-types.ts").BillingChange) => post<import("../../src/billing-types.ts").BillingView>("/api/v1/billing", body),
  claudeTaskView: (enrollment: string | null, items: string[], signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (enrollment) query.set("enrollment", enrollment);
    for (const item of items) query.append("item", item);
    return get<import("../../src/api-types.ts").ClaudeTaskView>("/api/v1/knowledge/claude-task?" + query, signal);
  },
  changeClaudeTask: (body: Record<string, unknown>) => post<{ ok: true }>("/api/v1/knowledge/claude-task", body),
  runClaudeTask: (body: { enrollment: string; collection: string; epoch: string; prompt: string; observe?: boolean }, signal: AbortSignal) =>
    post<{ answer: string }>("/api/v1/knowledge/claude-task", { action: "run", ...body }, signal),
  knowledgeCandidates: (enrollment: string, before: string | null, signal?: AbortSignal) =>
    get<import("../../src/api-types.ts").CandidatePage>(
      "/api/v1/knowledge/candidates?" + new URLSearchParams({ enrollment, ...(before && { before }) }),
      signal,
    ),
  dismissCandidate: (enrollment: string, id: string) => post<{ ok: true }>("/api/v1/knowledge/candidates", { action: "dismiss", enrollment, id }),
  searchKnowledge: (enrollment: string, query: string, before: string | null, signal: AbortSignal, match: EvidenceMatch = "phrase") =>
    post<import("../../src/api-types.ts").EvidencePage>("/api/v1/knowledge/search", { enrollment, query, before, match }, signal),
  knowledgeRecords: (enrollment: string, item?: string, before?: string) =>
    get<import("../../src/api-types.ts").KnowledgePage>(
      "/api/v1/knowledge/records?" + new URLSearchParams({ enrollment, ...(item && { item }), ...(before && { before }) }),
    ),
  changeKnowledgeRecord: (data: {
    intakeCollection?: string;
    expectedCollection?: string | null;
    action: "submit" | "correct" | "delete";
    enrollment: string;
    id: string;
    item: string;
    predecessor: string | null;
    body?: string;
    grounds?: string;
  }) => post<{ ok: true }>("/api/v1/knowledge/records", data),
  /** Workbench task context with claims, requests and proposals. */
  workspace: (signal?: AbortSignal) => get<import("../../src/api-types.ts").Board>("/api/v1/working-state/board?context=workbench", signal),
  /** One revision-aware page of the owner's activity feed. Omit the stream for the default plan. */
  workstreamActivity: (project: string, stream: string | null, kind: string, before: string | null, signal: AbortSignal) =>
    get<import("../../src/api-types.ts").WorkstreamActivity>(
      WORKSTREAMS + "/activity?" + new URLSearchParams({ project, kind, ...(stream !== null ? { stream } : {}), ...(before ? { before } : {}) }),
      AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    ),
  /** The owner's workstreams and placements. The answer is checked by its reader (organization.ts). Neither waits forever. */
  workstreams: (signal?: AbortSignal) => get<unknown>(WORKSTREAMS, AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])])),
  earlierDecisions: (signal: AbortSignal) =>
    get<import("../../src/api-types.ts").EarlierDecisions>(WORKSTREAMS + "/earlier", AbortSignal.any([signal, AbortSignal.timeout(15000)])),
  changeWorkstreams: (action: import("../../src/api-types.ts").WorkstreamAction) =>
    post<import("../../src/api-types.ts").WorkstreamsChange>(WORKSTREAMS, action, AbortSignal.timeout(30_000)),
  /** The owner's decisions on agents' work (docs/working-state-claiming.md). */
  setProjectMode: (
    project: string,
    mode: AgentWriteMode,
    expected: { expectedMode: AgentWriteMode; expectedTeam?: TeamMode; expectedRuns?: string[]; expectedClaims?: string[] },
  ) => post<{ ok: true }>("/api/v1/working-state/projects", { project, mode, ...expected }),
  /** Team for a project: off, or ask (docs/team.md). */
  setProjectTeam: (project: string, team: TeamMode, expectedTeam: TeamMode, expectedRuns?: string[]) =>
    post<{ ok: true }>("/api/v1/working-state/projects", { project, team, expectedTeam, expectedRuns }),
  /** Whether a project's sessions are placed by themselves (docs/adr/0008-session-organization.md). */
  setProjectOrganize: (project: string, organize: import("../../src/api-types.ts").OrganizeMode) =>
    post<{ ok: true }>("/api/v1/working-state/projects", { project, organize }),
  /** A project's workstreams and sessions as they are organized, what waits for the owner, and what changed lately. */
  organization: (project: string, signal?: AbortSignal) =>
    get<import("../../src/api-types.ts").Organization>("/api/v1/working-state/organization?" + new URLSearchParams({ project }), signal),
  /** Every automatic place. An engine from before session organization has no such route. */
  automaticPlaces: (signal?: AbortSignal) => get<import("../../src/api-types.ts").AutomaticPlaces>("/api/v1/working-state/organization", signal),
  organize: (request: import("../../src/api-types.ts").OrganizationRequest) =>
    post<{ ok: true; result: import("../../src/api-types.ts").OrganizationResult }>("/api/v1/working-state/organization", request),
  /** What sessions sent about a project's tasks, in a run or not. */
  projectUpdates: (project: string, limit: number, signal?: AbortSignal) =>
    get<import("../../src/api-types.ts").ProjectUpdates>(
      "/api/v1/working-state/runs/updates?" + new URLSearchParams({ project, limit: String(limit) }),
      signal,
    ),
  /** Team runs and their plans, for the owner (docs/team.md, "Routes" and "Plan routes"; web/src/team-contract.ts). */
  teamRuns: (project: string, signal?: AbortSignal) =>
    get<import("./team-contract.ts").TeamRunsAnswer>("/api/v1/working-state/runs?" + new URLSearchParams({ project, scoped: "1" }), signal),
  /** The newest `limit` things a run's sessions sent about its tasks, and how many came before them. */
  teamUpdates: (run: string, limit: number, signal?: AbortSignal) =>
    get<import("../../src/api-types.ts").TeamUpdates>("/api/v1/working-state/runs/updates?" + new URLSearchParams({ run, limit: String(limit) }), signal),
  /** Pause all by itself, for the whole app: read on every view, whatever any project's Team setting. */
  teamPause: (signal?: AbortSignal) => get<{ paused: boolean; at: number }>("/api/v1/working-state/runs/pause", signal),
  teamPlans: (run: string, signal?: AbortSignal) =>
    get<import("./team-contract.ts").TeamPlansAnswer>("/api/v1/working-state/plans?" + new URLSearchParams({ run }), signal),
  teamWorkstreams: (project: string, signal?: AbortSignal) =>
    get<import("./team-contract.ts").TeamWorkstreamsAnswer>("/api/v1/working-state/plans?" + new URLSearchParams({ project }), signal),
  teamWakes: (about: { run: string } | { project: string }, signal?: AbortSignal) =>
    get<import("./team-contract.ts").TeamWakesAnswer>("/api/v1/working-state/wakes?" + new URLSearchParams(about), signal),
  changeTeamWake: (change: { action: "dismiss"; wake: string }) => post<{ ok: true; result: unknown }>("/api/v1/working-state/wakes", change),
  changeTeamRun: (change: import("./team-contract.ts").TeamRunChange) =>
    post<{ ok: true; result: unknown }>(
      change.action === "execution" || change.action === "resolve-handoff" || "epoch" in change
        ? "/api/v1/working-state/runs/scoped"
        : "/api/v1/working-state/runs",
      change,
    ),
  changeTeamPlan: (change: import("./team-contract.ts").TeamPlanChange) => post<{ ok: true; result: unknown }>("/api/v1/working-state/plans", change),
  /** Who may offer a project's tasks, and the owner's own offers and decisions on them (docs/working-state-teams.md §4). */
  setProjectOffers: (project: string, offers: import("../../src/api-types.ts").OfferPolicy) =>
    post<{ ok: true }>("/api/v1/working-state/projects", { project, offers }),
  /** What a proposal's confirmation needs, and which reviews count toward it (docs/working-state-teams.md §7). */
  setProjectReviews: (
    project: string,
    change: {
      acceptance?: import("../../src/api-types.ts").AcceptancePolicy;
      reviewSeparation?: import("../../src/api-types.ts").ReviewSeparation;
      reviewTrust?: import("../../src/api-types.ts").ReviewTrust;
    },
  ) => post<{ ok: true }>("/api/v1/working-state/projects", { project, ...change }),
  offerTask: (task: string, revision: number, session: string) =>
    post<{ ok: true; result: { state: string; offer: string } }>("/api/v1/working-state/offers", { action: "offer", task, revision, session }),
  decideOffer: (offer: string, action: "approve" | "decline" | "withdraw") =>
    post<{ ok: true; result: { state: string; reason?: string } }>("/api/v1/working-state/offers", { action, offer }),
  decideClaimRequest: (request: string, action: "approve" | "decline") =>
    post<{ ok: true; result: { state: string; reason?: string } }>("/api/v1/working-state/requests", { action, request }),
  revokeClaim: (claim: string) => post<{ ok: true }>("/api/v1/working-state/claims", { action: "revoke", claim }),
  /** `shown`: for a run's task, the name of what the page showed with it (TeamTaskView.proposal, ProposalView.shown). */
  decideProposal: (proposal: string, action: "confirm" | "decline", shown?: string) =>
    post<{ ok: true; result: { state: string; reason?: string } }>("/api/v1/working-state/proposals", { action, proposal, shown }),
  /** The owner gives a session in a project a role, or removes one (docs/working-state-teams.md §2). */
  previewScope: (request: import("../../src/api-types.ts").ScopeRequest) =>
    post<{ ok: true; result: import("../../src/api-types.ts").ScopeSummary }>("/api/v1/working-state/designations", { action: "scope-preview", request }),
  applyScope: (token: string) => post<{ ok: true }>("/api/v1/working-state/designations", { action: "scope-apply", token }),
  /**
   * With `run`, the session also becomes that team run's leader: one decision, made whole or not at all. With
   * `vacant`, nobody is replaced: it is refused where another session holds the role by then.
   */
  designate: (project: string, session: string, role: string, run?: string, vacant?: true) =>
    post<{ ok: true; result: { state: string; designation: string; replaced: string[] } }>("/api/v1/working-state/designations", {
      action: "designate",
      project,
      session,
      role,
      run,
      vacant,
    }),
  /** The sessions the engine places in a project now and would let the owner designate there. */
  /** The sessions the owner could write to from the Team page, each with the stamp a message to it names. */
  teamRecipients: (project: string, signal?: AbortSignal) =>
    get<{ project: string; recipients: import("./team-contract.ts").TeamRecipient[] }>(
      `/api/v1/working-state/recipients?project=${encodeURIComponent(project)}`,
      signal,
    ),
  designationCandidates: (project: string, signal?: AbortSignal) =>
    get<{ project: string; candidates: DesignationCandidate[] }>(
      `/api/v1/working-state/designations/candidates?project=${encodeURIComponent(project)}`,
      signal,
    ),
  removeDesignation: (designation: string) =>
    post<{ ok: true; result: { state: string; reason?: string } }>("/api/v1/working-state/designations", { action: "remove", designation }),
  /** A project's branches, checks and integrations (docs/development-coordination.md). `canChange`: this is the desktop app. */
  development: (project: string, signal?: AbortSignal) =>
    get<import("../../src/development/types.ts").DevelopmentView & { canChange: boolean }>("/api/v1/development?" + new URLSearchParams({ project }), signal),
  saveDevelopment: (project: string, settings: import("../../src/development/types.ts").DevelopmentSettings, revision: number) =>
    post<{ ok: true; result: import("../../src/development/types.ts").SettingsView }>("/api/v1/development/settings", { project, settings, revision }),
  integrate: (project: string, action: "start" | "stop") => post<unknown>("/api/v1/development/integrations", { project, action }),
  decideResolution: (id: string, approve: boolean, commit: string) => post<{ ok: true }>("/api/v1/development/resolutions", { id, approve, commit }),
  /** Which versions of Agent Connector ran here, and what a deployment or going back would do. Nothing here carries one out. */
  deployments: (signal?: AbortSignal) =>
    get<import("../../src/deployment/types.ts").DeploymentsView & { canChange: boolean; project: string | null }>("/api/v1/deployments", signal),
  deploymentPlan: (plan: string, signal?: AbortSignal) =>
    get<import("../../src/deployment/types.ts").PlanView>("/api/v1/deployments/plans?" + new URLSearchParams({ plan }), signal),
  planDeployment: (ask: { to: string } | { back: string; data: boolean }) =>
    post<import("../../src/deployment/types.ts").PlanView>("/api/v1/deployments/plans", ask),
  stateDeployment: (deployment: string, by: string, words: string) => post<{ ok: true }>("/api/v1/deployments/statements", { deployment, by, words }),
  /** Operations waiting for the owner's authorization, and the latest decided ones (docs/operation-authorization.md). */
  operations: (signal?: AbortSignal) => get<import("../../src/api-types.ts").OperationsView>("/api/v1/operations", signal),
  /** A decision names exactly what was shown: the request, its operation and its scope's digest. */
  decideOperation: (r: import("../../src/api-types.ts").OperationRequestView, action: "approve" | "decline" | "revoke") =>
    post<{ ok: true }>("/api/v1/operations/decisions", { action, request: r.id, operation: r.operation, digest: r.digest }),
  /** Adds the tasks of an owner-curated `tasks/1` file, all or none. */
  importTasks: (file: unknown) => post<{ ok: true; added: string[] }>(TASKS, { action: "import", file }, AbortSignal.timeout(30_000)),
  /**
   * Replaces one task's whole record, only at the revision it was read at (docs/working-state.md). `shown`: to set a
   * run's task to Done while a proposal of it waits, the name of what the page showed with that (ProposalView.shown).
   */
  updateTask: (task: import("../../src/api-types.ts").TaskInput, expectedRevision: number, shown?: string) =>
    post<{ ok: true; task: import("../../src/api-types.ts").TaskRecord }>(
      TASKS,
      { action: "update", task, expectedRevision, shown },
      AbortSignal.timeout(30_000),
    ),
  /** Every project that has guidelines saved, without their text: what the Workbench lists (docs/working-state-teams.md §8). */
  guidelinesList: (signal?: AbortSignal) => get<import("../../src/api-types.ts").GuidelinesList>("/api/v1/working-state/guidelines", signal),
  /** A project's guidelines with their text: your advice to its agents, which Agent Connector doesn't enforce. */
  guidelines: (project: string, signal?: AbortSignal) =>
    get<import("../../src/api-types.ts").GuidelinesView>("/api/v1/working-state/guidelines?" + new URLSearchParams({ project }), signal),
  /** Saves the next version. `expectedVersion` is the version the edit was started from, or 0 when there was none. */
  saveGuidelines: (project: string, text: string, expectedVersion: number) =>
    post<{ ok: true; result: import("../../src/api-types.ts").GuidelinesVersionView }>("/api/v1/working-state/guidelines", {
      project,
      text,
      expectedVersion,
    }),
  memoryViewer: (query: import("../../src/api-types.ts").MemoryQuery, signal: AbortSignal) =>
    get<import("../../src/api-types.ts").MemorySnapshot>("/api/v1/knowledge/viewer?" + new URLSearchParams({ ...query }), signal),
  projectMemoryGraph: (enrollment: string, signal: AbortSignal) =>
    get<import("../../src/api-types.ts").ProjectMemoryGraph>("/api/v1/knowledge/viewer?" + new URLSearchParams({ enrollment, scope: "graph" }), signal),
  desktopSession: (signal: AbortSignal) => get<{ via: string }>("/api/v1/workbench/session", signal),
  knowledgeEnrollment: () => get<import("../../src/api-types.ts").EnrollmentView>("/api/v1/knowledge/enrollment"),
  changeKnowledgeEnrollment: (action: "enroll" | "withdraw" | "erase", id: string, root?: string) =>
    post<import("../../src/api-types.ts").EnrollmentView>("/api/v1/knowledge/enrollment", { action, id, root }),
  /** What a run may do without asking, and what was done under it (docs/team-autonomy.md). It isn't waited for forever. */
  teamAutonomy: (run: string) =>
    bounded((signal) => get<import("../../src/api-types.ts").AutonomyView>(`/api/v1/working-state/autonomy?run=${encodeURIComponent(run)}`, signal)),
  /**
   * Whether a session could lead a run now, what it lacks, and who could instead (docs/team-autonomy.md, "Who can
   * lead"). For a run that goes on, or for the part of a project where one would be started. It reads only.
   */
  teamLeadership: (of: { run: string } | { project: string; scope: string | null }, session: string | null, signal?: AbortSignal) => {
    const query = new URLSearchParams("run" in of ? { run: of.run } : { project: of.project, scope: of.scope ?? "" });
    if (session !== null) query.set("session", session);
    return get<import("../../src/api-types.ts").LeadershipView>(`/api/v1/working-state/leadership?${query}`, signal);
  },
  /** Allows it or withdraws it. Allowing is refused outside the desktop app. */
  changeTeamAutonomy: (body: Record<string, unknown>) =>
    post<{ ok: true; result: import("../../src/api-types.ts").AutonomyView }>("/api/v1/working-state/autonomy", body),
  /** A project's coordinator, the authority the owner wrote for it, what was done under it and what it asks (ADR 0012). */
  teamCoordination: (project: string, signal?: AbortSignal) =>
    get<import("../../src/api-types.ts").CoordinationView>(`/api/v1/working-state/coordination?project=${encodeURIComponent(project)}`, signal),
  /** Writes or withdraws the authority, appoints a coordinator with one, or decides an escalation. Writing one is refused outside the desktop app. */
  changeTeamCoordination: (body: Record<string, unknown>) =>
    post<{ ok: true; result: import("../../src/api-types.ts").CoordinationView }>("/api/v1/working-state/coordination", body),
  /** The readiness check for leaving a run unattended (docs/team-overnight.md). It reads only, and isn't waited for forever. */
  teamOvernight: (run: string) =>
    bounded((signal) => get<import("../../src/api-types.ts").OvernightReadiness>(`/api/v1/working-state/overnight?run=${encodeURIComponent(run)}`, signal)),
  /** A project's runs over the last hours, across its workstreams (docs/team-report.md). A long stretch takes longer to read. */
  teamReport: (project: string, hours: number) =>
    bounded(
      (signal) =>
        get<import("../../src/api-types.ts").TeamReport>(`/api/v1/working-state/report?project=${encodeURIComponent(project)}&hours=${hours}`, signal),
      undefined,
      30_000,
    ),
  teamWorkers: (body: import("../../src/team-worker-api.ts").WorkerOwner) =>
    post<import("../../src/team-worker-api.ts").WorkerView>("/api/v1/workbench/team-workers", body),
  nativeOptions: (project: string) =>
    post<{
      project: string;
      token: string;
      options: { id: string; name: string; note: string; disabled?: string; models?: true; modelNote?: string; review?: true; modelUnverified?: true }[];
    }>("/api/v1/workbench/native-sessions", {
      action: "preview",
      project,
    }),
  nativeModels: (token: string, id: string) =>
    post<{ models: import("../../src/api-types.ts").NativeModel[] }>("/api/v1/workbench/native-sessions", { action: "models", token, id }),
  /** What a session with this model would keep. Creating it needs the id. */
  reviewNative: (token: string, id: string, model: string) =>
    post<{ id: string; rows: import("../../src/api-types.ts").NativeRetained[] }>("/api/v1/workbench/native-sessions", { action: "review", token, id, model }),
  createNative: (token: string, id: string, name: string, model?: string, review?: string) =>
    post<{ key: string; project: string }>("/api/v1/workbench/native-sessions", { action: "create", token, id, name, model, review }),
  launchers: (signal?: AbortSignal) =>
    get<{
      launchers: import("../../src/api-types.ts").LauncherView[];
      releases?: import("../../src/api-types.ts").NativeReleaseView;
      releaseLists?: import("../../src/api-types.ts").NativeReleaseView[];
    }>("/api/v1/workbench/launchers", signal),
  accountModels: (revision: string, id: string) => post<{ models: string[] }>("/api/v1/workbench/launchers/models", { revision, id }),
  setTeamStartup: (decision: { revision: string; enable: false } | { revision: string; enable: true; binding: string; consent: string; acceptCharges: true }) =>
    post<{ ok: true }>("/api/v1/workbench/launchers/startup", decision),
  selectRelease: (revision: string, id: string | null) => post<{ ok: true }>("/api/v1/workbench/launchers/release", { revision, id }),
  changeLauncherProfile: (id: string, decision: import("../../src/execution-profile-types.ts").ProfileDecision) =>
    post<{ ok: true }>("/api/v1/workbench/launchers/profile", { id, decision }),
  saveLauncherLimits: (id: string, limits: import("../../src/api-types.ts").SessionLimits | import("../../src/api-types.ts").SessionDuration) =>
    post<object>("/api/v1/workbench/launchers/limits", { id, limits }),
  openLaunched: (id: string, workspace: string, revision?: string | null, confirmHostedStart?: true) =>
    post<{ key: string }>("/api/v1/workbench/launchers", { id, action: "open", workspace, revision, confirmHostedStart }),
  recoverLaunched: (id: string, token: string, revision?: string | null) =>
    post<{ key: string }>("/api/v1/workbench/launchers", { id, action: "recover", token, revision }),
  discardLaunched: (id: string, token: string) => post<object>("/api/v1/workbench/launchers", { id, action: "discard", token }),
  closeLaunched: (id: string) => post<object>("/api/v1/workbench/launchers", { id, action: "close" }),
  sessions: (signal?: AbortSignal) => get<Session[]>("/api/sessions", signal),
  session: async (key: string, signal: AbortSignal, nativeRoot?: string): Promise<Session | null> => {
    const suffix = nativeRoot ? "?nativeRoot=" + encodeURIComponent(nativeRoot) : "";
    const res = await fetch(`/api/sessions/${encodeURIComponent(key)}${suffix}`, { signal, headers: authHeaders() });
    noteStatus(res.status);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Session lookup failed (${res.status})`);
    return res.json();
  },
  summary: (since?: number, signal?: AbortSignal) => get<Summary>(since === undefined ? "/api/summary" : `/api/summary?since=${since}`, signal),
  changes: (key: string) => get<TurnChanges[]>(`/api/sessions/${encodeURIComponent(key)}/changes`),
  /** Usage per period, session and model (Statistics): `edges` are the periods' bounds, increasing. */
  agentUsage: (edges: number[], signal?: AbortSignal) =>
    get<import("../../src/api-types.ts").AgentUsage>(`/api/stats?view=agents&edges=${edges.join(",")}`, signal),
  stats: (edges: number[], signal?: AbortSignal) => get<Stats>(`/api/stats?edges=${edges.join(",")}`, signal),
  async conversation(key: string, signal?: AbortSignal, source?: string) {
    const result = await get<ConversationItem[] | ({ items: ConversationItem[]; supported: boolean } & Partial<PlanView>)>(
      `/api/sessions/${encodeURIComponent(key)}/conversation?plan=1${source ? "&source=" + encodeURIComponent(source) : ""}`,
      signal,
    );
    // A running pre-Plan engine returns the original array for this route; an older one, plans in an earlier shape.
    if (Array.isArray(result)) return { items: result, supported: false, ...planViewFromEngine(result) };
    return { items: result.items, supported: result.supported, ...planViewFromEngine(result) };
  },
  /** The newest `limit` items of a session's conversation, without its plan, and whether its log couldn't be read. */
  async transcript(key: string, limit: number, signal?: AbortSignal): Promise<{ items: ConversationItem[]; unreadable: boolean }> {
    const result = await get<ConversationItem[] | { items: ConversationItem[]; unreadable: boolean }>(
      `/api/sessions/${encodeURIComponent(key)}/conversation?limit=${limit}&read=1`,
      signal,
    );
    // An earlier engine answers the list alone, and doesn't say when it couldn't read any.
    return Array.isArray(result) ? { items: result, unreadable: false } : result;
  },
  requests: (signal?: AbortSignal) => get<PendingRequest[]>("/api/requests", signal),
  decide: (id: string, decision: Decision) => post<{ ok: true }>(`/api/requests/${id}/decision`, decision),
  /** Messages between agents waiting for the user's first-contact approval. */
  held: (signal?: AbortSignal) => get<HeldMessage[]>("/api/v1/messages/held", signal),
  decideHeld: (id: string, choice: "approve" | "decline", decisionKey?: string) =>
    post<{ id: string | null; state: string; reason?: string; pairApproved: boolean }>(`/api/v1/messages/${id}/${choice}`, { decisionKey }),
  /**
   * `leading`: the Team room's condition on a message. It is for the session that leads that project, in that run or
   * outside one (null), and the engine refuses it (409, with a `code`) when the session isn't that now. Left out, the
   * session is written to whoever it is, as its own conversation's composer does.
   */
  /** `leading`: the session is written to as a leader. `recipient`: as itself, by the stamp the engine gave for it. One of the two at most. */
  reply: (
    key: string,
    text: string,
    leading?: { project: string; run: string | null; designation?: string | null },
    recipient?: { project: string; stamp: string },
  ) => post<{ id: string }>(`/api/sessions/${encodeURIComponent(key)}/reply`, recipient ? { text, recipient } : leading ? { text, leading } : { text }),
  openInApp: (key: string) => post<{ ok: true }>(`/api/sessions/${encodeURIComponent(key)}/open`, {}),
  replyStatus: (key: string, id: string) => get<ReplyStatus>(`/api/sessions/${encodeURIComponent(key)}/reply/${id}`),
  /** Asks the session's agent to stop the turn it's running (only offered where `canStop`). */
  stop: (key: string) => post<{ id: string }>(`/api/v1/sessions/${encodeURIComponent(key)}/stop`, {}),
  stopStatus: (key: string, id: string) => get<StopStatus>(`/api/v1/sessions/${encodeURIComponent(key)}/stop/${id}`),
  hooks: (signal?: AbortSignal) => get<Hooks>("/api/hooks", signal),
  integrations: () => get<Integrations>("/api/integrations"),
  quotas: (signal?: AbortSignal) => get<QuotaReading[]>("/api/quotas", signal),
  registry: (signal?: AbortSignal) => get<import("../../src/api-types.ts").RegistryView>("/api/registry", signal),
  refreshQuotas: () => post<QuotaReading[]>("/api/quotas/refresh", {}),
  /** The currency an account's toolbar ring shows. */
  setToolbarCurrency: (agent: string, account: string, currency: string) =>
    post<QuotaReading[]>("/api/balances/toolbar-currency", { agent, account, currency }),
  /** Starts a balance pool's reference again from its current amount. */
  resetReference: (key: string) => post<QuotaReading[]>("/api/balances/reference", { key }),
  /** Leaves a pool that isn't reported now out of its ring; its history stays. */
  stopCounting: (key: string) => post<QuotaReading[]>("/api/balances/stop-counting", { key }),
  /** Exchange rates from `since` (a day) on, for approximate summaries only. */
  fx: (since: string) => get<FxRates>(`/api/fx?since=${since}`),
  setHook: (agent: "claude" | "codex", enabled: boolean) => post<Hooks>(`/api/hooks/${agent}`, { enabled }),
};

/** Calls `onChange` whenever the engine says something changed. */
export function subscribe(onChange: () => void, onDomain?: (data: string) => void, onDisconnect?: () => void, onMemory?: () => void): () => void {
  // An event stream can't send headers: the bind value goes in its address (to this engine only).
  const source = new EventSource(`/api/stream?bind=${bindValue()}`);
  // EventSource cannot expose the HTTP status. Recheck the credential when the stream closes,
  // including when another workbench has just signed out all browsers.
  source.addEventListener("error", () => {
    onDisconnect?.();
    void signedIn().catch(() => {});
  });
  if (onDomain) source.addEventListener("domain", (event) => onDomain(event.data));
  if (onMemory) source.addEventListener("memory", onMemory);
  source.addEventListener("open", onChange);
  source.addEventListener("change", onChange);
  return () => source.close();
}

/**
 * Each agent as the page shows it.
 * For Statistics: `chart`, its colour in charts (validated together with
 * statsModel's SPARE_COLORS; an agent without one takes a spare); `tokens:
 * false` when it reports no token counts, `optional` for partial coverage; `statsNote`, anything
 * particular about how its figures are counted.
 */
export interface AgentInfo {
  name: string;
  short: string;
  color: string;
  chart?: string;
  tokens?: false | "optional";
  statsNote?: string;
}
export const AGENTS: Record<string, AgentInfo> = {
  claude: {
    name: "Claude Code",
    short: "Claude",
    color: "#d97757",
    chart: "#d97757",
    statsNote: "A session's figures include its subagents.",
  },
  codex: { name: "Codex", short: "Codex", color: "#10a37f", chart: "#10a37f" },
  deepseek: { name: "DeepSeek Harness", short: "DeepSeek", color: "#4d6bfe", chart: "#4d6bfe" },
  // Grok's own grey reads as no colour in a chart: charts draw it in magenta.
  grok: { name: "Grok CLI", short: "Grok", color: "#9ca3af", chart: "#b5479b" },
  antigravity: {
    name: "Antigravity Desktop",
    short: "Antigravity",
    color: "#4285f4",
    statsNote: "Counted from Antigravity's own record of each response. Conversations kept in its older, encrypted format can't be read and aren't counted.",
  },
  "grok-acp": {
    name: "Cursor (Grok Build)",
    short: "Cursor",
    color: "#9ca3af",
    tokens: "optional",
    statsNote: "Earlier Grok CLI Build transcripts count toward Cursor. Current sessions contribute only when token counts are available.",
  },
  "grok-build": {
    name: "Grok Build",
    short: "Grok Build",
    color: "#9ca3af",
    tokens: "optional",
    statsNote: "For sessions opened in Grok Build, available token counts appear under Cursor.",
  },
  "muse-acp": { name: "Muse Code", short: "Muse", color: "#9d87f8", tokens: false },
  "antigravity-acp": { name: "Antigravity", short: "Antigravity", color: "#4285f4", tokens: false },
  "grok-bot": { name: "Grok Bot", short: "Grok Bot", color: "#6b7280", tokens: false },
};

// Keep imported sources addressable by their original keys, without reserving
// permanent slots for them on the dashboard.
export const importedGrok = (id: string) => id === "grok" || id === "grok-bot" || id === "grok-build";
export const defaultAgents = Object.keys(AGENTS).filter((id) => !importedGrok(id));

export function sessionReportsTokens(s: Session) {
  const mode = AGENTS[s.agent]?.tokens;
  return mode !== false && (mode !== "optional" || s.tokens.total > 0);
}

/** Partial reports can include tokens without a corresponding call count. */
export function sessionTokenSummary(s: Session) {
  if (!sessionReportsTokens(s)) return;
  const total = formatTokens(s.tokens.total);
  return AGENTS[s.agent]?.tokens === "optional" ? `Reported tokens · ${total}` : `Tokens · ${total} in ${s.tokens.calls} calls`;
}

export function formatTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
}

export function timeAgo(ms: number | null): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function projectName(cwd: string | null): string {
  if (!cwd) return "No folder";
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}
