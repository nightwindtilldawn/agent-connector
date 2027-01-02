// Grok Bot, the desktop app: its bots as sessions, their conversations and
// the account's weekly quota, all from the cache the app keeps for itself
// in %APPDATA%\Grok Bot\sand-client-persistence. Each cache entry is one file
// named by its key in base32; the file holds the key as a JSON string on its
// first line and {schemaVersion, value} after it. Authentication files are
// never opened. Rules follow agent-hud-open's
// src/crates/agents/src/grok/{cache,bot,account}.rs.
//
// The cache is rewritten whole, not appended, so it is read here directly
// rather than through the engine's line reader. The bots' tokens are kept
// only on Cursor's servers (the reference reads them with Cursor's sign-in),
// so Grok Bot sessions show no token counts.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { NativeReleaseView, SessionView, TokenTotals } from "../api-types.ts";
import { cursorCacheLifetime, cursorQuota } from "../grok-usage.ts";
import { logOnce } from "../log-once.ts";
import { clampPercent, type QuotaReader, type QuotaReading } from "../quotas.ts";
import type { ConversationItem } from "./types.ts";

export const grokBotDir = () =>
  process.env.GROK_BOT_DIR ?? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "Grok Bot", "sand-client-persistence");

const ACCOUNT_KEY = "sand.client.slice.client-meta.account-slot";
const PREFIX = "sand.client.slice.account.";
const LIMIT = 64 * 1024 * 1024;
/** A bot's turn counts as working until it has been quiet this long. */
const QUIET_MS = 30_000;
const B32 = "abcdefghijklmnopqrstuvwxyz234567";

export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let buffer = 0;
  let out = "";
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(buffer << (5 - bits)) & 31];
  return out;
}

/** A key part as the app escapes it: unreserved characters kept, the rest %XX. */
export function component(s: string): string {
  let out = "";
  for (const b of Buffer.from(s, "utf8")) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9\-_!~*'()]/.test(c) ? c : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** The file that holds a key's entry. */
export function cachePath(dir: string, key: string): string {
  const name = `${base32(Buffer.from(key, "utf8"))}.blob`;
  return join(dir, name.length <= 240 ? name : `${base32(createHash("sha256").update(key).digest())}.kblob`);
}

/**
 * A key's value, when its file names that key and holds one of `schemas`. Another schema is refused as if the entry
 * weren't there, and the log says so once: `what` names the entry, because the key holds the account's id.
 */
export function cacheValue(dir: string, key: string, schemas: number[], what: string): any {
  const path = cachePath(dir, key);
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || st.size > LIMIT) return undefined;
    let text = readFileSync(path, "utf8");
    if (text.startsWith('"')) {
      const nl = text.indexOf("\n");
      if (nl < 0 || JSON.parse(text.slice(0, nl)) !== key) return undefined;
      text = text.slice(nl + 1);
    }
    const v = JSON.parse(text);
    const schema = v?.schemaVersion;
    if (schemas.includes(schema)) return v.value;
    const found = typeof schema === "number" ? `schema ${schema}` : "no schema number";
    logOnce(`grok-bot-cache:${what}:${found}`, `[grok-bot] the cached ${what} has a format this version can't read`, found);
    return undefined;
  } catch {
    return undefined;
  }
}

/** The account the app is signed in to ("<provider>|<user>"), or undefined. */
export function grokBotAccount(dir = grokBotDir()): string | undefined {
  const v = cacheValue(dir, ACCOUNT_KEY, [1], "account");
  return typeof v === "string" && v ? v : undefined;
}

const validBot = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const keyOf = (account: string, rest: string) => `${PREFIX}${component(account)}.${rest}`;

export interface BotSession extends SessionView {
  agent: "grok-bot";
  cwd: null;
  client: string;
  state: "running" | "closed";
  reachable: false;
  model: null;
  tokens: Record<keyof TokenTotals, 0>;
}

