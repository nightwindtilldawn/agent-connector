// Exchange rates for approximate summaries only: the European Central Bank's
// euro reference rates, one set per working day. Asked for only when the user
// turns conversion on in the page, and never needed for a balance or a ring.
// Each day's rates are kept in fx-rates.json, so spending on a past day keeps
// that day's rate after it drops out of the ECB's 90-day file.
import { join } from "node:path";
import { readJsonFile, writeJsonFile } from "./json-file.ts";

export const ECB_RATES = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml";
export const ECB_SOURCE = "European Central Bank euro reference rates";

/** Rates by ECB date ("2026-12-03"): units of each currency per 1 EUR (EUR itself is 1). */
export type RateTable = Record<string, Record<string, number>>;

export interface FxAnswer {
  source: string;
  url: string;
  /** When the ECB file was last fetched; null when it never was. */
  fetchedAt: number | null;
  rates: RateTable;
  /** Why the last fetch failed; the rates are then the ones kept. */
  error?: string;
}

/** The days and rates of an ECB eurofxref XML file. */
export function parseEcb(xml: string): RateTable {
  const out: RateTable = {};
  const days = xml.split(/<Cube\s+time=/).slice(1);
  for (const part of days) {
    const day = /^["'](\d{4}-\d{2}-\d{2})["']/.exec(part)?.[1];
    if (!day) continue;
    const rates: Record<string, number> = { EUR: 1 };
    for (const m of part.matchAll(/<Cube\s+currency=["']([A-Z]{3})["']\s+rate=["']([0-9.eE+-]+)["']/g)) {
      const r = Number(m[2]);
      if (Number.isFinite(r) && r > 0) rates[m[1]] = r;
    }
    if (Object.keys(rates).length > 1) out[day] = rates;
  }
  if (!Object.keys(out).length) throw new Error("The ECB rates file had no rates.");
  return out;
}

/** How long fetched rates are used before asking the ECB again (it publishes once a working day). */
const FRESH_MS = 6 * 3_600_000;
/** Days of rates kept. */
const KEEP_DAYS = 400;

export class FxRates {
  private readonly file: string;
  private table: RateTable = {};
  private fetchedAt: number | null = null;
  private error: string | undefined;
  private running: Promise<void> | null = null;
  /** No fetch before this: fresh rates, or a failure a moment ago. */
  private nextTry = 0;

  private readonly fetchImpl: typeof fetch;

  constructor(dataDir: string, fetchImpl: typeof fetch = fetch) {
    this.fetchImpl = fetchImpl;
    this.file = join(dataDir, "fx-rates.json");
    // A corrupt file is moved aside (json-file.ts) and the rates are fetched again when asked.
    const read = readJsonFile(this.file);
    const v: any = read.state === "ok" ? read.value : null;
    if (v?.rates && typeof v.rates === "object") this.table = v.rates;
    if (typeof v?.fetchedAt === "number") this.fetchedAt = v.fetchedAt;
  }

  /** The rates from `since` (a day) on, fetched again when the kept ones are old. A failure keeps the old ones. */
  async get(since: string, now = Date.now()): Promise<FxAnswer> {
    if (now >= this.nextTry && (!this.fetchedAt || now - this.fetchedAt > FRESH_MS)) {
      this.running ??= this.fetch(now).finally(() => (this.running = null));
      await this.running;
    }
    const rates: RateTable = {};
    // One earlier day too: a weekend or holiday uses the working day before it.
    const days = Object.keys(this.table).sort();
    const before = days.filter((d) => d < since).pop();
    for (const d of days) if (d >= since || d === before) rates[d] = this.table[d];
    return { source: ECB_SOURCE, url: ECB_RATES, fetchedAt: this.fetchedAt, rates, ...(this.error ? { error: this.error } : {}) };
  }

  private async fetch(now: number) {
    try {
      const res = await this.fetchImpl(ECB_RATES, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const got = parseEcb(await res.text());
      this.table = { ...this.table, ...got };
      const oldest = new Date(now - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
      for (const d of Object.keys(this.table)) if (d < oldest) delete this.table[d];
      this.fetchedAt = now;
      this.nextTry = now + FRESH_MS;
      this.error = undefined;
      try {
        writeJsonFile(this.file, { fetchedAt: now, rates: this.table });
      } catch (e) {
        // The rates are used from memory; past days' rates may be missing after a restart.
        this.error = `Exchange rates couldn't be kept for later (${(e as Error).message}).`;
      }
    } catch (e) {
      this.error = `Exchange rates couldn't be fetched (${(e as Error)?.message ?? e}).`;
      // Don't ask again on every page refresh while offline.
      this.nextTry = now + 10 * 60_000;
    }
  }
}
