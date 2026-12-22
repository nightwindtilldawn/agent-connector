// Screenshots of every Settings page for visual review (docs/ui-components.md, "Review checklist").
//
// A private engine on synthetic data: an in-memory ledger, empty agent folders in a temporary directory, one
// pair of launchers that are never started, two synthetic integrations that connect nothing, no exchange-rate fetch
// and no model call. The window signs in as the desktop app does (that run's bearer), so it shows what the owner
// sees there: Usage & Billing can be edited, though nothing is ever saved. The page is the build in
// --web (default dist/web), so the same script photographs any revision: build it, then point --web at it.
//
//   node experiments/ui-components/capture.mjs --label after --out <folder> [--web <dist>] [--electron <electron.exe>]
//
// It writes <label>-<theme>-<width>-<page>.png for light and dark, at a wide and a narrow window, and runs the
// keyboard and layout checks in window.cjs. Paths under the user's profile are shown as %USERPROFILE%.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    label: { type: "string", default: "after" },
    out: { type: "string" },
    web: { type: "string", default: "dist/web" },
    electron: { type: "string" },
    checks: { type: "boolean", default: false },
    "compatibility-only": { type: "boolean", default: false },
    "checks-only": { type: "boolean", default: false },
  },
});
if (!args.out) throw Error("--out <folder> is required");
mkdirSync(args.out, { recursive: true });

const dir = mkdtempSync(join(tmpdir(), "ac-ui-preview-"));
for (const variable of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGENT_CONNECTOR_DATA", "GROK_HOME", "DSH_HOME", "GROK_BOT_DIR", "ANTIGRAVITY_HOME"]) {
  process.env[variable] = join(dir, variable);
  mkdirSync(process.env[variable]);
}
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1";

const { openDb } = await import("../../src/db.ts");
const { Engine } = await import("../../src/engine.ts");
const { Requests } = await import("../../src/requests.ts");
const { Integrations } = await import("../../src/messaging/integration.ts");
const { Projects } = await import("../../src/messaging/projects.ts");
const { AgentAccess } = await import("../../src/messaging/access.ts");
const { AgentTools } = await import("../../src/messaging/agent-tools.ts");
const { BindLimiter, Grants } = await import("../../src/messaging/grants.ts");
const { Messenger } = await import("../../src/messaging/messenger.ts");
const { PolicyStore } = await import("../../src/messaging/policy.ts");
const { SessionMemory } = await import("../../src/knowledge/session-memory.ts");
const { LaunchSlot, SessionLauncher } = await import("../../src/session-launcher.ts");
const { Billing } = await import("../../src/billing.ts");
const { scriptedGrokSessionLauncher } = await import("../../src/grok-native-session.ts");
const { LimitStore } = await import("../../src/session-limits.ts");
const { GROK_LAUNCH } = await import("../../src/grok-managed.ts");
const { FxRates } = await import("../../src/fx.ts");
const { startServer } = await import("../../src/server.ts");
const { appBearer } = await import("../../app/engine.mjs");
const { freePort } = await import("../../test/workbench-client.ts");
const electron = args.electron ?? (await import("electron")).default;

