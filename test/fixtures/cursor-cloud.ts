// Cursor's Cloud Agents API as documented on 2027-01-02, for tests only: lists
// newest first in pages, usage per run, and the all-zero answer its staff
// confirmed for some personal accounts. Synthetic ids and numbers.
export const KEY = "synthetic-cursor-usage-key";
export const agentId = (n: number) => "bc-" + uuid(n);
export const runId = (n: number) => "run-" + uuid(n);
const uuid = (n: number) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");

export type Tokens = [input: number, output: number, cacheWrite: number, cacheRead: number];
export const usage = ([inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens]: Tokens) => ({
  inputTokens,
  outputTokens,
  cacheWriteTokens,
  cacheReadTokens,
  totalTokens: inputTokens + outputTokens + cacheWriteTokens + cacheReadTokens,
});
const sum = (all: Tokens[]) => all.reduce<Tokens>((a, b) => a.map((n, i) => n + b[i]) as Tokens, [0, 0, 0, 0]);
export const ZERO: Tokens = [0, 0, 0, 0];

export interface FakeRun {
  id: string;
  status: string;
  createdAt: number;
  updatedAt?: number;
  tokens?: Tokens;
  /** Whether the provider says it metered the run. */
  metered?: boolean;
  /** Subagents and side chats during the run: counted for the agent, and for the run only when it is asked for alone. */
  side?: Tokens;
  raw?: unknown;
}
export interface FakeAgent {
  id: string;
  updatedAt: number;
  status?: string;
  runs: FakeRun[];
  raw?: Record<string, unknown>;
}

export function cursorCloud(agents: FakeAgent[], { page = 100 } = {}) {
  const requests: { method: string; path: string; authorization: string | null; redirect?: string }[] = [];
  /** What the next matching request gets instead. */
  const failures: { path: RegExp; status: number; headers?: Record<string, string>; times: number }[] = [];
  const iso = (ms: number) => new Date(ms).toISOString();
  const answer = (body: unknown, status = 200, headers = {}) => Response.json(body as object, { status, headers });
  const paged = (items: unknown[], url: URL) => {
    const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), page);
    const from = Number(url.searchParams.get("cursor")?.slice(5) ?? 0);
    return answer({ items: items.slice(from, from + limit), ...(from + limit < items.length ? { nextCursor: "next-" + (from + limit) } : {}) });
  };
  const entry = (run: FakeRun, alone = false) => {
    const tokens = sum([run.tokens ?? ZERO, ...(alone && run.side ? [run.side] : [])]);
    const metered = run.metered ?? !!run.tokens;
    return { id: run.id, ...(metered ? { usageUuid: run.id.slice(4) } : {}), usage: run.raw ?? usage(tokens) };
  };
  const send = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(input);
    const path = url.pathname + url.search;
    requests.push({ method: init.method ?? "GET", path, authorization: new Headers(init.headers).get("authorization"), redirect: init.redirect });
    if (url.origin !== "https://api.cursor.com") throw Error("another host");
    const failure = failures.find((f) => f.times > 0 && f.path.test(path));
    if (failure) {
      failure.times--;
      return answer({ error: { code: "synthetic" } }, failure.status, failure.headers);
    }
    if (new Headers(init.headers).get("authorization") !== "Bearer " + KEY) return answer({ error: { code: "unauthorized" } }, 401);
    if (url.pathname === "/v1/agents")
      return paged(
        agents.map((a) => ({
          id: a.id,
          name: "Synthetic title that must not be kept",
          status: a.status ?? "IDLE",
          env: { type: "cloud" },
          createdAt: iso(a.runs[0]?.createdAt ?? a.updatedAt),
          updatedAt: iso(a.updatedAt),
          latestRunId: a.runs.at(-1)?.id,
          ...a.raw,
        })),
        url,
      );
    const [, id, what] = /^\/v1\/agents\/([^/]+)\/(runs|usage)$/.exec(url.pathname) ?? [];
    const agent = agents.find((a) => a.id === id);
    if (!agent) return answer({ error: { code: "agent_not_found" } }, 404);
    const runs = [...agent.runs].reverse();
    if (what === "runs")
      return paged(
        runs.map((r) => ({ id: r.id, agentId: id, status: r.status, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt ?? r.createdAt) })),
        url,
      );
    const only = url.searchParams.get("runId");
    if (only) {
      const run = runs.find((r) => r.id === only);
      if (!run) return answer({ error: { code: "run_not_found" } }, 404);
      return answer({ totalUsage: usage(sum([run.tokens ?? ZERO, run.side ?? ZERO])), runs: [entry(run, true)] });
    }
    return answer({ totalUsage: usage(sum(runs.flatMap((r) => [r.tokens ?? ZERO, r.side ?? ZERO]))), runs: runs.map((r) => entry(r)) });
  }) as typeof fetch;
  return { send, requests, failures, agents };
}
