// ACP reports the full input (including both caches) and output (including
// reasoning). A completed prompt can contain several calls and several models.
import { object } from "../acp-pipe.ts";
import type { Db } from "../db.ts";
import { logOnce, recovered } from "../log-once.ts";

export function usageCounts(u: Record<string, unknown>) {
  const {
    inputTokens: input,
    outputTokens: output,
    reasoningTokens: reasoning = 0,
    cachedReadTokens: read = u.cacheReadTokens === undefined ? 0 : u.cacheReadTokens,
    cacheCreationTokens: write = 0,
    modelCalls: calls = 0,
  } = u;
  if (u.cacheReadTokens !== undefined && read !== u.cacheReadTokens) return;
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (
    !valid(input) ||
    !valid(output) ||
    !valid(reasoning) ||
    !valid(read) ||
    !valid(write) ||
    !valid(calls) ||
    read + write > input ||
    reasoning > output ||
    !valid(input + output)
  )
    return;
  return { input: input - read - write, output, reasoning, cacheRead: read, cacheWrite: write, total: input + output, calls };
}

export function buildUsage(raw: unknown, selected: string) {
  const u = object(raw);
  if (!u) return;
  const totals = usageCounts(u);
  if (!totals?.total) return;
  const models = object(u.modelUsage);
  const entries = Object.entries(models ?? {});
  if (!entries.length && (models || u.modelUsage === undefined)) return { totals, rows: [{ model: selected, ...totals }] };
  // A partial breakdown must never inflate the turn or credit every token
  // to the selected model. Keep the authoritative aggregate unattributed.
  const unknown = { totals, rows: [{ model: "Unknown", ...totals }] };
  if (!entries.length || entries.length > 64) return unknown;
  const rows = [];
  for (const [model, raw] of entries) {
    const row = usageCounts(object(raw) ?? {});
    if (!row || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(model)) return unknown;
    rows.push({ model, ...row });
  }
  for (const k of ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const) if (rows.reduce((n, r) => n + r[k], 0) !== totals[k]) return unknown;
  return { totals, rows };
}

export function recordBuildUsage(db: Db, session: string, prompt: string, { rows }: NonNullable<ReturnType<typeof buildUsage>>) {
  // One atomic statement. Both identifiers are local random IDs. Neither
  // identifies a native conversation, a Workbench session or a CLI transcript.
  const at = Date.now();
  try {
    db.prepare(`INSERT INTO events (key,session,agent,model,at,input,output,reasoning,cache_read,cache_write)
    VALUES ${rows.map(() => "(?,?,'grok-acp',?,?,?,?,?,?,?)").join(",")} ON CONFLICT(key) DO NOTHING`).run(
      ...rows.flatMap((r, i) => [`grok-acp:${prompt}:${i}`, session, r.model, at, r.input, r.output, r.reasoning, r.cacheRead, r.cacheWrite]),
    );
    recovered("grok-acp-usage", "Grok Build usage recording resumed.");
  } catch {
    // An analytics failure must never interrupt delivery or cause a retry.
    logOnce("grok-acp-usage", "Grok Build usage unavailable", "Could not save turn totals");
  }
}
