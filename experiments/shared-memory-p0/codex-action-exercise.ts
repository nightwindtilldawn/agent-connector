// Generated only. No alternate provider, credentials, input path for cases, or resume.
// Retain original records in a new controller-owned directory outside the checkout.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { actionPanel, type ActionRecord, auditAction, freezeActionPractice, openActionSlot, replayActions } from "./codex-action-controller.ts";
import { CodexReceiverFailure, receiverRuntime, runCodexReceiver } from "./codex-receiver.ts";
import { trialDigest } from "./trial.ts";

const now = () => Math.floor(performance.now());
const hex = /^[a-f0-9]{64}$/;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Unverified generated evidence");
}

function tree() {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: new URL("../../", import.meta.url), encoding: "utf8", windowsHide: true }).trim();
  check(!git("status", "--porcelain", "--untracked-files=all"));
  return git("rev-parse", "HEAD^{tree}");
}

const name = (index: number) => String(index + 1).padStart(2, "0");
function write(dir: string, key: string, value: unknown) {
  trialDigest(value);
  writeFileSync(join(dir, key + ".json"), JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
}

function read(dir: string, key: string) {
  const path = join(dir, key + ".json");
  const st = lstatSync(path);
  check(st.isFile() && st.nlink === 1 && st.size < 16 * 1024 * 1024);
  const bytes = readFileSync(path);
  const value = JSON.parse(bytes.toString("utf8"));
  check(bytes.equals(Buffer.from(JSON.stringify(value) + "\n")));
  return value;
}

function distinct(seen: Set<string>, r: ActionRecord) {
  for (const value of [r.issued.unit, r.issued.enrollment, r.receiver.threadId, r.receiver.turnId, r.receiver.workspaceDigest]) {
    check(!seen.has(value));
    seen.add(value);
  }
}

async function generate(folder: string, signal: AbortSignal) {
  const sourceTree = tree();
  const code = trialDigest(sourceTree);
  const panel = actionPanel(code).digest;
  mkdirSync(folder, { mode: 0o700 });
  write(folder, "panel", { sourceTree, panel });
  check(tree() === sourceTree);
  const seed = randomBytes(32).toString("hex");
  const batch = freezeActionPractice(code, panel, seed);
  const plan = batch.plan.digest;
  write(folder, "allocation", { seed, plan });
  const seen = new Set<string>();
  const evidence: string[] = [];
  for (const [i, slot] of batch.plan.schedule.entries()) {
    const key = name(i);
    write(folder, key + "-start", { plan, blindId: slot.blindId });
    const issued = { unit: randomUUID(), enrollment: randomUUID(), dispatchAtMs: now() };
    let captured: ActionRecord | null = null;
    try {
      signal.throwIfAborted();
      const stop = AbortSignal.any([signal, AbortSignal.timeout(batch.plan.capMs)]);
      const view = openActionSlot(batch, i, issued, stop, now);
      const backgroundMs = now() - issued.dispatchAtMs;
      try {
        const receiver = await runCodexReceiver(view.request);
        captured = { issued, receiver, backgroundMs };
      } finally {
        view.close();
      }
      stop.throwIfAborted();
      distinct(seen, captured);
      const { evidenceDigest } = auditAction(batch, i, captured);
      write(folder, key + "-record", captured);
      evidence.push(evidenceDigest);
    } catch (err) {
      write(folder, "stopped", {
        index: i,
        issued,
        captured,
        remaining: batch.plan.schedule.slice(i).map(({ blindId }) => blindId),
        reason: err instanceof CodexReceiverFailure ? err.phase : signal.aborted ? "cancelled" : "unverified",
        partial: err instanceof CodexReceiverFailure ? err.partial : null,
      });
      throw err;
    }
  }
  signal.throwIfAborted();
  check(tree() === sourceTree);
  const seal = { sourceTree, panel, seed, plan, evidence };
  write(folder, "seal", seal);
  return trialDigest(seal);
}

function replay(folder: string, root: string) {
  check(hex.test(root) && lstatSync(folder).isDirectory());
  const seal = read(folder, "seal");
  check(trialDigest(seal) === root);
  const { sourceTree, panel, seed, plan, evidence } = seal;
  check(
    sourceTree === tree() &&
      trialDigest({ sourceTree, panel }) === trialDigest(read(folder, "panel")) &&
      trialDigest({ seed, plan }) === trialDigest(read(folder, "allocation")),
  );
  const batch = freezeActionPractice(trialDigest(sourceTree), panel, seed);
  check(plan === batch.plan.digest && readdirSync(folder).length === 3 + 2 * batch.plan.schedule.length);
  const seen = new Set<string>();
  const records = batch.plan.schedule.map(({ blindId }, i) => {
    check(trialDigest(read(folder, name(i) + "-start")) === trialDigest({ plan, blindId }));
    const record: ActionRecord = read(folder, name(i) + "-record");
    distinct(seen, record);
    return record;
  });
  const report = replayActions(batch, records, evidence);
  return { mode: "generated-actions/1", sourceTree, root, ...receiverRuntime, ...report, formalRun: false };
}

export function parsePracticeArgs(args: string[]) {
  const [mode, folder, root] = args;
  check(folder && !folder.startsWith("-") && ((mode === "--generated" && args.length === 2) || (mode === "--replay" && args.length === 3 && hex.test(root))));
  return { mode, folder, root };
}

if (import.meta.main) {
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  try {
    const { mode, folder, root } = parsePracticeArgs(process.argv.slice(2));
    const retained = mode === "--generated" ? await generate(folder, stop.signal) : root;
    console.log(JSON.stringify(replay(folder, retained), null, 2));
  } catch (error) {
    console.error("Generated exercise stopped. Preserve any private records. No resume or scoring.", error instanceof CodexReceiverFailure ? error.phase : "");
    process.exitCode = 1;
  }
}