const db = openDb(":memory:");
const instance = randomBytes(16).toString("hex");
const workbenchKey = randomBytes(32).toString("hex");
const project = join(dir, "example-project");
mkdirSync(project);
const projects = new Projects(db);
if (!projects.register(project).ok) throw Error("The example project did not register.");
// Two providers for Usage & Billing to list. Neither has sessions, delivery or replies: nothing connects as either.
const integrations = new Integrations({billing:new Billing(db)}).register({ id: "codex", name: "Codex" }).register({ id: "claude", name: "Claude Code" });
const access = new AgentAccess(db);
const tools = new AgentTools();
const agentKey = randomBytes(32).toString("hex");
// The launcher is listed and its limits can be edited; opening it is refused, so no agent ever starts.
const launcher = new SessionLauncher(
  GROK_LAUNCH,
  () => {
    throw Error("This preview never starts a session.");
  },
  new LimitStore(join(dir, "session-limits.json")),
);
// The real disclosure and controls, with a synthetic path, in-memory evidence and an inert launcher.
const { LOCAL_LAUNCH, localDescriptor } = await import("../../src/grok-profiles.ts");
const { ExecutionProfile } = await import("../../src/execution-profile.ts");
const { AuditLog } = await import("../../src/messaging/audit.ts");
const { Registry } = await import("../../src/registry/registry.ts");
const registry = new Registry(db);
if (args["compatibility-only"]) {
  const { sample } = await import("../../test/fixtures/sample-client.ts");
  const { inspectClient } = await import("../../src/client-compatibility.ts");
  const fixture = sample({ after() {} });
  try {
    fixture.machine.version = "1.2.3";
    fixture.machine.stage = false;
    await inspectClient(db, fixture.adapter, fixture.signal.signal, undefined, fixture.checks);
  } finally {
    fixture.db.close();
  }
}
// Exercise billing discovery without enrolling a queue or saving a decision.
const {launcher:ownerPreview} = scriptedGrokSessionLauncher({
  db,registry,integrations,slot:new LaunchSlot(),funding:"provider",changed(){},
  identity:{account:"example",tenant:"personal",signIn:"preview",workspace:realpathSync.native(project),
    model:"grok-4.7",installationIdentity:"preview",build:"example",configuration:"text only",destination:"In-memory ACP responder"},
},{transport:"scripted",read(){},authenticated(){return false;},attach(){throw Error("No preview startup.");},async stop(){}});
const sample = localDescriptor("C:\\Example\\Grok Build\\grok.exe", "preview");
// Desktop setup preview. No installation, stored trust, billing edit or subprocess.
const { profileQuery } = await import("../../src/execution-profile.ts");
const { releaseProfile, operations, trialPrompt } = await import("../../src/grok-native-policy.ts");
const candidate = { installation:sample.installation, version:"2.1.0", model:"grok-example", build:"a".repeat(64),
  file:"b".repeat(64), signIn:"c".repeat(64), directories:"d".repeat(64), home:"C:\\Example\\Profile",
  workspace:"D:\\Example\\Workspace", account:"example", tenant:"personal", expires:Date.now()+3600000 };
const {descriptor} = releaseProfile(candidate);
for(const op of operations) registry.observe({...profileQuery(descriptor,op), value:true,source:{kind:"qualification",id:"preview"}});
const selectedPreview=new SessionLauncher({id:descriptor.id,name:"Grok Build · Trusted Local · Owner session",integration:"grok-acp",help:"One attempt, including failed startup. Copy the exact prompt before starting. The session closes within 60 seconds."},
  ()=>{throw Error("No preview startup.");},undefined,undefined,
  {profile:new ExecutionProfile(descriptor, registry,new AuditLog(db),undefined,"supervised")});
