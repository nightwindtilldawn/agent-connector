// Windows-only native client compatibility qualification. See docs/claude-compatibility.md.
//
//   node experiments/claude-qualification/compat-qualify.mjs [--genuine] [--recheck] [--record]
//   node experiments/claude-qualification/compat-qualify.mjs --codex [--recheck] [--record]
//   node experiments/claude-qualification/compat-qualify.mjs --codex --surface=message_user [--recheck]
//
// Identifies the installed native client by digest. In a disposable copy of this checkout, registers it as a
// candidate and runs every applicable native check against it. The candidate is never registered in this checkout
// unless all checks pass and `--record` is given. Claude genuine arms and recording are blocked until included-only
// execution can be enforced. A refused native surface, recipient or permission is reported as a
// material change for the owner; any other failure needs investigation.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { codexExecutable } from "../../src/agents/codex-hook-review.ts";
import { installedClaudeExecutable } from "../../src/knowledge/claude-read-launch.ts";
import { requireClaudeSubscriptionBilling } from "../../src/knowledge/claude-subscription.ts";
import { classifyQualificationFailure, fileSha256, parseQualifiedBuilds } from "../../src/knowledge/qualified-builds.ts";
import { CODEX_BUILD_VERSION, parseCodexLoopbackBuilds } from "../../src/knowledge/codex-surface.ts";
import { stopTree } from "../../src/knowledge/process-tree.ts";
import { completeCodexEvidence, requestedSurface } from "../codex-qualification/generated-evidence.ts";

const flags = new Set(process.argv.slice(2));
const known = ["--genuine", "--recheck", "--record", "--codex", "--surface=message_user"];
if (process.platform !== "win32" || [...flags].some((f) => !known.includes(f)) || flags.size !== process.argv.length - 2)
  throw Error("Run on Windows with any of " + known.join(", ") + ".");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const codex = flags.has("--codex");
const surface = requestedSurface(codex, flags);
// Codex serves only the generated loopback recipient so far, so its generated arms are the full qualification.
// Genuine Codex arms will need the owner's dedicated Codex profile.
if (codex && flags.has("--genuine")) throw Error("Codex has generated arms only.");
if (flags.has("--genuine")) requireClaudeSubscriptionBilling("launch");
const harness = codex ? "codex" : "claude";
const registryFile = join("src", "knowledge", `${harness}-builds.json`);
const registryPath = join(repo, registryFile);
const scripts = join("experiments", `${harness}-qualification`);
const evidenceDir = `experiments/${harness}-qualification/compatibility/`;
const versionPattern = codex ? CODEX_BUILD_VERSION : undefined;

const claudeGenerated = [
  ["workbench read", "workbench-read-check.mjs"],
  ["workbench observation", "workbench-read-check.mjs", "observe"],
  ["workbench shutdown", "workbench-shutdown-check.mjs"],
  ["owner task", "native-owner-task-check.mjs"],
  ["owner stop", "native-owner-task-check.mjs", "--loopback-owner-stop"],
  ["owner expiry", "native-owner-task-check.mjs", "--loopback-owner-expiry"],
  ["admission and negative controls", "rollout-admission-check.mjs", "--subscription-profile"],
];
const claudeGenuine = [
  ["subscription preflight", "subscription-smoke.mjs", "--preflight"],
  ["subscription smoke", "subscription-smoke.mjs", "--run-subscription-smoke"],
  ["subscription owner task", "native-owner-task-check.mjs", "--run-subscription-owner-task"],
  ["subscription owner stop", "native-owner-task-check.mjs", "--run-subscription-owner-stop"],
  ["subscription owner expiry", "native-owner-task-check.mjs", "--run-subscription-owner-expiry"],
  ["subscription observation", "workbench-read-check.mjs", "--run-subscription-observe"],
];

const generated = codex ? [["app-server adapter", "app-server-check.mjs"]] : claudeGenerated;
const genuine = codex ? [] : claudeGenuine;
if (flags.has("--record") && !codex && !flags.has("--genuine"))
  throw Error("Recording needs every arm, including --genuine: the registry grants subscription use.");

function git(...args) {
  const out = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  if (out.status !== 0) throw Error("git " + args[0] + " failed");
  return out.stdout;
}

