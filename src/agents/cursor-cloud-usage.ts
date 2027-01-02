// Cursor's cloud agents (Grok Build's "bc-" agents): token usage from the official
// Cloud Agents API, https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints.
// Read on 2027-01-02, while v1 was in public beta.
//
// - Only GET, only api.cursor.com, no redirects. A personal key can also start
//   paid runs, so nothing here may ever send another method.
// - The four counts don't overlap: totalTokens is documented as their sum.
// - A run with a usageUuid and all zeros was metered and its count isn't being
//   given (https://forum.cursor.com/t/180742). That is missing, never zero.
// - The id says where an agent runs: "bc-" in the cloud, anything else on the
//   owner's computer. So no cloud run is also in this computer's session files.
import { CURSOR_AGENT, CURSOR_CLOUD } from "../grok-usage.ts";
import {
  beyond,
  due,
  sumOf,
  totalOf,
  type CloudAgent,
  type CloudPass,
  type CloudRun,
  type CloudUsageSource,
  type KnownAgents,
  type TokenCounts,
} from "../cloud-usage.ts";

const ORIGIN = "https://api.cursor.com";
const AGENT_ID = /^bc-[0-9A-Za-z-]{8,64}$/;
const RUN_ID = /^run-[0-9A-Za-z-]{8,64}$/;
const ENDED = new Set(["FINISHED", "ERROR", "CANCELLED", "EXPIRED"]);
const PAGE = 100;
const MAX_PAGES = 100;
/**
 * After this many requests a pass takes no further agent. One agent adds at most its run list and SCOPED_RUNS, and
 * passes are two minutes apart, so the provider's 6,000 an hour is never reached.
 */
export const REQUESTS_PER_PASS = 120;
/** Agents failing one after another: the provider has a problem, not the agents. */
const FAILURES = 3;
/** Runs asked for one by one, when the agent has usage that isn't in its runs. */
const SCOPED_RUNS = 50;
const MAX_ANSWER = 8 * 1024 * 1024;
/** How long a run that ended may take to get its first count. */
const SETTLE_MS = 60 * 60_000;

type Problem = NonNullable<CloudPass["problem"]>;
/** The whole pass ends: the key is refused, or the provider asks for a pause. */
class Refusal extends Error {
  problem: Problem;
  retryAt?: number;
  constructor(problem: Problem, retryAt?: number) {
    super(problem);
    this.problem = problem;
    this.retryAt = retryAt;
  }
}
/** One answer can't be used. For an agent the pass goes on with the next one; `problem` is for the list itself. */
class Unusable extends Error {
  problem: Problem;
  constructor(problem: Problem = "unreadable") {
    super(problem);
    this.problem = problem;
  }
}

const record = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const time = (value: unknown) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? Date.parse(value) : undefined);

/** The counts as the ledger keeps them, or undefined when they don't add up. */
function counts(value: unknown): TokenCounts | undefined {
  const usage = record(value);
  if (!usage) return;
  const { inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, totalTokens } = usage;
  const parts = [inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens, totalTokens];
  if (!parts.every((n) => Number.isSafeInteger(n) && Number(n) >= 0)) return;
  const read = { input: Number(inputTokens), output: Number(outputTokens), cacheRead: Number(cacheReadTokens), cacheWrite: Number(cacheWriteTokens) };
  return totalOf(read) === totalTokens ? read : undefined;
}

type RunUsage = { metered: boolean; counts?: TokenCounts };
function usageAnswer(value: unknown) {
  const answer = record(value);
  if (!answer || !Array.isArray(answer.runs)) throw new Unusable();
  const runs = new Map<string, RunUsage>();
  for (const entry of answer.runs) {
    const run = record(entry);
    if (typeof run?.id !== "string" || !RUN_ID.test(run.id) || runs.has(run.id)) throw new Unusable();
    runs.set(run.id, { metered: typeof run.usageUuid === "string" && !!run.usageUuid, counts: counts(run.usage) });
  }
  return { total: counts(answer.totalUsage), runs };
}

function runState(status: string, endedAt: number, usage: RunUsage | undefined, now: number): CloudRun["state"] {
  if (!ENDED.has(status)) return "waiting";
  if (usage?.counts && totalOf(usage.counts) > 0) return "measured";
  if (usage && (usage.metered || !usage.counts)) return "missing";
  if (now - endedAt < SETTLE_MS) return "waiting";
  // Finishing takes tokens. Only a run that stopped early can really have used none.
  return status === "FINISHED" || !usage ? "missing" : "zero";
}

