// Grok CLI's credits: the share of the plan's credits used this period, and
// on-demand use against its cap, from the billing endpoint the CLI itself
// calls, with the sign-in it keeps in ~/.grok/auth.json. The token goes only
// to xAI's own service, as the CLI sends it. Rules follow agent-hud-open's
// src/crates/agents/src/grok/credits.rs.
//
// The token is never refreshed or written. It lives a few hours and the CLI
// renews it whenever it runs, so an expired one is the CLI's ordinary state
// between uses, not a sign-out: the last credits stay until the CLI runs again.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.ts";
import { clampPercent, type QuotaReader, type QuotaReading, type QuotaWindow } from "../quotas.ts";

export const GROK_BILLING = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
export const GROK_SETTINGS = "https://cli-chat-proxy.grok.com/v1/settings";

export interface GrokSignIn {
  name: string;
  key: string;
  expires?: number;
  email?: string;
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const number = (v: unknown) => {
  const n = typeof v === "string" ? Number(v.trim()) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};
/** A proto-JSON number, bare or wrapped as {"val": n}. */
const wrapped = (v: any) => number(v?.val) ?? number(v);

/** A JWT's `exp`, in ms. */
function jwtExpiry(key: string): number | undefined {
  try {
    const claims = JSON.parse(Buffer.from(key.split(".")[1] ?? "", "base64url").toString("utf8"));
    const exp = number(claims?.exp);
    return exp === undefined ? undefined : exp * 1000;
  } catch {
    return undefined;
  }
}

function listedExpiry(at: unknown) {
  if (typeof at === "string") return Date.parse(at);
  const value = number(at);
  return value === undefined ? NaN : value > 1e10 ? value : value * 1000;
}

function signIns(auth: unknown): GrokSignIn[] {
  const out: GrokSignIn[] = [];
  for (const [name, entry] of Object.entries<any>(auth && typeof auth === "object" ? auth : {})) {
    const key = text(entry?.key);
    if (!key || /[\0\r\n]/.test(key)) continue;
    const listed = listedExpiry(entry.expires_at);
    out.push({ name, key, expires: jwtExpiry(key) ?? (Number.isFinite(listed) ? listed : undefined), email: text(entry.email) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The CLI's sign-ins with a token, by entry name. */
export function grokSignIns(home = config.grokHome): GrokSignIn[] {
  try {
    return signIns(JSON.parse(readFileSync(join(home, "auth.json"), "utf8")));
  } catch {
    return [];
  }
}

// Project the existing native login into non-secret facts only. The expiry
// can shorten a prior qualification, never establish or extend one.
export function grokNativePrincipal(auth: unknown, tenant: string) {
  if (!auth || typeof auth !== "object" || Array.isArray(auth) || Object.keys(auth).length !== 1) return;
  const [login] = signIns(auth);
  if (!login?.expires || !Number.isSafeInteger(login.expires) || login.expires <= Date.now()) return;
  const entry = Object.values(auth)[0];
  const user = entry.user_id;
  // Build 2.0.15 signs in through Cursor and keeps that login under one fixed
  // name. Its account ID carries the identity provider, such as "auth0|user".
  const linked = login.name === "cursor::session" && entry.auth_mode === "oidc" && entry.oidc_issuer === "https://cursor.com";
  if (
    typeof user !== "string" ||
    user.length > 128 ||
    !(linked ? /^[a-zA-Z0-9_-]+\|[a-zA-Z0-9_-]+$/ : /^[a-zA-Z0-9_-]+$/).test(user) ||
    (!linked && login.name !== "https://auth.x.ai::" + user) ||
    !text(entry.refresh_token) ||
    entry.api_key !== undefined ||
    entry.apiKey !== undefined ||
    !tenant.trim() ||
    [entry.team_id, entry.team_uuid, entry.tenant_id, entry.workspace_id].some((value) => value !== undefined && value !== tenant)
  )
    return;
  // Either clock can shorten admission. A longer JWT lifetime must not
  // mask a stale or unparseable expiry on the selected local login.
  const expires = entry.expires_at === undefined ? login.expires : Math.min(login.expires, listedExpiry(entry.expires_at));
  if (Number.isSafeInteger(expires) && expires > Date.now()) return { account: user, expires, route: linked ? ("cursor" as const) : ("xai" as const) };
}

/** xAI's product names in the billing answer, as people know them. */
const PRODUCTS: Record<string, string> = { GrokChat: "Grok chat", GrokBuild: "Grok CLI" };

/** The windows of a billing?format=credits answer; null when it names no period. */
export function grokCreditWindows(body: any): QuotaWindow[] | null {
  const c = body?.config;
  const start = Date.parse(c?.currentPeriod?.start);
  const end = Date.parse(c?.currentPeriod?.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const used = c.creditUsagePercent == null ? 0 : number(c.creditUsagePercent);
  if (used === undefined) return null;
  const seconds = Math.round((end - start) / 1000);
  const days = seconds / 86400;
  const [name, short] =
    Math.abs(days - 7) < 0.5
      ? ["Weekly credits · all products", "Week"]
      : days >= 28 && days <= 31.5
        ? ["Monthly credits · all products", "Month"]
        : ["Credits · all products", `${Math.round(days)}d`];
  const windows: QuotaWindow[] = [{ id: "credits", name, short, usedPercent: clampPercent(used), resetAt: end, windowSeconds: seconds }];
  // The same credits by product: grok.com chat (GrokChat), Grok CLI (GrokBuild)…
  // A product with no usagePercent has used none (proto JSON leaves zeros out).
  for (const p of Array.isArray(c.productUsage) ? c.productUsage : []) {
    const product = text(p?.product);
    if (!product) continue;
    const label = PRODUCTS[product] ?? product;
    windows.push({
      id: `product:${product}`,
      name: `of which ${label}`,
      short: label,
      usedPercent: clampPercent(number(p.usagePercent) ?? 0),
      resetAt: end,
      windowSeconds: seconds,
    });
  }
  const cap = wrapped(c.onDemandCap);
  const spent = wrapped(c.onDemandUsed);
  if (cap !== undefined && cap > 0 && spent !== undefined) {
    windows.push({
      id: "on-demand",
      name: `On-demand · ${Math.max(0, spent)} of ${cap} credits`,
      short: "On-demand",
      usedPercent: clampPercent((Math.max(0, spent) / cap) * 100),
      resetAt: end,
      windowSeconds: seconds,
    });
  }
  return windows;
}

/** A request to the CLI's own service, as the CLI sends it. `fetchImpl` is for tests. */
async function get(url: string, key: string, fetchImpl: typeof fetch): Promise<any> {
  const res = await fetchImpl(url, { headers: { authorization: `Bearer ${key}`, "x-xai-token-auth": "xai-grok-cli" }, signal: AbortSignal.timeout(10_000) });
  if (res.status === 401) throw new Error("Grok CLI's sign-in is no longer accepted; run grok to sign in again.");
  if (!res.ok) throw new Error(`Grok CLI's credits: HTTP ${res.status}`);
  return res.json();
}

export const grokQuota = (fetchImpl: typeof fetch = fetch): QuotaReader => ({
  agent: "grok",
  everyMs: 5 * 60_000,
  async read(): Promise<QuotaReading | null> {
    const signIns = grokSignIns();
    if (!signIns.length) return null; // Grok CLI isn't signed in here: show nothing
    const fresh = signIns.find((s) => s.expires === undefined || s.expires > Date.now() + 60_000);
    if (!fresh) {
      return {
        agent: "grok",
        windows: [],
        observedAt: null,
        source: "Grok CLI billing",
        renewalPending: true,
        error: "Grok CLI renews its sign-in the next time it runs; the credits update then.",
      };
    }
    const body = await get(GROK_BILLING, fresh.key, fetchImpl);
    const windows = grokCreditWindows(body);
    if (!windows) throw new Error("Grok CLI's credits have an unsupported format.");
    // The plan's name is worth a second request, not a failed reading.
    const plan = await get(GROK_SETTINGS, fresh.key, fetchImpl).then(
      (s) => text(s?.subscription_tier_display),
      () => undefined,
    );
    return { agent: "grok", account: { label: fresh.email, plan }, windows, observedAt: Date.now(), source: "Grok CLI billing" };
  },
});
