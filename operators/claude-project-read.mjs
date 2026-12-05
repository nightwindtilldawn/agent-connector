// The terminal owns cancellation. Run the HTTP server in a worker so its ordinary
// process-level signal handlers cannot preempt the authenticated stop and cleanup.
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { attemptStatus, finishAttempt, pilotParent } from "./project-read-reservation.mjs";

const runFlag = "--run-approved-project-read";
const exact = flag => process.argv.length === 3 && process.argv[2] === flag;

async function supervisor() {
  if (exact("--status")) {
    console.log(JSON.stringify({ projectRead: await attemptStatus(await pilotParent()) }));
    return;
  }
  if (!exact(runFlag)) throw Error("Expected operator flag.");
  const env = {};
  for (const name of ["SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATH", "PATHEXT", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP",
    "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]) if (process.env[name]) env[name] = process.env[name];
  const worker = new Worker(new URL(import.meta.url), { argv: [runFlag], env, stdout: true, stderr: true });
  worker.stdout.resume();
  worker.stderr.resume();
  const stop = () => worker.postMessage("stop");
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(signal, stop);
  console.log("Agent Connector project read is starting. Press Ctrl+C to stop.");
  let report;
  try {
    worker.on("message", message => { report = message; });
    const code = await new Promise((resolve, reject) => { worker.once("error", reject); worker.once("exit", resolve); });
    if (code !== 0 || !report) throw Error("Operator worker unavailable.");
    console.log(JSON.stringify(report));
    if (report.state !== "completed") process.exitCode = 1;
  } finally {
    for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.off(signal, stop);
  }
}

async function execute() {
  const stop = new AbortController();
  parentPort.on("message", action => { if (action === "stop") stop.abort(); });
  let report = { state: "incomplete" };
  let reservation;
  let stage = "preflight";
  try {
    if (!exact(runFlag) || process.platform !== "win32") throw Error("Unexpected runtime.");
    const temp = await realpath(tmpdir());
    const root = await mkdtemp(join(temp, "ac-pilot-native-"));
    Object.assign(process.env, {
      AGENT_CONNECTOR_DATA: join(root, "engine"), CLAUDE_CONFIG_DIR: join(root, "empty-claude"),
      CODEX_HOME: join(root, "empty-codex"), DSH_HOME: join(root, "empty-dsh"), GROK_HOME: join(root, "empty-grok"),
      GROK_BOT_DIR: join(root, "empty-bot"), ANTIGRAVITY_HOME: join(root, "empty-antigravity"),
    });
    const { runProjectRead } = await import("./project-read-runtime.mjs");
    const { removeOwnerFixture } = await import("../experiments/claude-qualification/owner-task-cleanup.mjs");
    let stopped = true;
    try {
      await mkdir(process.env.AGENT_CONNECTOR_DATA);
      report = await runProjectRead(root, process.env.AGENT_CONNECTOR_DATA, stop.signal, value => { stopped = value; }, dir => {
        reservation = dir;
        stage = "reserved";
      }, value => { stage = value; });
    } finally {
      const prior = stage;
      stage = "cleanup";
      await removeOwnerFixture(root, temp, stopped);
      stage = prior;
    }
  } catch {
    report = { state: "incomplete", stage, consumed: Boolean(reservation) }; // No raw errors or unverified answers.
  } finally {
    if (reservation) {
      try { await finishAttempt(reservation, report.state); }
      catch { report = { state: "incomplete" }; }
    }
    parentPort.postMessage(report);
    parentPort.close();
  }
}

if (import.meta.main) {
  try { if (isMainThread) await supervisor(); else await execute(); }
  catch { console.error("Project read unavailable. Use --status to inspect the dedicated pilot reservation."); process.exitCode = 1; }
}
