// The creator records a disposable folder only while it alone owns all
// handles, or after the last external user has stopped. No prefix scan of the system temp folder or saved paths.
// Built-ins only: also used by the stand-alone deployment command.
import { randomInt } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statfsSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const MiB = 1024 ** 2;
const reserve = 200 * MiB;
const queue = (dataDir: string) => join(realpathSync.native(dataDir), "temporary-cleanup");
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
export const warnCleanup = (error: unknown) => console.warn("[temporary files] Cleanup incomplete:", (error as Error).message);

export function checkTemporarySpace(bytes: number, drive: { bavail: number; bsize: number } = statfsSync(tmpdir())) {
  const free = drive.bavail * drive.bsize;
  const need = bytes + reserve;
  if (!Number.isSafeInteger(need) || bytes < 0 || free < need)
    throw Error(`Insufficient temporary space: need ${Math.ceil(need / MiB)} MiB including reserve, ${Math.floor(free / MiB)} MiB available.`);
  if (free < need + reserve) console.warn("[temporary files] Low free space on the temporary drive.");
}

function identity(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isDirectory() || !s.ino || realpathSync.native(path) !== path) throw Error("Temporary directory redirected.");
  return JSON.stringify([path, String(s.dev), String(s.ino), String(s.birthtimeNs)]);
}

async function discard(path: string, expected: string) {
  for (let tries = 0; ; tries++) {
    if (identity(path) !== expected) throw Error("Temporary directory replaced.");
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (tries === 5 || !code || !["EBUSY", "ENOTEMPTY", "EPERM", "EACCES", "EMFILE", "ENFILE"].includes(code)) throw error;
      await delay(150 * (tries + 1));
    }
  }
}

export function scratch(dataDir: string, kind: "rehearse" | "restores" | "grok", bytes: number) {
  checkTemporarySpace(bytes);
  const base = realpathSync.native(tmpdir());
  const prefix = `ac-${kind}-`;
  const path = mkdtempSync(join(base, prefix));
  const original = identity(path);
  let receipt: string | undefined;
  function register() {
    if (receipt) return;
    try {
      const dir = queue(dataDir);
      mkdirSync(dir, { recursive: true });
      identity(dir);
      const file = join(dir, `${basename(path)}.${process.pid}`);
      writeFileSync(file, original, { flag: "wx", mode: 0o600 });
      receipt = file;
    } catch (error) {
      warnCleanup(error);
    }
  }
  function withdraw() {
    if (!receipt) return;
    unlinkSync(receipt);
    receipt = undefined;
  }
  // A killed copy can leave a full ledger and a journal. Withdraw before
  // exporting or launching another process. Grok may still own a profile.
  if (kind !== "grok") register();
  return {
    path,
    beforeChild: withdraw,
    async release() {
      register();
      await discard(path, original);
      try {
        withdraw();
      } catch (error) {
        warnCleanup(error);
      }
    },
  };
}

// Keep a live or unobservable writer's work, including when a PID was reused.
// Run after the engine has acquired the data folder. Receipts never authorize
// arbitrary directories, unfinished stops, backups or deployment checkpoints.
export async function retryTemporaryCleanup(dataDir: string) {
  try {
    const dir = queue(dataDir);
    try {
      identity(dir);
    } catch (error) {
      if (absent(error)) return;
      throw error;
    }
    const base = realpathSync.native(tmpdir());
    // A fixed first page of locked folders must not starve later releases.
    const names = readdirSync(dir);
    const limit = 32;
    const start = names.length > limit ? randomInt(names.length) : 0;
    let tried = 0;
    for (let i = 0; i < names.length; i++) {
      const name = names[(start + i) % names.length]!;
      const match = /^(ac-(?:rehearse|restores|grok)-[a-zA-Z0-9]{6})\.([1-9]\d*)$/.exec(name);
      if (!match) continue;
      try {
        process.kill(Number(match[2]), 0);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      }
      const receipt = join(dir, name);
      try {
        const file = lstatSync(receipt);
        if (!file.isFile() || file.nlink !== 1 || file.size > 4096) continue;
        const expected = readFileSync(receipt, "utf8");
        const path = join(base, match[1]!);
        if (!expected.startsWith("[" + JSON.stringify(path) + ",")) {
          console.warn("[temporary files] Receipt incomplete or for another temporary folder:", name);
          continue;
        }
        try {
          await discard(path, expected);
        } catch (error) {
          if (!absent(error)) throw error;
        }
        unlinkSync(receipt);
      } catch (error) {
        warnCleanup(error);
      }
      if (++tried === limit) break;
    }
  } catch (error) {
    warnCleanup(error);
  }
}