function client(key: string, send: typeof fetch, now: number) {
  let requests = 0;
  async function get(path: string, query: Record<string, string> = {}): Promise<unknown> {
    requests++;
    const url = new URL(path, ORIGIN);
    url.search = new URLSearchParams(query).toString();
    let res: Response;
    let text: string;
    try {
      res = await send(url, {
        method: "GET",
        headers: { authorization: "Bearer " + key, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
      text = await res.text();
    } catch {
      throw new Unusable("unreachable");
    }
    if (res.status === 401) throw new Refusal("refused");
    if (res.status === 429) {
      const seconds = Number(res.headers.get("retry-after") ?? "");
      throw new Refusal("limited", now + Math.min(Math.max(Number.isFinite(seconds) ? seconds : 0, 60), 3600) * 1000);
    }
    // For the list: the key has no right to it. For one agent: only that agent.
    if (res.status === 403) throw new Unusable("refused");
    if (res.status !== 200) throw new Unusable("unreachable");
    if (text.length > MAX_ANSWER) throw new Unusable();
    try {
      return JSON.parse(text);
    } catch {
      throw new Unusable();
    }
  }
  /** Every item of a paged list, newest first, and whether its end was reached. */
  async function all(path: string) {
    const items: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = record(await get(path, { limit: String(PAGE), ...(cursor ? { cursor } : {}) }));
      if (!Array.isArray(answer?.items)) throw new Unusable();
      for (const item of answer.items) items.push(record(item) ?? {});
      const following = answer.nextCursor;
      if (following === undefined || following === null) return { items, complete: true };
      if (typeof following !== "string" || !following || seen.has(following)) throw new Unusable();
      seen.add(following);
      cursor = following;
    }
    return { items, complete: false };
  }
  return { get, all, requests: () => requests };
}
type Client = ReturnType<typeof client>;
type Listed = Pick<CloudAgent, "id" | "stamp" | "updatedAt">;

function listedAgent(item: Record<string, unknown>): Listed | undefined {
  const { id, status, latestRunId } = item;
  const updatedAt = time(item.updatedAt) ?? time(item.createdAt);
  if (typeof id !== "string" || !AGENT_ID.test(id) || updatedAt === undefined) return;
  return { id, updatedAt, stamp: [updatedAt, latestRunId, status].join("|") };
}

async function readAgent(api: Client, agent: Listed, now: number): Promise<CloudAgent> {
  const path = `/v1/agents/${agent.id}`;
  // Usage first: every run it names is then in the list read after it.
  const { total, runs: usage } = usageAnswer(await api.get(path + "/usage"));
  const { items, complete } = await api.all(path + "/runs");
  const listed = items.map((run) => {
    const at = time(run.createdAt);
    if (typeof run.id !== "string" || !RUN_ID.test(run.id) || typeof run.status !== "string" || at === undefined) throw new Unusable();
    return { id: run.id, status: run.status, at, endedAt: time(run.updatedAt) ?? at };
  });
  const ids = new Set(listed.map((run) => run.id));
  if (!complete || ids.size !== listed.length || [...usage.keys()].some((id) => !ids.has(id))) throw new Unusable();
  // Subagents and side chats count for the agent, and for a run only when that run is asked for by itself.
  const rest = total && beyond(total, sumOf([...usage.values()].flatMap((run) => run.counts ?? [])));
  if (rest && totalOf(rest) && listed.length <= SCOPED_RUNS)
    for (const { id } of listed) {
      if (!usage.has(id)) continue;
      const scoped = usageAnswer(await api.get(path + "/usage", { runId: id })).runs.get(id);
      if (!scoped) throw new Unusable();
      usage.set(id, scoped);
    }
  const runs = listed.map((run): CloudRun => {
    const reading = usage.get(run.id);
    const state = runState(run.status, run.endedAt, reading, now);
    const counts = reading?.counts && totalOf(reading.counts) ? reading.counts : undefined;
    return { id: run.id, at: run.at, state, ...(counts ? { counts } : {}) };
  });
  // All zeros is what the provider also gives when it leaves the counts out.
  return { ...agent, runs, ...(total && totalOf(total) ? { total } : {}) };
}

/** Never read first, newest of those first, then the one read longest ago. */
function queue(agents: Listed[], known: KnownAgents, now: number) {
  return agents.filter((agent) => due(agent, known[agent.id], now)).sort((a, b) => (known[a.id]?.readAt ?? 0) - (known[b.id]?.readAt ?? 0));
}

export const cursorCloudUsage: CloudUsageSource = {
  id: CURSOR_CLOUD,
  agent: CURSOR_AGENT,
  // No shape is documented, so the provider decides. This only keeps an address, or an OpenAI or Anthropic key, from being sent.
  validKey: (key): key is string => typeof key === "string" && /^[!-~]{16,512}$/.test(key) && !/^(sk-|https?:\/\/)/i.test(key),
  async read({ key, known, now, fetch: send }) {
    const pass: CloudPass = { listed: null, unknown: 0, agents: [], more: false };
    const api = client(key, send, now);
    try {
      const { items, complete } = await api.all("/v1/agents");
      const agents = new Map<string, Listed>();
      for (const item of items) {
        const agent = listedAgent(item);
        if (agent) agents.set(agent.id, agent);
        // "agent-" ids run on the owner's own computer: the local readers have those.
        else if (typeof item.id !== "string" || !item.id.startsWith("agent-")) pass.unknown++;
      }
      if (complete) pass.listed = [...agents.keys()];
      pass.more = !complete;
      let failures = 0;
      for (const agent of queue([...agents.values()], known, now)) {
        if (api.requests() >= REQUESTS_PER_PASS) {
          pass.more = true;
          break;
        }
        try {
          pass.agents.push(await readAgent(api, agent, now));
          failures = 0;
        } catch (error) {
          if (!(error instanceof Unusable)) throw error;
          pass.agents.push({ ...agent, runs: [], failed: true });
          if (++failures < FAILURES) continue;
          pass.problem = "unreachable";
          break;
        }
      }
    } catch (error) {
      if (!(error instanceof Unusable || error instanceof Refusal)) throw error;
      pass.problem = error.problem;
      if (error instanceof Refusal) pass.retryAt = error.retryAt;
    }
    return pass;
  },
};
