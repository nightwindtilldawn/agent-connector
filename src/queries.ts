// What the workbench asks of the ledger.
import { readText } from "./files.ts";
import { openIn } from "./open-app.ts";
import { codexExecutable } from "./agents/codex-hook-review.ts";

/** Whether words can be queued for Codex threads (the codex program was found; tests turn it off). */
const codexCanReceive = () => !process.env.AGENT_CONNECTOR_NO_CODEX_TRUST && codexExecutable() !== null;
import type { Db } from "./db.ts";
import type { Engine } from "./engine.ts";
import type { SessionView, TokenTotals } from "./api-types.ts";
export type { SessionView, TokenTotals } from "./api-types.ts";
import { stateFor, type ClaudeProcess } from "./live.ts";
import type { ConversationItem } from "./agents/types.ts";
import { codexImportedThreads, codexIsArchived, codexIsReviewer } from "./agents/codex.ts";
import { antigravityConversation, antigravitySessions } from "./agents/antigravity.ts";
import { grokBotConversation, grokBotSessions } from "./agents/grok-bot.ts";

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

/** `reachable` holds the keys (agent:id) of sessions whose plugin takes replies. */
export function listSessions(
  db: Db,
  claude: Map<string, ClaudeProcess>,
  waiting: Set<string>,
  limit = 300,
  reachable: Set<string> = new Set(),
  key?: string,
): SessionView[] {
  // A link can point outside the sidebar's most recent page. Restrict the SQL
  // before limiting rows, then apply the same visibility and live-state rules.
  const keys = key === undefined ? [] : [key];
  const rows = db
    .prepare(
      `SELECT s.*, ${TOTALS} FROM sessions s LEFT JOIN events e ON e.session = s.key
       WHERE s.updated_at IS NOT NULL ${key === undefined ? "" : "AND s.key = ?"}
       GROUP BY s.key ORDER BY s.updated_at DESC LIMIT ?`,
    )
    .all(...keys, limit) as any[];
  // A session's model is the one that wrote most of its output.
  const models = new Map<string, string>();
  const best = new Map<string, number>();
  const modelQuery = `SELECT session, model, SUM(output) AS output FROM events WHERE model <> 'Unknown' ${key === undefined ? "" : "AND session = ?"} GROUP BY session, model`;
  for (const m of db.prepare(modelQuery).all(...keys) as any[]) {
    if ((best.get(m.session) ?? -1) < m.output) {
      best.set(m.session, m.output);
      models.set(m.session, m.model);
    }
  }
  // Copies Codex Desktop imported from other agents stay hidden until used in Codex.
  const imported = codexImportedThreads();
  const fromLedger: SessionView[] = rows
    .filter((r) => !(r.agent === "codex" && imported.has(r.session_id) && totals(r).total === 0))
    // Codex's approval reviewer threads are its own, not conversations: their tokens count, their rows don't show.
    .filter((r) => !(r.agent === "codex" && codexIsReviewer(r.file)))
    // Threads archived in Codex leave the list (and the count and the strip); their tokens still count.
    .filter((r) => !(r.agent === "codex" && codexIsArchived(r.file)))
    .map((r) => {
      return {
        key: r.key,
        agent: r.agent,
        sessionId: r.session_id,
        title: r.title ?? claude.get(r.session_id)?.name ?? null,
        cwd: r.cwd,
        client: r.client,
        startedAt: r.started_at,
        updatedAt: r.updated_at,
        // A card waiting for the user beats whatever the agent reports; a session
        // whose plugin checks in is open even when idle.
        state: waiting.has(r.key) ? "waiting" : openIfReachable(stateFor(r.agent, r.session_id, r.updated_at, claude, r.file), reachable.has(r.key)),
        // Codex threads take words through Codex's own queue whenever the codex program is here.
        reachable: reachable.has(r.key) || (r.agent === "codex" && codexCanReceive()),
        model: models.get(r.key) ?? null,
        tokens: totals(r),
      };
    });
  // Grok Bot's bots come from its own cache, not the ledger.
  const bots = key === undefined || key.startsWith("grok-bot:") ? grokBotSessions(undefined, key?.slice("grok-bot:".length)) : [];
  const desktop = key === undefined || key.startsWith("antigravity:") ? antigravitySessions(limit, key?.slice("antigravity:".length)) : [];
  const desktopTotals = db.prepare(`SELECT ${TOTALS} FROM events e WHERE e.session = ?`);
  const withUsage = desktop.map((s) => ({
    ...s,
    reachable: reachable.has(s.key),
    model: models.get(s.key) ?? s.model,
    tokens: totals(desktopTotals.get(s.key)),
  }));
  return [...fromLedger, ...bots, ...withUsage]
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, limit)
    .map((s) => ({ ...s, openIn: openIn(s.agent, s.sessionId) }));
}

export interface Summary {
  since: number;
  total: TokenTotals;
  byAgent: Array<{ agent: string } & TokenTotals>;
  byModel: Array<{ agent: string; model: string } & TokenTotals>;
}

export function summary(db: Db, since: number): Summary {
  const total = totals(db.prepare(`SELECT ${TOTALS} FROM events WHERE at >= ?`).get(since));
  const byAgent = (db.prepare(`SELECT agent, ${TOTALS} FROM events WHERE at >= ? GROUP BY agent`).all(since) as any[]).map((r) => ({
    agent: r.agent,
    ...totals(r),
  }));
  const byModel = (db.prepare(`SELECT agent, model, ${TOTALS} FROM events WHERE at >= ? GROUP BY agent, model`).all(since) as any[])
    .map((r) => ({ agent: r.agent, model: r.model, ...totals(r) }))
    .sort((a, b) => b.total - a.total);
  return { since, total, byAgent: byAgent.sort((a, b) => b.total - a.total), byModel };
}

/** The last `limit` rows of a session's conversation, read from its transcript. */
export function conversation(db: Db, engine: Engine, key: string, limit = 300): ConversationItem[] | null {
  if (key.startsWith("antigravity:")) return antigravityConversation(key.slice("antigravity:".length), limit);
  if (key.startsWith("grok-bot:")) return grokBotConversation(key.slice("grok-bot:".length))?.slice(-limit) ?? null;
  const row = db.prepare("SELECT agent, file FROM sessions WHERE key = ?").get(key) as any;
  if (!row?.file) return null;
  const agent = engine.agent(row.agent);
  if (!agent?.items) return [];
  let text: string;
  try {
    text = readText(row.file).toString("utf8");
  } catch {
    return [];
  }
  const items: ConversationItem[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const at = offset;
    offset += Buffer.byteLength(line, "utf8") + 1;
    if (!line.trim()) continue;
    try {
      items.push(...agent.items(JSON.parse(line), at));
    } catch {
      // a broken line
    }
  }
  return joinChunks(items).slice(-limit);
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
