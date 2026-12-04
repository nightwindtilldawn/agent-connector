// Balances in the provider's own currency, and what the toolbar ring measures
// them against. Each pool of money (an account's topped-up or granted wallet,
// in one currency) has its own reference: the highest amount seen in that
// currency since the user last reset it. A ring is balance / reference, both in
// that currency, so an exchange rate never moves a ring or resets a reference.
//
// Spending is what this computer saw go down between two readings, by local
// day and in the pool's currency. A top-up between readings hides whatever was
// spent in that gap, so the figures are "observed decreases", not a bill.
//
// Nothing here converts currencies, adds currencies together, or guesses which
// wallet a provider charges first: a provider may show the same funds in more
// than one currency.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { QuotaReading } from "./quotas.ts";

/** A provider-reported ISO 4217 code. Any code is accepted; none is assumed. */
export const isCurrency = (v: unknown): v is string => typeof v === "string" && /^[A-Z]{3}$/.test(v);

/** Days of spending kept: enough for a year's summaries. */
const KEEP_DAYS = 400;
/** Days of spending sent to the page. */
const SHOWN_DAYS = 31;
/** Smaller differences are rounding in the provider's numbers, not spending. */
const EPSILON = 1e-9;

export interface Pool {
  agent: string;
  account: string;
  pool: string;
  currency: string;
  /** The last amount read. */
  amount: number;
  seenAt: number;
  reference: number;
  referenceSetAt: number;
  /** "first": the first amount seen; "highest": a later, higher one; "user": reset by the user. */
  referenceHow: "first" | "highest" | "user";
  /** Observed decreases by local day (YYYY-MM-DD), in this pool's currency. */
  spent: Record<string, number>;
}

interface Saved {
  version: 1;
  pools: Record<string, Pool>;
  /** The currency each account's toolbar ring shows, as chosen (or first shown) and kept. */
  toolbar: Record<string, string>;
}

/** The local calendar day of a time, "2026-12-04". */
export function localDay(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export const accountKey = (agent: string, account = "") => `${agent}|${account}`;
export const poolKey = (agent: string, account: string, pool: string, currency: string) => `${agent}|${account}|${pool}|${currency}`;

type Balance = NonNullable<QuotaReading["balances"]>[number];
const poolOf = (b: Balance) => b.pool ?? b.id;

export class BalanceBook {
  private saved: Saved = { version: 1, pools: {}, toolbar: {} };
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = join(dataDir, "balances.json");
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8"));
      if (v?.version === 1 && v.pools && typeof v.pools === "object") {
        this.saved = { version: 1, pools: v.pools, toolbar: v.toolbar && typeof v.toolbar === "object" ? v.toolbar : {} };
      }
    } catch {} // nothing saved yet, or a bad file: references start again from the next reading
  }

  /** A fresh reading's balances: references, spending, and the toolbar currency when none is kept yet. True when something changed. */
  observe(reading: QuotaReading): boolean {
    if (!reading.balances?.length || !reading.observedAt || reading.error) return false;
    const at = reading.observedAt;
    const account = reading.account?.id ?? "";
    let changed = false;
    for (const b of reading.balances) {
      if (!isCurrency(b.currency) || !Number.isFinite(b.amount)) continue;
      const key = poolKey(reading.agent, account, poolOf(b), b.currency);
      const p = this.saved.pools[key];
      if (!p) {
        this.saved.pools[key] = {
          agent: reading.agent,
          account,
          pool: poolOf(b),
          currency: b.currency,
          amount: b.amount,
          seenAt: at,
          reference: Math.max(0, b.amount),
          referenceSetAt: at,
          referenceHow: "first",
          spent: {},
        };
        changed = true;
        continue;
      }
      if (at <= p.seenAt) continue; // an older reading, already counted
      const drop = p.amount - b.amount;
      if (drop > EPSILON) {
        const day = localDay(at);
        p.spent[day] = (p.spent[day] ?? 0) + drop;
      }
      if (b.amount > p.reference + EPSILON) {
        p.reference = b.amount;
        p.referenceSetAt = at;
        p.referenceHow = "highest";
      }
      if (p.amount !== b.amount) changed = true;
      p.amount = b.amount;
      p.seenAt = at;
    }
    // The toolbar shows one currency per account. Until the user picks one,
    // the first currency shown is kept, so the ring never switches by itself.
    const acct = accountKey(reading.agent, account);
    if (!this.saved.toolbar[acct]) {
      const first = reading.balances.find((b) => isCurrency(b.currency) && b.amount > 0) ?? reading.balances.find((b) => isCurrency(b.currency));
      if (first) {
        this.saved.toolbar[acct] = first.currency;
        changed = true;
      }
    }
    if (changed) this.trim();
    return changed;
  }

  /** The reading with each balance's reference and recent spending, and the account's toolbar currency. */
  decorate(reading: QuotaReading, now = Date.now()): QuotaReading {
    if (!reading.balances?.length) return reading;
    const account = reading.account?.id ?? "";
    const since = localDay(now - (SHOWN_DAYS - 1) * 86_400_000);
    return {
      ...reading,
      toolbarCurrency: this.saved.toolbar[accountKey(reading.agent, account)],
      balances: reading.balances.map((b) => {
        const key = poolKey(reading.agent, account, poolOf(b), b.currency);
        const p = this.saved.pools[key];
        if (!p) return { ...b, key };
        return {
          ...b,
          key,
          reference: { amount: p.reference, setAt: p.referenceSetAt, how: p.referenceHow },
          spent: Object.entries(p.spent)
            .filter(([day]) => day >= since)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([day, amount]) => ({ day, amount })),
        };
      }),
    };
  }

  /** The user's choice of the currency an account's ring shows. */
  setToolbarCurrency(agent: string, account: string, currency: string): string | null {
    if (!isCurrency(currency)) return "A currency is a three-letter code.";
    if (!Object.values(this.saved.pools).some((p) => p.agent === agent && p.account === account && p.currency === currency)) {
      return "That account has no balance in that currency.";
    }
    this.saved.toolbar[accountKey(agent, account)] = currency;
    this.save();
    return null;
  }

  /** Starts a pool's reference again from its current amount. */
  resetReference(key: string, now = Date.now()): string | null {
    const p = this.saved.pools[key];
    if (!p) return "No such balance.";
    p.reference = Math.max(0, p.amount);
    p.referenceSetAt = now;
    p.referenceHow = "user";
    this.save();
    return null;
  }

  private trim() {
    // Kept relative to the newest reading, so a clock far off doesn't empty the record.
    const newest = Math.max(Date.now(), ...Object.values(this.saved.pools).map((p) => p.seenAt));
    const oldest = localDay(newest - KEEP_DAYS * 86_400_000);
    for (const p of Object.values(this.saved.pools)) {
      for (const day of Object.keys(p.spent)) if (day < oldest) delete p.spent[day];
    }
    this.save();
  }

  private save() {
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.saved));
    } catch {} // kept in memory; only the copy for the next start is lost
  }
}
