// What the workbench asks of the ledger.
import { listedBy } from "./session-place.ts";
import { readText } from "./files.ts";
import { PlanReader, type PlanAdapter, type PlanView } from "./run-plan.ts";
import { planReports } from "./plan-reports.ts";
import { openIn } from "./open-app.ts";
import { Integrations } from "./messaging/integration.ts";
import type { Db } from "./db.ts";
import type { Engine } from "./engine.ts";
import type { SessionView, TokenTotals } from "./api-types.ts";
export type { SessionView, TokenTotals } from "./api-types.ts";
import { displayUsageAgent } from "./grok-usage.ts";
import { RECENT_MS, type ClaudeProcess } from "./live.ts";
import type { ConversationItem } from "./agents/types.ts";
import { claude as claudeAgent } from "./agents/claude.ts";
import { antigravityIntegration } from "./messaging/integrations/antigravity.ts";
import { grokBotConversation } from "./agents/grok-bot.ts";

const TOTALS = `
  COALESCE(SUM(input), 0) AS input,
  COALESCE(SUM(output), 0) AS output,
  COALESCE(SUM(reasoning), 0) AS reasoning,
  COALESCE(SUM(cache_read), 0) AS cacheRead,
  COALESCE(SUM(cache_write), 0) AS cacheWrite,
  COUNT(at) AS calls`; // `at` is only in events, so a session with no calls counts 0

function totals(row: any): TokenTotals {
  const t = {
    input: Number(row?.input ?? 0),
    output: Number(row?.output ?? 0),
    reasoning: Number(row?.reasoning ?? 0),
    cacheRead: Number(row?.cacheRead ?? 0),
    cacheWrite: Number(row?.cacheWrite ?? 0),
    calls: Number(row?.calls ?? 0),
  };
  return { ...t, total: t.input + t.output + t.cacheRead + t.cacheWrite };
}

const openIfReachable = (state: SessionView["state"], reachable: boolean) => (state === "closed" && reachable ? "idle" : state);

/** Whether a session of the ledger runs, waits or is closed now, and takes messages: as `listSessions` shows it. */
export function presence(
  integrations: Integrations,
  s: { key: string; agent: string; id: string; file: string | null; updatedAt: number | null; client: string | null },
  claude: Map<string, ClaudeProcess>,
  waiting: Set<string>,
  reachable: Set<string>,
): { state: SessionView["state"]; reachable: boolean } {
  const integration = integrations.get(s.agent);
  const observed = integration?.workbench?.state?.(s.id, s.file, s.updatedAt as number, claude, s.client as never);
  const state = observed ?? (s.updatedAt && Date.now() - s.updatedAt < RECENT_MS ? "running" : "closed");
  return {
    state: waiting.has(s.key) ? "waiting" : openIfReachable(state, reachable.has(s.key)),
    reachable: reachable.has(s.key) || (integration?.replies?.canQueue?.() ?? false),
  };
}

/**
 * `reachable` holds the keys (agent:id) of sessions whose plugin takes replies. `beyond`: those that are listed past the
 * limit too, however old they are (Organizer.listed).
 */