function installedVersion(exe) {
  const options = { encoding: "utf8", timeout: 30000, windowsHide: true };
  const out = codex ? generatedCodexVersion(exe, options) :
    spawnSync(exe, ["--version"], { ...options, env: { ...process.env, DISABLE_AUTOUPDATER: "1" } });
  if (out.status !== 0) throw Error("Client version check failed.");
  const match = (codex ? /^codex-cli (\S+)\s*$/ : /^(\d+\.\d+\.\d+) /).exec(out.stdout ?? "");
  if (!match || (versionPattern && !versionPattern.test(match[1]))) throw Error(`Could not read the installed ${harness} version.`);
  return match[1];
}

function generatedCodexVersion(exe, options) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-codex-version-"));
  try {
    for (const folder of ["home","local","roaming","temp","workspace"]) mkdirSync(join(dir, folder));
    const system = process.env.SystemRoot ?? "C:\\Windows";
    return spawnSync(exe, ["--version"], { ...options, cwd: join(dir, "workspace"), env: {
      SystemRoot: system, PATH: join(system, "System32"), USERPROFILE: dir, HOME: dir, CODEX_HOME: join(dir, "home"),
      TEMP: join(dir,"temp"), TMP: join(dir,"temp"), LOCALAPPDATA: join(dir,"local"), APPDATA: join(dir,"roaming"),
    }});
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function installed() {
  if (!codex) return installedClaudeExecutable();
  const found = codexExecutable();
  if (!found) throw Error("Codex is not installed.");
  const exe = realpathSync.native(found);
  return { exe, sha256: await fileSha256(exe) };
}

// A timed-out arm's tree is stopped. If its exit can't be confirmed, its descendants may still run: abort.
function run(cwd, script, args) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [join(scripts, script), ...args], { cwd, windowsHide: true });
    const closed = new Promise((done) => child.once("close", done));
    let output = "";
    const keep = (chunk) => {
      output = (output + chunk).slice(-20000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    const timer = setTimeout(
      async () => {
        timedOut = true;
        // The kill and the exit confirmation share one deadline. Unconfirmed, descendants may still run: abort.
        // An arm already known to have exited is not killed: its PID no longer proves ownership.
        const exited = child.exitCode !== null || child.signalCode !== null;
        if (!exited && (await stopTree(child.pid, closed))) resolve({ ok: false, ms: Date.now() - started, reason: "timeout", material: false });
        else reject(Error(`${script} timed out and its process tree could not be confirmed stopped.`));
      },
      10 * 60 * 1000,
    );
    child.on("close", (code) => {
      clearTimeout(timer);
      // A timed-out arm is settled by the stop above, once the whole tree is confirmed stopped.
      if (timedOut) return;
      // A check prints its status summary last, as one line or indented JSON.
      const lines = output.split(/\r?\n/).filter((l) => l.trim() && !/^\[[a-z-]+\]/.test(l));
      let summary = lines.at(-1);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].startsWith("{") && !lines[i].startsWith("[")) continue;
        try {
          summary = JSON.parse(lines.slice(i).join("\n"));
          break;
        } catch {}
      }
      const ok = code === 0 && !(codex && output.includes("[codex-task] protocol refusal:"));
      const failure = ok ? null : classifyQualificationFailure(output);
      resolve({ ok, ms: Date.now() - started, summary: ok ? summary : undefined, reason: failure?.reason ?? null, material: failure?.material ?? false });
    });
  });
}

const { exe, sha256 } = await installed();
const version = installedVersion(exe);
const raw = JSON.parse(readFileSync(registryPath, "utf8"));
const registry = codex ? parseCodexLoopbackBuilds(raw) : parseQualifiedBuilds(raw, versionPattern);
if (!registry.length) throw Error("Missing or malformed client registry.");
const registered = registry.find((b) => b.sha256 === sha256);
if (codex && registered && (registered.toolSurface ?? "legacy") !== surface) throw Error("The requested surface differs from the registered build.");
if (registered && registered.version !== version) throw Error("The registry names this digest with a different version.");
if (!registered && registry.some((b) => b.version === version)) throw Error(`Version ${version} is registered with a different digest. Escalate to the owner.`);
if (registered && !flags.has("--recheck")) {
  console.log(JSON.stringify({ version, sha256, verdict: "registered", evidence: registered.evidence }));
  process.exit(0);
}

