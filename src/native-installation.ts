// Bindings every installed native client shares, whichever provider it is.
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { within } from "./messaging/projects.ts";
import { fingerprint } from "./native-policy.ts";

/**
 * Pins the local ledger. Database writes change its times, so the NTFS file and its creation are
 * bound: a copy or a replacement cannot replay a report into an empty ledger.
 */
export function ledgerPin(dataDir: string) {
  const ledger = join(dataDir, "ledger.db");
  const read = () => {
    const s = lstatSync(ledger, { bigint: true });
    if (!s.isFile() || !s.ino || s.nlink !== 1n || s.birthtimeNs <= 0n || realpathSync.native(ledger) !== ledger)
      throw Error("An initialized local ledger is required.");
    return fingerprint([String(s.dev), String(s.ino), String(s.birthtimeNs)]);
  };
  const id = read();
  return { id, current: () => read() === id };
}

export const overlapping = (a: string, b: string) => within(a.toLowerCase(), b.toLowerCase()) || within(b.toLowerCase(), a.toLowerCase());