function transcript(dir: string, account: string, bot: string): any[] {
  const v = cacheValue(dir, keyOf(account, `transcript.replicas.${component(bot)}`), [1], "conversation");
  return Array.isArray(v?.entries) ? v.entries : [];
}

/** Whether a bot's latest turn is still going: streaming, unanswered, or recent. */
export function botTurnRunning(entries: any[], now = Date.now()): boolean {
  let from = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.kind === "message" && entries[i]?.role === "user") {
      from = i;
      break;
    }
  }
  if (from < 0) return false;
  const tail = entries.slice(from);
  const at = Math.max(...tail.map((e) => (typeof e?.timestampMs === "number" ? e.timestampMs : 0)));
  return tail.some((e) => e?.isStreaming === true) || tail.length === 1 || now - at < QUIET_MS;
}

/** The bots in the signed-in account's roster, as sessions. */
export function grokBotSessions(dir = grokBotDir(), botId?: string): BotSession[] {
  const account = grokBotAccount(dir);
  if (!account) return [];
  const roster = cacheValue(dir, keyOf(account, "roster.last-roster"), [4], "bot list");
  const rows: any[] = Array.isArray(roster?.rows) ? roster.rows : [];
  const out: BotSession[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (botId !== undefined && row?.id !== botId) continue;
    if (!validBot(row?.id) || seen.has(row.id) || row.isRemovedFromSidebar === true) continue;
    seen.add(row.id);
    const at = [row.lastActivityAt, row.updatedAt, row.createdAt].find((x) => typeof x === "number") ?? null;
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : null;
    const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : null;
    out.push({
      key: `grok-bot:${row.id}`,
      agent: "grok-bot",
      sessionId: row.id,
      title: name && title && title !== name ? `${name} · ${title}` : (name ?? title),
      cwd: null,
      client: "Grok Bot",
      startedAt: typeof row.createdAt === "number" ? row.createdAt : null,
      updatedAt: at,
      state: botTurnRunning(transcript(dir, account, row.id)) ? "running" : "closed",
      reachable: false,
      model: null,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 },
    });
  }
  // The account may have changed while reading: then nothing is the old one's.
  return grokBotAccount(dir) === account ? out : [];
}

/** One bot's conversation, from its transcript replica. */
export function grokBotConversation(bot: string, dir = grokBotDir()): ConversationItem[] | null {
  const account = grokBotAccount(dir);
  if (!account || !validBot(bot)) return null;
  const items: ConversationItem[] = [];
  for (const e of transcript(dir, account, bot)) {
    const id = String(e?.id ?? `seq${e?.seq}`);
    const at = typeof e?.timestampMs === "number" ? e.timestampMs : undefined;
    const m = e?.message;
    if (e?.kind === "message" && typeof e.content === "string") {
      items.push({ id, role: e.role === "user" ? "user" : "assistant", at, text: e.content });
    } else if (e?.kind === "send-message" && m?.type === "text" && typeof m.content === "string") {
      items.push({ id, role: "assistant", at, text: m.content });
    } else if (e?.kind === "send-message" && m?.type === "widget") {
      const w = m.widget ?? {};
      const options = Array.isArray(w.options) ? w.options.map((o: any) => `• ${o?.label ?? o?.value ?? ""}`).join("\n") : "";
      items.push({ id, role: "assistant", at, text: [w.prompt, options].filter(Boolean).join("\n") });
    } else if (e?.kind === "send-message" && m?.type === "connector") {
      items.push({ id, role: "assistant", at, tool: { name: `connect ${m.connector ?? "app"}` } });
    } else if (e?.kind === "send-message" && m?.type === "attachment") {
      items.push({ id, role: "assistant", at, tool: { name: "attachment", input: m.file_name } });
    } else if (e?.kind === "user-attachment") {
      items.push({ id, role: "user", at, text: `📎 ${e.file_name ?? "attachment"}` });
    } else if (e?.kind === "event" && e.event?.type) {
      items.push({ id, role: "assistant", at, tool: { name: String(e.event.type), input: e.event.automationName ?? e.event.action } });
    }
  }
  return items;
}