const today = new Date().toISOString().slice(0, 10);
const evidence = `${evidenceDir}${version}.json`;
// A full run covers the read and observe arms on every recipient the harness serves.
const entry = { version, sha256, qualified: today, evidence, profiles: ["read", "observe"], ...(surface !== "legacy" && { toolSurface: surface }) };
const revision = git("rev-parse", "HEAD").trim();
// Untracked files are copied too, so they count. The evidence being written doesn't.
const dirty = git("status", "--porcelain").split("\n").some((l) => l.trim() && !l.slice(3).startsWith(evidenceDir));
// Refuse before spending allowance on a run that could not be recorded.
if (dirty && flags.has("--record")) throw Error("Commit every change before recording: the report must name a clean revision.");
const temp = realpathSync.native(tmpdir());
const copy = mkdtempSync(join(temp, `ac-${harness}-compat-`));
const results = [];
try {
  // Tracked and new files only. Ignored state, ledgers and node_modules stay behind.
  for (const file of git("ls-files", "-co", "--exclude-standard", "-z").split("\0").filter(Boolean)) {
    if (!existsSync(join(repo, file))) continue;
    mkdirSync(dirname(join(copy, file)), { recursive: true });
    cpSync(join(repo, file), join(copy, file));
  }
  const install = spawnSync("npm ci --no-audit --no-fund --ignore-scripts", { cwd: copy, shell: true, encoding: "utf8", windowsHide: true });
  if (install.status !== 0) throw Error("npm ci failed in the qualification copy.");
  // Only the candidate is registered in the copy. An arm that launched any other installed build is refused,
  // so a mid-run update cannot be credited to this digest.
  writeFileSync(join(copy, registryFile), JSON.stringify([entry], null, 2) + "\n");
  for (const [name, script, ...args] of [...generated, ...(flags.has("--genuine") ? genuine : [])]) {
    process.stderr.write(`${name}... `);
    let result = await run(copy, script, args);
    if (codex && result.ok && !completeCodexEvidence(result.summary, entry))
      result = { ok: false, ms: result.ms, reason: "incomplete generated evidence", material: false };
    process.stderr.write(result.ok ? "passed\n" : `failed (${result.reason})\n`);
    results.push({ name, command: [script, ...args].join(" "), ...result });
  }
  if ((await installed()).sha256 !== sha256) throw Error("The installed build changed during qualification. Run it again.");
} finally {
  rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const failed = results.filter((r) => !r.ok);
const verdict = !failed.length ? "compatible" : failed.some((r) => r.material) ? "material-change" : "failed";
const report = {
  version,
  sha256,
  checked: today,
  revision,
  dirty,
  genuine: flags.has("--genuine"),
  ...(codex && { surface, recipient: "generated loopback", registered: Boolean(registered) }),
  verdict,
  checks: results.map(({ name, command, ok, ms, summary, reason }) => ({ name, command, ok, ms, ...(ok ? { summary } : { reason }) })),
};
console.log(JSON.stringify(report, null, 2));
if (verdict === "material-change") console.error("The build changed the trusted surface, recipient or permissions. Escalate to the owner; do not register it.");
if (verdict !== "compatible") process.exitCode = 1;
else if (flags.has("--record")) {
  // Evidence must name a clean, reproducible revision. A rejected record leaves the existing evidence untouched.
  if (dirty) throw Error("Commit every change before recording: the report must name a clean revision.");
  mkdirSync(join(repo, evidenceDir), { recursive: true });
  writeFileSync(join(repo, evidence), JSON.stringify(report, null, 2) + "\n");
  if (!registered) writeFileSync(registryPath, JSON.stringify([...registry, entry], null, 2) + "\n");
  else {
    // The pilot capability has its own genuine evidence, which this check doesn't repeat: keep it with its evidence.
    const profiles = [...entry.profiles, ...registered.profiles.filter((p) => p === "pilot")];
    if (registered.profiles.join() !== profiles.join())
      writeFileSync(registryPath, JSON.stringify(registry.map((b) => (b === registered ? { ...b, profiles, evidence } : b)), null, 2) + "\n");
  }
  console.error(`Recorded ${evidence}${registered ? "" : " and registered the build"}. Submit both for independent review.`);
}