export function listSessions(
  db: Db,
  integrations: Integrations,
  claude: Map<string, ClaudeProcess>,
  waiting: Set<string>,
  limit = 300,
  reachable: Set<string> = new Set(),
  key?: string,
  beyond: readonly string[] = [],
): SessionView[] {
  // A link can point outside the sidebar's most recent page. Restrict the SQL
  // before limiting rows, then apply the same visibility and live-state rules.
  // The page's sessions are chosen first, so only their calls are added up, not the whole ledger's.
  const keys = key === undefined ? [] : [key];
  const organized = new Set(key === undefined ? beyond : []);
  const rows = db
    .prepare(
      `SELECT s.*, ${TOTALS} FROM sessions s LEFT JOIN events e ON e.session = s.key
       WHERE s.key IN (
         SELECT key FROM sessions WHERE updated_at IS NOT NULL ${key === undefined ? "" : "AND key = ?"} ORDER BY updated_at DESC, key LIMIT ?
       ) OR (s.updated_at IS NOT NULL AND s.key IN (SELECT value FROM json_each(?)))
       GROUP BY s.key ORDER BY s.updated_at DESC, s.key`,
    )
    .all(...keys, limit, JSON.stringify([...organized])) as any[];
  // A session's model is the one that wrote most of its output; the first by name when two wrote the same.
  const topModel = db.prepare(
    "SELECT model, SUM(output) AS written FROM events WHERE session = ? AND model <> 'Unknown' GROUP BY model ORDER BY written DESC, model LIMIT 1",
  );
  const modelOf = (session: string) => (topModel.get(session)?.model as string | undefined) ?? null;
  const visibility = new Map(integrations.all().map((i) => [i.id, i.workbench?.visibility?.()]));
  const fromLedger: SessionView[] = rows
    .filter((r) => visibility.get(r.agent)?.(r.session_id, r.file, totals(r).total > 0) ?? true)
    .map((r) => {
      const integration = integrations.get(r.agent);
      const checkedIn = reachable.has(r.key);
      const observed = integration?.workbench?.state?.(r.session_id, r.file, r.updated_at, claude, r.client);
      const now = Date.now();
      const source = integration?.workbench;
      const signalAt =
        observed === "running" && !waiting.has(r.key) ? (source?.runningObservedAt ? source.runningObservedAt(r.session_id, claude) : r.updated_at) : undefined;
      const state = observed ?? (r.updated_at && now - r.updated_at < RECENT_MS ? "running" : "closed");
      return {
        key: r.key,
        agent: r.agent,
        sessionId: r.session_id,
        title: r.title ?? (r.agent === claudeAgent.id ? claude.get(r.session_id)?.name : null) ?? null,
        cwd: r.cwd,
        client: r.client,
        startedAt: r.started_at,
        updatedAt: r.updated_at,
        // A card waiting for the user beats whatever the agent reports; a session
        // whose plugin checks in is open even when idle.
        state: waiting.has(r.key) ? "waiting" : openIfReachable(state, checkedIn),
        ...(signalAt != null && signalAt <= now && signalAt > now - RECENT_MS && { executionUntil: signalAt + RECENT_MS }),
        reachable: checkedIn || (integration?.replies?.canQueue?.() ?? false),
        model: modelOf(r.key),
        tokens: totals(r),
        ...(typeof r.parent === "string" && { parentKey: r.parent || null }),
        ...((r.role_task || r.role_nickname) && { role: { task: r.role_task ?? null, nickname: r.role_nickname ?? null } }),
      };
    });
  const usage = db.prepare(`SELECT ${TOTALS} FROM events e WHERE e.session = ?`);
  const external: SessionView[] = [];
  const inLedger = new Set(rows.map((r) => r.key));
  const outside = [...organized].filter((k) => !inLedger.has(k));
  let indexed: ReturnType<Db["prepare"]> | undefined;
  for (const { id, workbench } of integrations.all()) {
    if (key !== undefined && !key.startsWith(id + ":")) continue;
    // A verified new interactive session can check in before the first transcript.
    // This projection is only for the owner. Never add a synthetic ledger row.
    for (const entry of workbench?.nativeStart?.beforeLog?.() ?? []) {
      const sessionKey = id + ":" + entry.sessionId;
      if (key !== undefined && key !== sessionKey) continue;
      indexed ??= db.prepare("SELECT 1 FROM sessions WHERE key=? AND updated_at IS NOT NULL");
      if (indexed.get(sessionKey)) {
        workbench?.nativeStart?.indexed?.(entry.sessionId);
        continue;
      }
      const state = workbench?.state?.(entry.sessionId, null, entry.at, claude);
      if (!state || state === "closed" || !reachable.has(sessionKey)) continue;
      external.push({
        key: sessionKey,
        agent: id,
        sessionId: entry.sessionId,
        title: entry.title,
        cwd: entry.cwd,
        client: null,
        startedAt: entry.at,
        updatedAt: entry.at,
        state: waiting.has(sessionKey) ? "waiting" : state,
        reachable: true,
        model: null,
        tokens: totals(null),
      });
    }
    if (!workbench?.list) continue;
    const list = (most: number, one?: string) => workbench.list?.(most, one) ?? [];
    for (const s of key === undefined ? listedBy(id, list, limit, outside) : list(limit, key.slice(id.length + 1))) {
      if (s.agent !== id || (key !== undefined && s.key !== key)) continue;
      external.push({
        ...s,
        reachable: reachable.has(s.key) || s.reachable,
        ...(workbench.ledgerUsage && { model: modelOf(s.key) ?? s.model, tokens: totals(usage.get(s.key)) }),
      });
    }
  }
  return [...fromLedger, ...external]
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .filter((s, i) => i < limit || organized.has(s.key))
    .map((s) => ({ ...s, reply: integrations.get(s.agent)?.workbench?.footer?.(s), openIn: openIn(s.agent, s.sessionId) }));
}

export interface Summary {
  since: number;
  total: TokenTotals;
  byAgent: Array<{ agent: string } & TokenTotals>;
  byModel: Array<{ agent: string; model: string } & TokenTotals>;
  /** Missing measurements stay distinct from a recorded zero. */
  availability?: Record<string, "unavailable" | "partial">;
}

