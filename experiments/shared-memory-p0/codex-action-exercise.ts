// Generated only. No alternate provider, credentials, input path for cases, or resume.
// Retain original records in a new controller-owned directory outside the checkout.
import { execFileSync } from "node:child_process";
import { prepareExecution, runSchedule } from "./codex-execution.ts";
import { studyDeadlineMs } from "../codex-qualification/study-tools.ts";
import { privateStudyDirectory, readStudyJournal } from "./codex-journal.ts";
import { assessCodexReadiness } from "./codex-readiness.ts";
import { randomBytes } from "node:crypto";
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
  const execution = prepareExecution(batch.input).digest;
  write(folder, "allocation", { seed, plan, execution });
  const seen = new Set<string>();
  const evidence: string[] = [];
  const journal = await runSchedule<ActionRecord>(batch.input, { plan, execution }, join(folder, "journal"), signal, {
    async receive(request) {
      const { unit, enrollment, startedAt: dispatchAtMs, signal: stop } = request;
      const issued = { unit, enrollment, dispatchAtMs };
      const view = openActionSlot(batch, evidence.length, issued, stop, now);
      try {
        check(
          request.frame === view.request.frame &&
            request.sha256 === receiverRuntime.executableDigest &&
            request.version === receiverRuntime.version &&
            request.toolLimit === view.request.toolLimit,
        );
        const backgroundMs = now() - dispatchAtMs;
        const left = studyDeadlineMs - (now() - dispatchAtMs);
        check(left > 0);
        const receiver = await runCodexReceiver({ ...view.request, signal: AbortSignal.any([stop, AbortSignal.timeout(left)]) });
        return { issued, receiver, backgroundMs };
      } finally {
        view.close();
      }
    },
    validate(i, issued, record) {
      check(
        i === evidence.length &&
          issued.unit === record.issued.unit &&
          issued.enrollment === record.issued.enrollment &&
          issued.startedAt === record.issued.dispatchAtMs,
      );
      distinct(seen, record);
      evidence.push(auditAction(batch, i, record).evidenceDigest);
      return record;
    },
    failure(error, record) {
      return {
        captured: record ?? null,
        reason: error instanceof CodexReceiverFailure ? error.phase : "unverified",
        partial: error instanceof CodexReceiverFailure ? error.partial : null,
      };
    },
  });
  signal.throwIfAborted();
  check(tree() === sourceTree);
  const seal = { sourceTree, panel, seed, plan, execution, journal, evidence };
  write(folder, "seal", seal);
  return trialDigest(seal);
}

function replay(folder: string, root: string) {
  check(hex.test(root) && lstatSync(folder).isDirectory());
  const seal = read(folder, "seal");
  check(trialDigest(seal) === root);
  const { sourceTree, panel, seed, plan, execution, journal, evidence } = seal;
  check(
    sourceTree === tree() &&
      trialDigest({ sourceTree, panel }) === trialDigest(read(folder, "panel")) &&
      trialDigest({ seed, plan, execution }) === trialDigest(read(folder, "allocation")),
  );
  const batch = freezeActionPractice(trialDigest(sourceTree), panel, seed);
  check(plan === batch.plan.digest && execution === prepareExecution(batch.input).digest && readdirSync(folder).length === 4);
  const view = readStudyJournal(join(folder, "journal"), batch.plan, plan, journal);
  check(view.state === "complete");
  const records = view.finished as ActionRecord[];
  const seen = new Set<string>();
  for (const r of records) distinct(seen, r);
  const readiness = assessCodexReadiness(
    batch.input,
    { plan, execution },
    { recipient: "chatgpt-subscription", role: "full-lookup-and-push", surface: "message_user" },
  );
  const blockers = readiness.blockers.map((b) => b.code);
  check(blockers.includes("public-practice") && blockers.includes("subscription-build") && blockers.includes("pre-execution-zero-spend"));
  const report = replayActions(batch, records, evidence);
  return { mode: "generated-actions/1", sourceTree, root, ...receiverRuntime, ...report, blockers, formalRun: false };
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
    const { mode, folder: requested, root } = parsePracticeArgs(process.argv.slice(2));
    const folder = mode === "--generated" ? privateStudyDirectory(requested) : requested;
    const retained = mode === "--generated" ? await generate(folder, stop.signal) : root;
    console.log(JSON.stringify(replay(folder, retained), null, 2));
  } catch (error) {
    console.error("Generated exercise stopped. Preserve any private records. No resume or scoring.", error instanceof CodexReceiverFailure ? error.phase : "");
    process.exitCode = 1;
  }
}
