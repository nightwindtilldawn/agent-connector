// Moves files where another program may write them at any moment (ADR 0010, decision 10). Two rules make that safe:
//
//   - Nothing is written over. What is there is taken away by one rename and looked at after that, so a write that came
//     late is in what was taken, and can go back. A file gets its place by a second name, which fails where one is.
//   - Whatever can't be taken back is done on what was just looked at, in the same moment, or it is looked at again.
import { existsSync, linkSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

/** How long a file that another program has open, or keeps writing, is waited for. A scanner or an indexer has it for a moment. */
const BUSY_MS = 5_000;
const BUSY = new Set(["EBUSY", "EPERM", "EACCES"]);
const codeOf = (error: unknown) => (error as { code?: string }).code ?? "";
/** Whether it may be over in a moment: another program has the file open, or is putting a new one in its place. A full drive isn't. */
export const passes = (error: unknown): boolean => BUSY.has(codeOf(error)) || codeOf(error) === "ENOENT";

/** The clock that files are stamped by moves in steps of up to 16 ms: of two writes within one, the second can't be seen. */
const STEP_MS = 50;

/** Which file is there, and when it was last touched. It isn't read, so this takes no time. Null: there is none. */
function mark(path: string): { is: string | null; fresh: boolean } {
  const at = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!at) return { is: null, fresh: false };
  const { dev, ino, size, mtimeNs, ctimeNs, ctimeMs } = at;
  return { is: [dev, ino, size, mtimeNs, ctimeNs].join(" "), fresh: Math.abs(Date.now() - Number(ctimeMs)) < STEP_MS };
}

/** What each of these files is at this moment, to tell later whether anybody touched one. */
export const marks = (files: readonly string[]): string => JSON.stringify(files.map((file) => [file, mark(file).is]));

/**
 * Does `act`, which doesn't wait, on nothing but what `look` has just found right. Looking reads, and that takes time: so
 * right before `act` each of these files has to be the one that was there when the look began. Where one isn't, or another
 * program has one open, all of it is looked at again. `look` throws where something is wrong, and then nothing is done.
 */
export async function onSight(files: readonly string[], look: () => Promise<void>, act: () => void): Promise<void> {
  for (const end = Date.now() + BUSY_MS; ; await wait(100)) {
    const before = files.map(mark);
    let touched = files.filter((_, i) => before[i]!.fresh);
    if (!touched.length) {
      await look();
      touched = files.filter((file, i) => mark(file).is !== before[i]!.is);
    }
    if (touched.length) {
      if (Date.now() > end) throw new Error(`Another program keeps writing ${touched.join(", ")}.`);
      continue;
    }
    try {
      return act();
    } catch (error) {
      if (!BUSY.has(codeOf(error))) throw error;
      if (Date.now() > end) throw new Error(`Another program has it open. (${(error as Error).message})`);
    }
  }
}

/** Gives a file its place, where there is none. It has two names then, and the first can go. */
export function put(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch (error) {
    const code = codeOf(error);
    if (code === "EEXIST") throw new Error(`${to} was made by somebody else at that moment.`);
    if (code === "ENOENT" || BUSY.has(code)) throw error;
    throw new Error(`The drive of ${dirname(to)} can't give a file a second name, and this needs that. (${(error as Error).message})`);
  }
}

/**
 * Which file is there, whatever is in it: the drive's own number of it. It stays when the file is renamed, and a file made
 * anew has another one, also under the same name. Null: there is none.
 */
export function idOf(path: string): string | null {
  const at = statSync(path, { bigint: true, throwIfNoEntry: false });
  return at ? `${at.dev} ${at.ino}` : null;
}
/** Whether two names are of one file. */
export const oneFile = (a: string, b: string): boolean => idOf(a) !== null && idOf(a) === idOf(b);

/** What is wrong with a file that has more names than one, whoever gave it the others. Null: it has one, or isn't there. */
export function otherNames(path: string): string | null {
  const names = statSync(path, { throwIfNoEntry: false })?.nlink ?? 0;
  if (names < 2) return null;
  return `${path} has ${names} names. Whoever has it open by another one would write into it unseen. Take the others away and ask again: fsutil hardlink list "${path}" says where they are.`;
}

/** Takes names away in this very moment. It throws where one stays, as Windows has it while another program has the file open. */
export function unname(...paths: readonly string[]): void {
  for (const path of paths) {
    rmSync(path, { force: true });
    if (existsSync(path)) throw Object.assign(new Error(`${path} is still there.`), { code: "EBUSY" });
  }
}
