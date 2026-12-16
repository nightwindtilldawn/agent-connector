// Private local journal for generated practice only. Caller controls the trusted
// parent directory and its ACLs. Do not publish these files or give them to graders.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { blindIndex, type TrialPlan, trialDigest } from "./trial.ts";

type Kind = "open" | "start" | "finish" | "interrupt" | "seal";
interface JournalView {
  state: "complete" | "incomplete" | "interrupted";
  finished: unknown[];
  active: number | null;
  /** All uncompleted slots, including a started or interrupted slot. */
  remaining: number;
  detail?: unknown;
}

function check(value: unknown): asserts value {
  if (!value) throw Error("Invalid Codex practice journal");
}
// Git cleanliness cannot detect ignored files or an empty output directory. Resolve
// junctions in the trusted existing parent. A linked checkout has a .git file.
export function privateStudyDirectory(folder: string) {
  check(typeof folder === "string" && !!folder.trim());
  const path = resolve(folder);
  const parent = realpathSync.native(dirname(path));
  check(lstatSync(parent).isDirectory() && !!basename(path));
  const target = join(parent, basename(path));
  if (lstatSync(target, { throwIfNoEntry: false })) throw Object.assign(Error("Existing study directory"), { code: "EEXIST" });
  for (let dir = parent; ; dir = dirname(dir)) {
    if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false })) throw Error("Private study output must be outside Git worktrees");
    if (dirname(dir) === dir) break;
  }
  return target;
}

function schedule(plan: TrialPlan, retainedPlan: string) {
  const frozen = structuredClone(plan);
  check(frozen.options.client === "codex" && frozen.options.feeMicrosLimit === 0);
  blindIndex(frozen, retainedPlan);
  return frozen.schedule;
}
const initial = (plan: string) => trialDigest(["codex-practice-journal/1", plan]);
const name = (n: number) => String(n).padStart(4, "0") + ".json";
function encode(previous: string, kind: Kind, index: number, blindId: string | null, payload: unknown) {
  const body = { previous, kind, index, blindId, payload };
  const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return { hash, bytes: Buffer.from(JSON.stringify({ ...body, hash }) + "\n") };
}
function parse(bytes: Buffer) {
  // Parser diagnostics can include private input fragments.
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw Error("Unreadable Codex practice journal");
  }
}

/** Append once. Mark start before dispatch. There is deliberately no recovery
 * writer. A failed write, interrupted session or existing directory cannot resume.
 * Retain the returned seal digest separately from the journal. */
export function createStudyJournal(path: string, plan: TrialPlan, retainedPlan: string) {
  const slots = schedule(plan, retainedPlan);
  const dir = privateStudyDirectory(path);
  mkdirSync(dir, { mode: 0o700 });
  const identity = lstatSync(dir, { bigint: true });
  let previous = initial(retainedPlan);
  let sequence = 0,
    next = 0,
    active = false,
    closed = false;
  function append(kind: Kind, payload: unknown) {
    // Failed writes are terminal, including partial writes with indeterminate durability.
    check(!closed);
    closed = true;
    const current = lstatSync(dir, { bigint: true });
    check(current.isDirectory() && current.ino === identity.ino && current.dev === identity.dev);
    const row = kind === "start" || kind === "finish" || kind === "interrupt";
    const value = structuredClone(payload);
    trialDigest(value);
    check(isDeepStrictEqual(payload, value) && isDeepStrictEqual(value, JSON.parse(JSON.stringify(value))));
    const { hash, bytes } = encode(previous, kind, next, row ? slots[next].blindId : null, value);
    writeFileSync(join(dir, name(sequence)), bytes, { flag: "wx", mode: 0o600, flush: true });
    previous = hash;
    sequence++;
    closed = kind === "seal" || kind === "interrupt";
  }
  append("open", randomUUID());
  return {
    start(index: number) {
      check(!active && index === next && next < slots.length);
      append("start", null);
      active = true;
    },
    finish(index: number, record: unknown) {
      check(active && index === next);
      append("finish", record);
      active = false;
      next++;
    },
    interrupt(index: number, details: unknown) {
      check(active && index === next);
      append("interrupt", details);
    },
    seal(): string {
      check(!active && next === slots.length);
      append("seal", null);
      readStudyJournal(dir, plan, retainedPlan, previous);
      return previous;
    },
  };
}

/** Read-only inspection. A prefix alone cannot prove that no suffix was removed.
 * Only a full chain verified against an independently held root is complete. */
export function readStudyJournal(path: string, plan: TrialPlan, retainedPlan: string, retainedRoot?: string): JournalView {
  const slots = schedule(plan, retainedPlan);
  const dir = resolve(path);
  check(lstatSync(dir).isDirectory());
  const files = readdirSync(dir).sort();
  check(files.length > 0 && files.length <= 2 * slots.length + 2);
  const view: JournalView = { state: "incomplete", finished: [], active: null, remaining: slots.length };
  let previous = initial(retainedPlan);
  for (const [i, file] of files.entries()) {
    check(file === name(i) && view.state === "incomplete");
    const entry = join(dir, file);
    const stat = lstatSync(entry);
    check(stat.isFile() && stat.nlink === 1);
    const bytes = readFileSync(entry);
    const record = parse(bytes);
    check(record && Object.hasOwn(record, "payload"));
    const index = view.finished.length;
    const kind: Kind =
      i === 0 ? "open" : index === slots.length ? "seal" : view.active === null ? "start" : record.kind === "interrupt" ? "interrupt" : "finish";
    if (kind === "open")
      check(typeof record.payload === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(record.payload));
    if (kind === "start" || kind === "seal") check(record.payload === null);
    const expected = encode(previous, kind, index, kind === "open" || kind === "seal" ? null : slots[index].blindId, record.payload);
    check(bytes.equals(expected.bytes));
    previous = expected.hash;
    if (kind === "start") view.active = index;
    if (kind === "finish") {
      view.finished.push(record.payload);
      view.remaining--;
      view.active = null;
    }
    if (kind === "interrupt") {
      view.state = "interrupted";
      view.detail = record.payload;
      view.active = null;
    }
    if (kind === "seal") view.state = "complete";
  }
  check(view.state === "complete" ? previous === retainedRoot : retainedRoot === undefined);
  return view;
}