// 1.1.0 and later write schema 3 (prepaid-balance fields added); earlier ones 2.
const weeklyCache = (dir: string, account: string) => cacheValue(dir, keyOf(account, "weekly-usage.cache"), [3, 2], "weekly usage");

/** Included models share a weekly pool on unified plans. Never infer that
 * from a CLI login, a plan label, a legacy monthly pool or a team seat. */
export function grokBuildAllowance(view: NativeReleaseView, dir = grokBotDir()): NativeReleaseView["weeklyAllowance"] {
  const account = grokBotAccount(dir);
  if (!account) return;
  const reading = sharedAllowance(view, account, () => weeklyCache(dir, account), Date.now());
  return grokBotAccount(dir) === account ? reading : undefined;
}

function sharedAllowance(view: NativeReleaseView, signedIn: string, load: () => ReturnType<typeof weeklyCache>, now: number) {
  if (view.error) return;
  const choices = view.selected === null ? view.choices : view.choices.filter((c) => c.id === view.selected);
  const account = choices[0]?.account;
  if (
    !account ||
    !/^[a-zA-Z0-9_-]+\|[a-zA-Z0-9_-]+$/.test(account) ||
    choices.some((c) => c.account !== account || c.tenant !== "personal") ||
    !choices.some((c) => c.mode && c.qualified && c.expires > now) ||
    signedIn !== account
  )
    return;
  const v = load();
  const u = v?.reading?.usage;
  if (
    v?.kind !== "present" ||
    v.selectedTeamId !== null ||
    u?.readForTeamId != null ||
    u?.isTeamSeat !== false ||
    u.isSandTrial !== false ||
    u.hasNonZeroIncludedLimit !== true ||
    typeof u.unifiedPlanName !== "string" ||
    !/^(?:Plus|Premium|Super|Ultra)$/i.test(u.unifiedPlanName)
  )
    return;
  const { percentUsed: usedPercent, nextResetMs: resetAt } = u;
  const observedAt = v.reading.readAtMs;
  if (
    !Number.isFinite(usedPercent) ||
    usedPercent < 0 ||
    usedPercent > 100 ||
    !Number.isSafeInteger(observedAt) ||
    observedAt <= 0 ||
    observedAt > now ||
    !Number.isSafeInteger(resetAt) ||
    resetAt <= observedAt ||
    resetAt > observedAt + 7 * 86_400_000 ||
    !Number.isSafeInteger(v.expiresAtMs) ||
    v.expiresAtMs <= observedAt
  )
    return;
  // Expired usage remains a dated observation only while the account and
  // reviewed setup still match. Never keep a second cache across sign-outs.
  const historyUntil = Math.max(...choices.filter((c) => c.mode && c.qualified && Number.isSafeInteger(c.expires)).map((c) => c.expires));
  const validUntil = Math.min(v.expiresAtMs, resetAt, observedAt + 86_400_000, historyUntil);
  if (historyUntil > now) return { observedAt, validUntil, historyUntil, resetAt, usedPercent };
}

/** Grok Bot's personal weekly quota, as the app last read it. */
export const grokBotQuota = (dir?: string): QuotaReader => ({
  agent: "grok-bot",
  everyMs: 60_000, // a local file: cheap to look at
  async read(): Promise<QuotaReading | null> {
    const d = dir ?? grokBotDir();
    const account = grokBotAccount(d);
    if (!account) return null; // not installed or signed out: show nothing
    const reading = botReading(weeklyCache(d, account), Date.now());
    return grokBotAccount(d) === account ? reading : null;
  },
});