export function summary(db: Db, since: number): Summary {
  const total = totals(db.prepare(`SELECT ${TOTALS} FROM events WHERE at >= ?`).get(since));
  const grouped = db.prepare(`SELECT agent, model, ${TOTALS} FROM events WHERE at >= ? GROUP BY agent, model`).all(since) as any[];
  const agents = new Map<string, ReturnType<typeof totals>>();
  const models = new Map<string, { agent: string; model: string } & ReturnType<typeof totals>>();
  const add = (prev: ReturnType<typeof totals> | undefined, row: ReturnType<typeof totals>) =>
    prev
      ? {
          input: prev.input + row.input,
          output: prev.output + row.output,
          reasoning: prev.reasoning + row.reasoning,
          cacheRead: prev.cacheRead + row.cacheRead,
          cacheWrite: prev.cacheWrite + row.cacheWrite,
          calls: prev.calls + row.calls,
          total: prev.total + row.total,
        }
      : row;
  for (const r of grouped) {
    const agent = displayUsageAgent(String(r.agent), String(r.model));
    const model = String(r.model);
    const row = totals(r);
    agents.set(agent, add(agents.get(agent), row));
    const key = `${agent}\0${model}`;
    const prev = models.get(key);
    models.set(key, { agent, model, ...add(prev, row) });
  }
  const byModel = [...models.values()].sort((a, b) => b.total - a.total);
  const byAgent = [...agents].map(([agent, row]) => ({ agent, ...row }));
  return { since, total, byAgent: byAgent.sort((a, b) => b.total - a.total), byModel };
}

/** The last `limit` rows of a session's conversation, read from its transcript. */
export function conversation(db: Db, engine: Engine, key: string, limit = 300): ConversationItem[] | null {
  return conversationView(db, engine, key, limit, false)?.items ?? null;
}

// Direct history callers have no engine registry or reply transport.
const historyOnly = new Integrations().register(antigravityIntegration());
const NO_PLAN: PlanView = { plan: null, previous: null, run: null };

/**
 * Read the native records once for the transcript and its optional session/run projection. `supported`: the
 * agent's own planning records are read, or the session has published a plan through Agent Connector. `unreadable`:
 * there is a log, and it couldn't be read, so no items says nothing about the conversation. Set without `withPlan`
 * only: with it, a log that can't be read is an error.
 */
export function conversationView(
  db: Db,
  engine: Engine,
  key: string,
  limit: number,
  withPlan: boolean,
  source?: string | null,
  integrations?: Integrations,
): ({ items: ConversationItem[]; supported: boolean; unreadable?: true } & PlanView) | null {
  const separator = key.indexOf(":");
  const external = separator > 0 ? (integrations ?? historyOnly).get(key.slice(0, separator))?.workbench : undefined;
  if (external?.conversation) {
    const items = external.conversation(key.slice(separator + 1), limit);
    if (!items) return null;
    if (external.supportsPlan === false) return { items, ...NO_PLAN, supported: false };
    const plan = new PlanReader();
    if (withPlan) plan.publish(planReports(db, key));
    return { items, ...plan.view(), supported: true };
  }
  if (key.startsWith("grok-bot:")) {
    const items = grokBotConversation(key.slice("grok-bot:".length))?.slice(-limit);
    return items ? { items, ...NO_PLAN, supported: false } : null;
  }
  const row = db.prepare("SELECT agent, file FROM sessions WHERE key = ?").get(key) as any;
  if (!row?.file) {
    const blank = integrations
      ?.get(key.slice(0, separator))
      ?.workbench?.nativeStart?.beforeLog?.()
      .some((s) => s.sessionId === key.slice(separator + 1));
    return blank ? { items: [], ...NO_PLAN, supported: true } : null;
  }
  const agent = engine.agent(row.agent);
  if (!agent?.items) return { items: [], ...NO_PLAN, supported: false, ...(!withPlan && { unreadable: true as const }) };
  const native = withPlan ? agent.planReader?.(key.slice(row.agent.length + 1)) : undefined;
  const published = withPlan ? planReports(db, key) : [];
  // Without native planning records, published plans still have a reader: they belong to the session.
  const reader: PlanAdapter | undefined = native ?? (published.length ? { plan: new PlanReader(), read() {} } : undefined);
  reader?.plan.publish(published);
  let text: string;
  try {
    text = readText(row.file).toString("utf8");
  } catch (error) {
    if (withPlan) throw error;
    return { items: [], ...NO_PLAN, supported: !!reader, unreadable: true };
  }
  const items: ConversationItem[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const at = offset;
    offset += Buffer.byteLength(line, "utf8") + 1;
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      reader?.read(record, at);
      items.push(...agent.items(record, at, source));
    } catch {
      // a broken line
    }
  }
  const joined = joinChunks(items);
  const anchor = source ? joined.findIndex((item) => item.id === source) : -1;
  const start = Math.max(0, anchor - 20);
  const window = source ? joined.slice(start, start + Math.min(300, limit)) : joined.slice(-limit);
  return { items: window, ...(reader?.plan.view() ?? NO_PLAN), supported: !!reader };
}

/**
 * Agents that stream a message in chunks (Grok) give each chunk of one
 * message the same id: consecutive rows with one id become one row. Ids
 * left repeated (a message resumed after a tool call) are made unique.
 */
export function joinChunks(items: ConversationItem[]): ConversationItem[] {
  const out: ConversationItem[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last && last.id === item.id && !last.tool && !item.tool && last.role === item.role) {
      last.text = (last.text ?? "") + (item.text ?? "");
    } else out.push({ ...item });
  }
  const seen = new Map<string, number>();
  for (const item of out) {
    const n = seen.get(item.id) ?? 0;
    seen.set(item.id, n + 1);
    if (n) item.id = `${item.id}#${n}`;
  }
  return out;
}
