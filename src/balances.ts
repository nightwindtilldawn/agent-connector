// Balances in the provider's own currency, and what the toolbar ring measures
// them against. Each pool of money (an account's topped-up or granted wallet,
// in one currency) has its own reference: the highest amount seen in that
// currency since the user last reset it. A ring is balance / reference, both in
// that currency, so an exchange rate never moves a ring or resets a reference.
//
// A pool keeps its place once seen. A wallet the provider lists at zero is a
// confirmed zero; one it stops listing is "not reported", never taken as zero
// and never dropped from the reference, so its disappearance can't make a ring
// look fuller. The user can stop counting a pool that is gone for good.
//
// Observed decreases are what this computer saw a pool's balance go down
// between two readings, by the local day of the later reading, in the pool's
// own currency, kept per pool whether or not the pool is still reported. They
// are not billed spending: expired credits, refunds and adjustments change
// them too, and a top-up between two readings hides what was spent in between.
//
// Nothing here converts currencies, adds currencies together, or guesses which
// wallet a provider charges first: a provider may show the same funds in more
// than one currency.
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "./json-file.ts";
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
  /** What the provider called it when last listed ("Granted balance"). */
  label?: string;
  /** The last amount read. */
  amount: number;
  seenAt: number;
  /** Listed in the account's latest successful reading (a listed zero is a confirmed zero). Older records lack it: listed. */
  reported?: boolean;
  /** The user stopped counting this pool in the ring while it isn't reported; listing it again counts it again. */
  retired?: boolean;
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
  /** The currency the user last chose for each agent: the default for a new sign-in of that agent, when it reports it. */
  toolbarByAgent?: Record<string, string>;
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
  private saved: Saved = { version: 1, pools: {}, toolbar: {}, toolbarByAgent: {} };
  private readonly file: string;
  /** Why the record couldn't be loaded or saved, for the page; null when it's fine. */
  private problem: string | null = null;

  constructor(dataDir: string) {
    this.file = join(dataDir, "balances.json");
    const read = readJsonFile(this.file);
    const v: any = read.state === "ok" ? read.value : null;
    if (v?.version === 1 && v.pools && typeof v.pools === "object") {
      const map = (x: unknown) => (x && typeof x === "object" ? (x as Record<string, string>) : {});
      this.saved = { version: 1, pools: v.pools, toolbar: map(v.toolbar), toolbarByAgent: map(v.toolbarByAgent) };
    } else if (read.state === "corrupt") {
      this.problem = `The saved balance history ${read.error}${read.movedTo ? `; it was kept as ${read.movedTo}` : ""}. References start again.`;
    } else if (read.state === "ok") {
      this.problem = "The saved balance history has an unsupported format. References start again.";
    }
  }

  /** A fresh reading's balances: references, spending, and the toolbar currency when none is kept yet. True when something changed. */
  observe(reading: QuotaReading): boolean {
    if (!reading.balances || !reading.observedAt || reading.error) return false;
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
          label: b.label,
          amount: b.amount,
          seenAt: at,
          reported: true,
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
      if (p.amount !== b.amount || p.reported === false || p.retired || p.label !== b.label) changed = true;
      p.amount = b.amount;
      p.seenAt = at;
      p.label = b.label;
      p.reported = true;
      delete p.retired;
    }
    // Pools of this account the reading doesn't list: not reported, not zero.
    const listed = new Set(
      reading.balances.filter((b) => isCurrency(b.currency) && Number.isFinite(b.amount)).map((b) => poolKey(reading.agent, account, poolOf(b), b.currency)),
    );
    for (const [key, p] of Object.entries(this.saved.pools)) {
      if (p.agent !== reading.agent || p.account !== account || listed.has(key) || p.reported === false) continue;
      p.reported = false;
      changed = true;
    }
    // The toolbar shows one currency per account. Until the user picks one,
    // the first currency shown is kept, so the ring never switches by itself.
    const acct = accountKey(reading.agent, account);
    if (!this.saved.toolbar[acct]) {
      // A new sign-in of the same agent keeps the currency the user chose for it, when this account reports it.
      const chosen = this.saved.toolbarByAgent?.[reading.agent];
      const first =
        reading.balances.find((b) => b.currency === chosen) ??
        reading.balances.find((b) => isCurrency(b.currency) && b.amount > 0) ??
        reading.balances.find((b) => isCurrency(b.currency));
      if (first) {
        this.saved.toolbar[acct] = first.currency;
        changed = true;
      }
    }
    if (changed) this.trim();
    return changed;
  }

  /**
   * The reading with each listed balance's reference, every pool this account
   * has had (listed or not), the observed decreases of all of them, and the
   * account's toolbar currency.
   */
  decorate(reading: QuotaReading, now = Date.now()): QuotaReading {
    if (!reading.balances) return reading;
    const account = reading.account?.id ?? "";
    const since = localDay(now - (SHOWN_DAYS - 1) * 86_400_000);
    const mine = Object.entries(this.saved.pools).filter(([, p]) => p.agent === reading.agent && p.account === account);
    const otherSignIns = new Set(
      Object.values(this.saved.pools)
        .filter((p) => p.agent === reading.agent && p.account !== account)
        .map((p) => p.account),
    ).size;
    const ref = (p: Pool) => ({ amount: p.reference, setAt: p.referenceSetAt, how: p.referenceHow });
    return {
      ...reading,
      toolbarCurrency: this.saved.toolbar[accountKey(reading.agent, account)],
      balances: reading.balances.map((b) => {
        const key = poolKey(reading.agent, account, poolOf(b), b.currency);
        const p = this.saved.pools[key];
        return p ? { ...b, key, reference: ref(p) } : { ...b, key };
      }),
      pools: mine.map(([key, p]) => ({
        key,
        pool: p.pool,
        currency: p.currency,
        label: p.label ?? p.pool,
        amount: p.amount,
        seenAt: p.seenAt,
        reported: p.reported !== false,
        retired: !!p.retired,
        reference: ref(p),
      })),
      decreases: mine
        .flatMap(([key, p]) => Object.entries(p.spent).map(([day, amount]) => ({ key, pool: p.pool, currency: p.currency, day, amount })))
        .filter((d) => d.day >= since)
        .sort((x, y) => x.day.localeCompare(y.day) || x.key.localeCompare(y.key)),
      ...(otherSignIns ? { otherSignIns } : {}),
      ...(this.problem ? { balanceRecordError: this.problem } : {}),
    };
  }

  /** The user's choice of the currency an account's ring shows. */
  setToolbarCurrency(agent: string, account: string, currency: string): string | null {
    if (!isCurrency(currency)) return "A currency is a three-letter code.";
    if (!Object.values(this.saved.pools).some((p) => p.agent === agent && p.account === account && p.currency === currency)) {
      return "That account has no balance in that currency.";
    }
    this.saved.toolbar[accountKey(agent, account)] = currency;
    this.saved.toolbarByAgent = { ...this.saved.toolbarByAgent, [agent]: currency };
    this.save();
    return null;
  }

  /** Starts a pool's reference again from its current amount. */
  resetReference(key: string, now = Date.now()): string | null {
    const p = this.saved.pools[key];
    if (!p) return "No such balance.";
    if (p.reported === false) return "That balance isn't reported now, so it has no current amount to start from.";
    p.reference = Math.max(0, p.amount);
    p.referenceSetAt = now;
    p.referenceHow = "user";
    this.save();
    return null;
  }

  /** Stops counting a pool that isn't reported now in its ring; its history stays. Listing it again counts it again. */
  stopCounting(key: string): string | null {
    const p = this.saved.pools[key];
    if (!p) return "No such balance.";
    if (p.reported !== false) return "Only a balance that isn't reported now can be left out.";
    p.retired = true;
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

  /** Whole-file, crash-safe; a failure keeps the old file and the numbers in memory, and is shown until a save works. */
  private save() {
    try {
      writeJsonFile(this.file, this.saved);
      if (this.problem?.startsWith("Balance history couldn't be saved")) this.problem = null;
    } catch (e) {
      this.problem = `Balance history couldn't be saved (${(e as Error).message}). The numbers shown are kept until the engine stops.`;
    }
  }
}