// Synthetic, in-memory owner decisions only. The product exposes no follow-up modes.
const followups = new Map(["owner","collaboration","coding"].map(mode => {
  const {descriptor} = releaseProfile(candidate, mode);
  for(const op of [...operations,...(mode==="collaboration"?["collaboration"]:[])]) {
    registry.observe({...profileQuery(descriptor,op), value:true,source:{kind:"qualification",id:"native-review/1"},validUntil:candidate.expires});
  }
  const profile = new ExecutionProfile(descriptor,registry,new AuditLog(db),undefined,mode==="collaboration"?"supervised-collaboration":"supervised");
  return [mode,new SessionLauncher({id:descriptor.id,name:"Preview",integration:"grok-acp",help:"One supervised session."},
    ()=>{throw Error("No preview startup.");},undefined,undefined,{profile})];
}));
let selected=null;
const nativeReleases={
  view:()=>({provider:"Grok Build",revision:"preview",selected,choices:[{...candidate,id:"sample",qualified:true},
    ...Array.from(followups.keys(),mode=>({...candidate,id:mode,mode,qualified:true}))]}),
  active:()=> selected==="sample" ? selectedPreview : followups.get(selected),
  status:()=>({...candidate,current:true,billingReady:false,...(selected==="sample"?{trialPrompt}:{mode:selected})}),
  async change(input){selected=input.id==="sample"||followups.has(input.id)?input.id:null;},
};
const inertCheck = () => ({ ready: Promise.resolve(), key: () => undefined, ended: () => false, async stop() {}, release() {} });
const offline = new SessionLauncher(
  LOCAL_LAUNCH,
  () => { throw Error("This preview never starts a session."); },
  new LimitStore(join(dir, "session-limits.json")),
  undefined,
  { profile: new ExecutionProfile(sample, registry, new AuditLog(db), inertCheck) },
);
// An inert follow-up card exercises the shared time controls without selecting a native release.
const durationPreview = new SessionLauncher(
  { id: "duration-preview", name: "Native conversation preview", help: "One supervised session. No automatic recovery." },
  () => { throw Error("No preview startup."); },
  undefined, undefined, { durationStore: new LimitStore(join(dir, "session-limits.json")) },
);
const engine = new Engine(db, []);
const port = await freePort();
const policy = new PolicyStore(process.env.AGENT_CONNECTOR_DATA);
// Enrolled for Knowledge, so its page shows Shared Memory and Project Trusted (no session is ever paired).
const { KnowledgeEnrollment } = await import("../../src/knowledge/enrollment.ts");
new KnowledgeEnrollment(db).change({ action: "enroll", id: randomUUID(), root: project });
// Capabilities: three synthetic account readings (one fresh, one two days old, one that reports no plan). The readers
// return fixed values and reach nothing.
const { Quotas } = await import("../../src/quotas.ts");
const { observeReading, readingScope, seedAgents } = await import("../../src/registry/feed.ts");
seedAgents(registry, [
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "grok", name: "Grok" },
]);
const synthetic = (agent, account, observedAt, source, accountSignal) => ({
  agent,
  everyMs: 60_000,
  read: async () => ({ agent, account, accountSignal, windows: [], observedAt, source }),
});
const quotas = new Quotas(
  [
    synthetic("claude", { label: "owner@example.com", plan: "Max" }, Date.now() - 4 * 60_000, "Claude Code engine", "extraOff"),
    synthetic("codex", { label: "owner@example.com", plan: "Plus" }, Date.now() - 2 * 86_400_000, "Codex's last session"),
    synthetic("grok", { label: "owner@example.com" }, Date.now() - 60_000, "Grok CLI billing"),
  ],
  dir,
);
quotas.on("reading", (reading) => observeReading(registry, reading));
await quotas.refresh();
const server = startServer({
  db,
  quotas,
  registry,
  port,
  instance,
  workbenchKey,
  dataDir: process.env.AGENT_CONNECTOR_DATA,
  integrations,
  engine,
  requests: new Requests(),
  webDir: resolve(args.web),
  launchers: [launcher, offline, ownerPreview, durationPreview],
  nativeReleases,
  // Two synthetic integrations, so Project Trusted has providers to show. Nothing connects as either.
  sessionMemory: new SessionMemory(db, () => engine.emit("change"), () => [
    { agent: "codex", name: "Codex", profile: "codex-preview", recipient: "Synthetic Codex thread and local client" },
    { agent: "claude", name: "Claude Code", profile: "claude-preview", recipient: "Synthetic Claude Code process and local client" },
  ]),
  fx: new FxRates(dir, async () => {
    throw Error("offline preview");
  }),
  messaging: {
    projects,
    tools,
    access,
    grants: new Grants(),
    bindLimiter: new BindLimiter(),
    policy,
    messenger: new Messenger(db, integrations, { projects, access, policy: () => policy.get() }),
    agentKey: () => agentKey,
  },
});
await new Promise((r) => server.once("listening", r));
const origin = `http://127.0.0.1:${port}`;
let code = 0;
try {
  const paired = await fetch(`${origin}/api/v1/workbench/pair-codes`, {
    method: "POST",
    headers: { authorization: `Bearer ${appBearer(workbenchKey, { pid: process.pid, instance })}`, origin },
  });
  if (!paired.ok) throw Error("Isolated pairing failed");
  const pair = (await paired.json()).code;
  const child = spawn(electron, [resolve(import.meta.dirname, "window.cjs")], {
    // The window asks for an engine change event (as a launched session opening would send) over IPC.
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    windowsHide: true,
    env: {
      ...process.env,
      UI_PREVIEW_COMPAT: args["compatibility-only"] ? "1" : "",
      UI_PREVIEW_URL: `${origin}/#pair=${pair}`,
      UI_PREVIEW_ORIGIN: origin,
      UI_PREVIEW_BEARER: appBearer(workbenchKey, { pid: process.pid, instance }),
      UI_PREVIEW_PROFILE: join(dir, "profile"),
      UI_PREVIEW_OUT: resolve(args.out),
      UI_PREVIEW_LABEL: args.label,
      UI_PREVIEW_HOME: homedir(),
      UI_PREVIEW_TEMP: dir,
      UI_PREVIEW_CHECKS: args.checks || args["checks-only"] ? "1" : "",
      UI_PREVIEW_SHOTS: args["checks-only"] ? "" : "1",
    },
  });
  child.on("message", (message) => {
    if (message === "change") engine.emit("change");
    if (message === "temporary-entitlement") {
      registry.observe({
        kind: "harness", subject: "claude", field: "entitlement", value: true,
        scope: readingScope(quotas.list().find(r=>r.agent==="claude")),
        source: {kind:"reader",id:"synthetic check"},validUntil:Date.now()+2500,
      });
      engine.emit("change");
    }
  });
  const killed = setTimeout(() => child.kill(), 240_000);
  code = await new Promise((r) => child.on("close", r));
  clearTimeout(killed);
  if (code !== 0) throw Error(`The preview window failed (${code}).`);
} finally {
  server.closeAllConnections?.();
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(code ? 1 : 0);
