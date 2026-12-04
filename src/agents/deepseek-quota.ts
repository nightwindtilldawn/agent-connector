// DeepSeek Harness's balance: the wallets of the DeepSeek Platform account the
// Harness is signed in to, from the endpoint the Harness itself asks, with the
// sign-in it keeps in ~/.dsh/.credentials.yaml (record
// `deepseek-account-platform/default`). The token is sent only there, as the
// Harness sends it. Rules follow agent-hud-open's
// src/crates/agents/src/deepseek/platform.rs.
//
// Not read: an API key set in the Harness's settings (the reference reads its
// balance from api.deepseek.com/user/balance), nor keys other agents send to
// DeepSeek.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.ts";
import { isCurrency } from "../balances.ts";
import type { QuotaReader, QuotaReading } from "../quotas.ts";

export const PLATFORM_BALANCE = "https://platform.deepseek.com/api/v0/users/get_user_summary";
const PLATFORM_ORIGIN = "https://platform.deepseek.com";
const RECORD = "deepseek-account-platform/default";

/**
 * Just enough YAML for the credentials file: nested maps by indentation, with
 * plain, single- or double-quoted scalars. Lists, anchors and multi-line
 * values are not read (the file has none).
 */
export function readYamlMaps(text: string): any {
  const root: any = {};
  const stack: Array<{ indent: number; node: any }> = [{ indent: -1, node: root }];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    const m = /^\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:]+?)\s*:(?:\s+(.*))?$/.exec(raw);
    if (!m) continue;
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1].node;
    const key = scalar(m[1]);
    const value = m[2]?.trim();
    if (value === undefined || value === "") {
      parent[key] = {};
      stack.push({ indent, node: parent[key] });
    } else parent[key] = scalar(value);
  }
  return root;
}

function scalar(s: string): any {
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  const plain = s.replace(/\s+#.*$/, "");
  if (/^-?\d+(\.\d+)?$/.test(plain)) return Number(plain);
  if (plain === "true" || plain === "false") return plain === "true";
  if (plain === "null" || plain === "~") return null;
  return plain;
}

/** A wallet amount: decimal or scientific notation, no sign or spaces. */
const amount = (v: unknown) => {
  if (typeof v !== "string" || !v || v.startsWith("+") || /\s/.test(v)) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * The wallets of a get_user_summary answer, each in the currency the Platform
 * reports (any ISO 4217 code). Every topped-up wallet is kept, an empty one
 * too: the Platform lists one per currency, and a wallet that empties must not
 * disappear from under the toolbar's chosen currency. Granted wallets show
 * only while positive.
 */
export function platformBalances(body: any) {
  if (body?.code === 40003) throw new Error("DeepSeek Harness's sign-in is no longer accepted; sign in again in the Harness.");
  if (body?.code !== 0 || body?.data?.biz_code !== 0) throw new Error("DeepSeek Platform balance could not be read.");
  const summary = body.data.biz_data ?? {};
  const out: NonNullable<QuotaReading["balances"]> = [];
  for (const [kind, field, label] of [
    ["normal", "normal_wallets", "Topped-up balance"],
    ["bonus", "bonus_wallets", "Granted balance"],
  ] as const) {
    const wallets = summary[field];
    if (!Array.isArray(wallets)) throw new Error("DeepSeek Platform balance has an unsupported format.");
    for (const w of wallets) {
      const currency = w?.currency;
      const value = amount(w?.balance);
      if (!isCurrency(currency) || value === undefined) throw new Error("DeepSeek Platform balance has an unsupported amount or currency.");
      if (kind === "bonus" && value <= 0) continue;
      out.push({ id: `${kind}:${currency}`, label, amount: value, currency, pool: kind });
    }
  }
  return out;
}

/**
 * Which account the balances belong to. The Platform's answer names none, so
 * this is the sign-in: a digest of its token, never the token. Signing in again
 * starts the references afresh, which is safer than sharing them with what may
 * be another account.
 */
export const signInId = (token: string) => `sign-in:${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;

export const deepseekQuota = (fetchImpl: typeof fetch = fetch): QuotaReader => ({
  agent: "deepseek",
  everyMs: 10 * 60_000, // a balance changes slowly
  async read(): Promise<QuotaReading | null> {
    let creds: any;
    try {
      creds = readYamlMaps(readFileSync(join(config.dshHome, ".credentials.yaml"), "utf8"));
    } catch {
      return null; // DeepSeek Harness isn't here or not signed in
    }
    const record = creds?.records?.[RECORD];
    if (!record) return null;
    const token = record.payload?.token;
    if (
      record.kind !== "grant" ||
      record.payload?.version !== 1 ||
      record.payload?.issuer !== PLATFORM_ORIGIN ||
      typeof token !== "string" ||
      !/^[\x21-\x7e]+$/.test(token)
    ) {
      return {
        agent: "deepseek",
        windows: [],
        observedAt: null,
        source: "DeepSeek Platform",
        error: "DeepSeek Platform sign-in has an unsupported format or issuer.",
      };
    }
    const res = await fetchImpl(PLATFORM_BALANCE, {
      headers: {
        "x-dsh-auth-token": token,
        "x-client-platform": process.platform === "darwin" ? "desktop-mac" : process.platform === "win32" ? "desktop-win" : "web",
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401) throw new Error("DeepSeek Harness's sign-in is no longer accepted; sign in again in the Harness.");
    if (!res.ok) throw new Error(`DeepSeek Platform balance: HTTP ${res.status}`);
    const balances = platformBalances(await res.json());
    return {
      agent: "deepseek",
      account: { id: signInId(token), label: "DeepSeek Platform" },
      windows: [],
      balances,
      observedAt: Date.now(),
      source: "DeepSeek Platform",
    };
  },
});