function botReading(v: ReturnType<typeof weeklyCache>, now: number): QuotaReading {
  const base = { agent: "grok-bot", source: "Grok Bot's cache" } as const;
  if (!v) return { ...base, windows: [], observedAt: null, error: "Grok Bot hasn't cached its quota yet; open Grok Bot to refresh it." };
  if (v.kind !== "present" || v.selectedTeamId != null)
    return { ...base, windows: [], observedAt: null, notice: "Grok Bot has no personal weekly limit for this account or team." };
  const observed = v.reading?.readAtMs;
  const u = v.reading?.usage ?? {};
  const trial = u.isSandTrial === true;
  if (typeof u.isSandTrial !== "boolean" || u.isTeamSeat === true || u.readForTeamId != null || (u.hasNonZeroIncludedLimit !== true && !trial)) {
    return { ...base, windows: [], observedAt: null, notice: "Grok Bot has no personal weekly limit for this account or team." };
  }
  const used = u.percentUsed;
  if (!Number.isFinite(used) || used < 0 || used > 100 || !Number.isSafeInteger(observed) || observed <= 0 || observed > now) {
    return { ...base, windows: [], observedAt: null, notice: "Grok Bot has no reliable usage reading." };
  }
  const fresh = now - observed < 86_400_000 && Number.isSafeInteger(v.expiresAtMs) && v.expiresAtMs > now;
  const reset = Number.isSafeInteger(u.nextResetMs) ? u.nextResetMs : null;
  const windows = [
    {
      id: "weekly",
      name: trial ? "Trial usage" : "Weekly usage",
      short: trial ? "Trial" : "Week",
      usedPercent: used,
      resetAt: reset,
      windowSeconds: trial ? null : 7 * 86400,
    },
  ];
  const cap = u.onDemand?.limitCents;
  const extra = u.onDemand?.usedCents;
  if (typeof cap === "number" && cap > 0 && typeof extra === "number") {
    windows.push({
      id: "extra",
      name: `Extra usage · $${(extra / 100).toFixed(2)} of $${(cap / 100).toFixed(2)}`,
      short: "Extra",
      usedPercent: clampPercent((extra / cap) * 100),
      resetAt: reset,
      windowSeconds: null,
    });
  }
  const plan = [u.unifiedPlanName, u.grokPlanLabel].find((p) => typeof p === "string" && p && p !== "No plan");
  return {
    ...base,
    account: { plan },
    windows,
    observedAt: observed,
    error: fresh ? undefined : "Grok Bot's cached quota is more than a day old; open Grok Bot to refresh it.",
  };
}

// The scheduled Bot reader can be a minute behind a file-change notification.
// Project both desktop rows from one snapshot, without refreshing the CLI,
// persisting a second observation or deriving Cursor access from the Bot row.
type DisplayQuota = QuotaReading & { freshUntil?: number; lastUsedPercent?: number; staleNotice?: string };
export function desktopGrokQuotas(list: QuotaReading[], view?: NativeReleaseView, dir = grokBotDir()): DisplayQuota[] {
  const showBot = list.some((q) => q.agent === "grok-bot");
  if (!view && !showBot) return list;
  const others: DisplayQuota[] = list.filter((q) => q.agent !== "grok-bot");
  const account = grokBotAccount(dir);
  if (!account) return others;
  const v = showBot ? weeklyCache(dir, account) : undefined;
  const now = Date.now();
  const shared = view && sharedAllowance(view, account, () => (showBot ? v : weeklyCache(dir, account)), now);
  const bot = showBot && botReading(v, now);
  if (grokBotAccount(dir) !== account) return others;
  if (bot) {
    const weekly = bot.windows[0];
    if (weekly && bot.observedAt != null) {
      // Legacy caches without an expiry provide historical evidence only.
      const expiry = Number.isSafeInteger(v.expiresAtMs) ? v.expiresAtMs : bot.observedAt;
      const freshUntil = Math.min(expiry, weekly.resetAt ?? Infinity, bot.observedAt + cursorCacheLifetime);
      const staleNotice = "Open Grok Bot to update its local reading.";
      others.push({
        ...bot,
        freshUntil,
        staleNotice,
        ...(freshUntil <= now && { error: undefined, notice: staleNotice, windows: [], lastUsedPercent: weekly.usedPercent }),
      });
    } else others.push(bot);
  }
  if (shared) others.push(cursorQuota(shared, now));
  return others;
}
