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
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
    "preferences-baseline": { type: "boolean", default: false },
    "preferences-only": { type: "boolean", default: false },
    "agents-only": {type:"boolean",default:false},
    "compatibility-only": { type: "boolean", default: false },
    "checks-only": { type: "boolean", default: false },
    "plan-only": { type: "boolean", default: false },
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
const { FxRates } = await import("../../src/fx.ts");
const { startServer } = await import("../../src/server.ts");
const { appBearer } = await import("../../app/engine.mjs");
const { freePort } = await import("../../test/workbench-client.ts");
const electron = args.electron ?? (await import("electron")).default;

const db = openDb(":memory:");
if(args["agents-only"]){
 const cost=db.prepare("INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed,charged) VALUES(?, 'preview',?,?,'month','strict',200,200,?,?,?)");
 for(const [id,agent,source,cents] of [["free","claude","api",0],["waiting","claude","credits",null],["confirmed","grok-native","api",123]])cost.run(id,agent,source,Date.now(),Date.now(),cents);
 const insert=db.prepare("INSERT INTO events VALUES (?, 'example', ?, ?, ?, ?, ?, 0, 0, 0)");
 db.prepare("INSERT INTO events VALUES ('grok-acp:preview', 'grok-acp:preview', 'grok-acp', 'grok-4.7', ?, 200, 100, 0, 0, 0)").run(Date.now());
 db.prepare("INSERT INTO events VALUES ('grok:preview-build', 'example', 'grok', 'grok-4.7-build', ?, 40, 10, 0, 0, 0)").run(Date.now());
 if (process.env.UI_PREVIEW_USAGE) {
  const native = join(process.env.GROK_HOME, "agent-host-daemon", "sessions", "2caaae46-e3cf-4146-9c3b-8ed56c38e83d");
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, "meta.json"), JSON.stringify({ schemaVersion: 1, sessionId: "2caaae46-e3cf-4146-9c3b-8ed56c38e83d", origin: "host-native" }));
 }
 for(const agent of ["claude","codex","grok","deepseek","antigravity"]){
 for(let i=0;i<30;i++){
 const day=new Date();day.setDate(day.getDate()-i);
 if(agent==="deepseek"&&i===2)continue;
 // Keep CLI history in the weekly report, outside today's Statistics comparison.
 if(process.env.UI_PREVIEW_USAGE && agent==="grok" && i<2)continue;
 const model=agent==="grok"?(i%3===1?"gpt-5.4":"grok-4.7"):agent==="codex"?(i%3===1?"codex-review":"codex-preview"):agent==="deepseek"&&i===4?"deepseek-"+"extended-".repeat(14):agent+"-preview";
 insert.run(agent+":m:"+i,agent,model,+day,agent==="codex"?123456789+((i*129846321)%544000000):1000+((i*1349)%3700),agent==="codex"?i*192177:170*i);
 }
 }
}
const instance = randomBytes(16).toString("hex");
const workbenchKey = randomBytes(32).toString("hex");
const project = join(dir, "example-project");
mkdirSync(project);
const projects = new Projects(db);
if (!projects.register(project).ok) throw Error("The example project did not register.");
// Synthetic billing rows only. No sessions, delivery or replies connect to a provider.
const integrations = new Integrations({billing:new Billing(db)}).register({ id: "codex", name: "Codex" }).register({ id: "claude", name: "Claude Code" });
// Preview the two identities side by side as they appear after a CLI release selection.
integrations.register({ id: "antigravity", name: "Antigravity Desktop", billing: { note: "History only." } });
integrations.register({
  id: "antigravity-acp", name: "Antigravity CLI · Trusted Local · Owner session",
  billing: { provider: "antigravity-cli", providerManaged: true, ownerLaunch: true, note: "Owner-initiated startup and replies only." },
});
const access = new AgentAccess(db);
const tools = new AgentTools();
const agentKey = randomBytes(32).toString("hex");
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
// The disposable Bot account matches this desktop catalog. Its cache is
// deliberately different from the CLI percentage in the same rehearsal.
const sharedCursor = !!args["agents-only"] && !!process.env.UI_PREVIEW_USAGE;
const legacyCursor = sharedCursor && process.env.UI_PREVIEW_CURSOR === "legacy";
let updateCursorReading;
if (sharedCursor && !legacyCursor) {
  const {cachePath,component,grokBotDir}=await import("../../src/agents/grok-bot.ts");
  const put=(key,schemaVersion,value)=>writeFileSync(cachePath(grokBotDir(),key),JSON.stringify(key)+"\n"+JSON.stringify({schemaVersion,value}));
  put("sand.client.slice.client-meta.account-slot",1,"preview|example");
  const reset=Date.now()+86400_000;
  updateCursorReading=(percentUsed,age)=>put("sand.client.slice.account."+component("preview|example")+".weekly-usage.cache",3,{
    kind:"present",selectedTeamId:null,expiresAtMs:Date.now()+(age>86400_000?-60_000:600_000),
    reading:{readAtMs:Date.now()-age,usage:{unifiedPlanName:"Plus",isTeamSeat:false,isSandTrial:false,
      hasNonZeroIncludedLimit:true,percentUsed,nextResetMs:reset}},
  });
  const outdated=process.env.UI_PREVIEW_CURSOR==="stale";
  updateCursorReading(outdated?0:25,outdated?27*3600_000:60_000);
}
const candidate = { installation:sample.installation, version:"2.1.0", model:"grok-4.7", build:"a".repeat(64),
  file:"b".repeat(64), signIn:"c".repeat(64), directories:"d".repeat(64), home:"C:\\Example\\Profile",
  workspace:"D:\\Example\\Workspace", account:sharedCursor?"preview|example":"example", tenant:"personal", expires:Date.now()+3600000 };
const {descriptor} = releaseProfile(candidate);
for(const op of operations) registry.observe({...profileQuery(descriptor,op), value:true,source:{kind:"qualification",id:"preview"}});
const selectedPreview=new SessionLauncher({id:descriptor.id,name:"Grok Build · Trusted Local · Owner session",integration:"grok-acp",help:"One attempt, including failed startup. Copy the exact prompt before starting. The session closes within 60 seconds."},
  ()=>{throw Error("No preview startup.");},undefined,undefined,
  {profile:new ExecutionProfile(descriptor, registry,new AuditLog(db),undefined,"supervised")});
// Synthetic, in-memory owner decisions only. The launcher never starts.
const followups = new Map(["owner","collaboration","coding","team"].map(mode => {
  const {descriptor} = releaseProfile(candidate, mode);
  for(const op of [...operations,...((mode==="collaboration"||mode==="team")?["collaboration"]:[])]) {
    registry.observe({...profileQuery(descriptor,op), value:true,source:{kind:"qualification",id:"native-review/1"},validUntil:candidate.expires});
  }
  const profile = new ExecutionProfile(descriptor,registry,new AuditLog(db),undefined,mode==="team"?"supervised-team":mode==="collaboration"?"supervised-collaboration":"supervised");
  return [mode,new SessionLauncher({id:descriptor.id,name:"Preview",integration:"grok-acp",help:"One supervised session."},
    ()=>{throw Error("No preview startup.");},undefined,undefined,{profile,durationStore:new LimitStore(join(dir,"session-limits.json"))})];
}));
let selected=null;
// Start the first synthetic preview attached to an engine with a saved Team target.
let attached=true;
const nativeReleases={
  legacy:sharedCursor,
  revision:()=>"preview",
  async listModels(input){
    if(input.id!=="team" || selected) throw Error("Unexpected preview discovery");
    return ["grok-4.7","grok-4.6","composer-2.5","claude-opus-4-8","gpt-5.4","gemini-3-flash","example-new","claude-sonnet-4-5","gpt-5.4-mini","gpt-5.4-"+ "extended-context-".repeat(4)+"preview"];
  },
  view:()=>({provider:"Grok Build",...(args["agents-only"] && !sharedCursor && {weeklyAllowance:{observedAt:Date.now()-60_000,validUntil:Date.now()+600_000,resetAt:Date.now()+86400_000,usedPercent:25}}),canListModels:true,revision:"preview",selected,startup:{enabled:attached,target:attached?"team":undefined,integration:"grok-acp",binding:"preview-only"},choices:[{...candidate,setup:"preview-account",id:"sample",qualified:true},
    ...Array.from(followups.keys(),mode=>({...candidate,setup:"preview-account",id:mode,mode,qualified:true})),
    ...(args["agents-only"]?[{...candidate,setup:"second-install",id:"earlier",mode:"owner",version:"2.0.9",expires:candidate.expires-1000,qualified:true}]:[])]}),
  startupDecision(input){
    if(input.enable && (selected!=="team" || input.binding!=="preview-only" || !input.acceptCharges ||
      input.consent!==followups.get("team").view(true).profile.revision)) throw Error("Wrong preview consent.");
    attached=input.enable;
  },
  active:()=> selected==="sample" ? selectedPreview : followups.get(selected),
  status:()=>({...candidate,current:true,billingReady:selected==='team',...(selected==="sample"?{trialPrompt}:{mode:selected})}),
  async change(input){
    offlineOpen=false;
    if(selected==="team"){
      const team=followups.get("team");
      await team.decide({revision:team.view(true).profile.revision,accept:false});
      attached=false;
    }
    selected=input.id==="sample"||followups.has(input.id)?input.id:null;},
};
// A second installed client with its own list and nothing chosen, as an owner sees it after a review.
const activePreview = { id:"antigravity-acp-owner",integration:"antigravity-acp",name:"Antigravity CLI",help:"Preview only" };
const secondReleases={
  revision:()=>"second-preview",
  view:()=>({provider:"Antigravity CLI",catalog:"antigravity-releases.json",revision:"second-preview",selected:args["agents-only"]?"second-owner":null,choices:["owner","coding","collaboration"].map((mode)=>
    ({...candidate,id:"second-"+mode,mode,version:"1.5.30",model:"sample-model",qualified:mode!=="collaboration"}))}),
  active:()=>args["agents-only"]?{info:activePreview,view:()=>({...activePreview,session:{state:"open",key:"antigravity-acp:example",workspace:candidate.workspace}})}:undefined,
  status:()=>({...candidate,model:"sample-model",mode:"owner",current:true,billingReady:true}),
  async change(){},
};
const inertCheck = () => ({ ready: Promise.resolve(), key: () => undefined, ended: () => false, async stop() {}, release() {} });
const offline = new SessionLauncher(
  LOCAL_LAUNCH,
  () => { throw Error("This preview never starts a session."); },
  new LimitStore(join(dir, "session-limits.json")),
  undefined,
  { profile: new ExecutionProfile(sample, registry, new AuditLog(db), inertCheck) },
);
// Model the owner's open Trusted Local session in the first preview without launching a process.
// The refresh rehearsal edits the offline session's workspace. A running session makes this field read-only.
let offlineOpen = !args["checks-only"];
if (offlineOpen) {
  // A running Trusted Local session needs its own evidence and consent.
  const { coreCapabilities } = await import("../../src/execution-profile-types.ts");
  for (const op of coreCapabilities)
    registry.observe({...profileQuery(sample,op),value:true,source:{kind:"qualification",id:"preview-offline"}});
  await offline.decide({revision:offline.view(true).profile.revision,accept:true,
    options:{collaboration:false,gracefulRecovery:false,crashRecovery:false}});
}
const offlineView=offline.view.bind(offline);
offline.view=owner=>({...offlineView(owner),...(offlineOpen && {session:{state:"open",key:"grok-acp:preview",workspace:candidate.workspace}})});
/** Tool readiness as the engine would report it (src/messaging/readiness.ts), made up for the pictures. */
function readinessPreview(at) {
  const unknown = (reason) => ({ state: "unknown", reason });
  const names = ["whoami", "list_sessions", "send_message", "get_replies", "list_tasks", "claim_task", "report_progress"];
  const loaded = {
    supported: { state: true },
    connected: { state: true, at: at - 12_000 },
    advertised: { state: true, at: at - 12_000, tools: names },
    sessionVerified: { state: true, by: "handshake", trust: "corroborated", at: at - 12_000 },
    authorized: { state: true, tools: names },
    observedWorking: unknown("No tool call from this session has completed under a live grant."),
    unattributedRelays: 0,
  };
  const none = {
    ...loaded,
    connected: unknown("No relay has reported for this session."),
    advertised: unknown("No relay tied to this session has reported a tool list."),
    sessionVerified: unknown("No current evidence ties a relay to this session."),
    authorized: { state: true, tools: names.slice(0, 5), reason: "Listed for the lowest identity level: this session's identity has not been checked recently." },
  };
  const session = (agent, agentName, n, title, tools) => ({ id: `${agent}:preview-${n}`, agent, agentName, sessionId: `preview-${n}`, title, tools });
  return {
    at,
    ttlMs: 90_000,
    heartbeatMs: 30_000,
    sessions: [
      session("claude", "Claude Code", 1, "Refactor the billing ledger", { ...loaded, observedWorking: { state: true, at: at - 4 * 60_000, tool: "send_message" } }),
      session("claude", "Claude Code", 2, "Review the capability registry change", loaded),
      session("claude", "Claude Code", 3, "A session whose client is still starting", { ...loaded, advertised: { state: false, reason: "The client has not listed the tools yet.", at: at - 3_000 } }),
      session("claude", "Claude Code", 4, "A session whose client stopped while connecting, with a long title that has to wrap or be cut short in a narrow window", {
        ...loaded,
        connected: { state: false, reason: "The relay started, but its client has not completed MCP initialization.", at: at - 40_000 },
        advertised: unknown("No relay tied to this session has reported a tool list."),
      }),
      session("codex", "Codex", 5, "Implement the Grok managed adapter", {
        ...loaded,
        sessionVerified: { state: true, by: "call", trust: "routing", at: at - 9 * 60_000 },
        authorized: { state: true, tools: names.slice(0, 5) },
        observedWorking: { state: true, at: at - 9 * 60_000, tool: "list_sessions" },
      }),
      session("codex", "Codex", 6, "A thread that has not used a tool", {
        ...none,
        connected: unknown("1 connected relay of this agent is tied to no session yet."),
        unattributedRelays: 1,
      }),
      session("claude", "Claude Code", 7, "A session without the plugin", none),
      session("claude", "Claude Code", 8, "A session after its tools changed", { ...loaded, advertised: unknown("The tool list changed after it was advertised.") }),
      session("grok", "Grok", 9, null, { ...none, authorized: { state: false, reason: "You revoked this agent's access." } }),
    ],
    relays: [
      { agent: "claude", agentName: "Claude Code", connected: 4, unattributed: 0 },
      { agent: "codex", agentName: "Codex", connected: 1, unattributed: 1 },
    ],
    recorded: [
      { agent: "claude", agentName: "Claude Code", startup: { status: "resolved", phase: "listed", at: at - 40_000 } },
      { agent: "codex", agentName: "Codex", startup: { status: "resolved", phase: "initialized", at: at - 95_000 } },
      { agent: "grok", agentName: "Grok", startup: { status: "stale", lastPhase: "listed", at: at - 3 * 3_600_000 } },
      { agent: "antigravity", agentName: "Antigravity", startup: { status: "unknown" } },
    ],
    unread: [],
  };
}
// An inert follow-up card exercises the shared time controls without selecting a native release.
const durationPreview = new SessionLauncher(
  { id: "duration-preview", name: "Native conversation preview", help: "One supervised session. No automatic recovery." },
  () => { throw Error("No preview startup."); },
  undefined, undefined, { durationStore: new LimitStore(join(dir, "session-limits.json")) },
);
// --plan-only exercises the real transcript and inspector with an isolated, synthetic file.
const planOnly = args["plan-only"];
const engine = new Engine(db, planOnly ? [(await import("../../src/agents/claude.ts")).claude] : []);
if (planOnly) {
  const { peerPlan } = await import("../../test/fixtures/peer-plan.ts");
  const file = join(dir, "s.jsonl");
  writeFileSync(file, peerPlan().join("\n") + "\n");
  db.prepare("INSERT INTO sessions(key,agent,session_id,file,title,cwd,updated_at) VALUES(?,?,?,?,?,?,?)")
    .run("claude:s", "claude", "s", file, "Synthetic Plan", project, Date.now());
}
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
const { claudeWindows } = await import("../../src/agents/claude-quota.ts");
const { codexWindows } = await import("../../src/agents/codex-quota.ts");
const later = hours => new Date(Date.now() + hours * 3600000);
const exampleClaude = claudeWindows({
  five_hour: { utilization: 32, resets_at: later(2).toISOString() },
  seven_day: { utilization: 48, resets_at: later(82).toISOString() },
  limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Claude Fable 5" } }, percent: 87, resets_at: later(38).toISOString() }],
});
const exampleCodex = codexWindows({rateLimitsByLimitId:{
  codex: {primary:{usedPercent:12,windowDurationMins:300,resetsAt:+later(1)/1000},secondary:{usedPercent:76,windowDurationMins:10080,resetsAt:+later(58)/1000}},
  other: {limitName:"Future model",primary:{usedPercent:9,windowDurationMins:90}},
}}).windows;
const synthetic = (agent, account, observedAt, source, accountSignal) => ({
  agent,
  everyMs: 60_000,
  read: async () => ({ agent, account, accountSignal, windows: [], observedAt, source, ...(args["agents-only"] && agent==="codex" && {windows:exampleCodex}),
    ...(args["agents-only"] && agent==="claude" && {windows:exampleClaude}),
    ...(args["agents-only"] && agent==="grok" && (process.env.UI_PREVIEW_CURSOR==="stale"
      ? {error:"Grok CLI renews its sign-in the next time it runs; the credits update then.",renewalPending:true,account:undefined,observedAt:null}
      : {error:"Synthetic offline reading",windows:[{id:"week",name:"Weekly",short:"Week",usedPercent:42,resetAt:null,windowSeconds:null}]})) }),
});
const wallet = {
  agent:"deepseek",everyMs:60_000,read:async()=>({agent:"deepseek",source:"Example balances",observedAt:Date.now(),windows:[],balances:[
  {id:"usd",label:"Credit",currency:"USD",amount:2.5},{id:"cny",label:"Other balance",currency:"CNY",amount:0}]})
};
const quotas = new Quotas(
  [
    ...(args["agents-only"]?[wallet]:[]),
    synthetic("claude", { label: "owner@example.com", plan: "Max" }, Date.now() - 4 * 60_000, "Claude Code engine", "extraOff"),
    synthetic("codex", { label: "owner@example.com", plan: "Plus" }, Date.now() - 2 * 86_400_000, "Codex's last session"),
    synthetic("grok", { label: "owner@example.com" }, Date.now() - 60_000, "Grok CLI billing"),
    ...(process.env.UI_PREVIEW_USAGE ? [process.env.UI_PREVIEW_CURSOR === "stale"
      ? (await import("../../src/agents/grok-bot.ts")).grokBotQuota()
      : synthetic("grok-bot", {}, null, "Grok Bot cache")] : []),
  ],
  dir,
);
quotas.on("reading", (reading) => observeReading(registry, reading));
await quotas.refresh();
if (legacyCursor) {
  // Model the pre-368 desktop response, including its long hard expiry.
  // Start the clock on the first read, independently of Electron startup time.
  const list = quotas.list.bind(quotas);
  let observedAt;
  quotas.list = () => {
    const rows = list();
    observedAt ??= Date.now() - 15 * 60_000 + 5000;
    return [...rows, {
      agent:"grok-acp",source:"Grok Bot cache",observedAt,validUntil:observedAt+86400_000,
      windows:[{id:"weekly",name:"Shared weekly",short:"Week",usedPercent:99,resetAt:observedAt+86400_000,windowSeconds:604800}],
    }];
  };
}
// A reported zero in a nonfirst currency has no reference for a ring.
if(args["agents-only"] && quotas.balances.setToolbarCurrency("deepseek","","CNY"))throw Error("Fixture balance not available");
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
  launchers: [offline, ownerPreview, durationPreview],
  nativeReleases: [nativeReleases, secondReleases,...(args["agents-only"]?[{
  revision:()=>"preview-muse",view:()=>({provider:"Muse Code",catalog:"muse-acp-releases.json",revision:"preview-muse",selected:null,choices:[],startup:{integration:"muse-acp",enabled:false}}),active:()=>undefined,status:()=>undefined,async change(){}
  }]:[])],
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
    // Settings → Messaging → Agent tools: one synthetic session in each state the page can show. No relay runs.
    readinessView: async () => readinessPreview(Date.now()),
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
      UI_PREVIEW_BASELINE: args["preferences-baseline"] ? "1" : "",
      UI_PREVIEW_PREFERENCES: args["preferences-only"] ? "1" : "",
      UI_PREVIEW_AGENTS:args["agents-only"]?"1":"",
      UI_PREVIEW_COMPAT: args["compatibility-only"] ? "1" : "",
      UI_PREVIEW_URL: `${origin}/${planOnly ? "?session=claude%3As" : ""}#pair=${pair}`,
      UI_PREVIEW_PLAN: planOnly ? "1" : "",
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
    // Only rewrite the fixture. The real watcher must discover it without a synthetic event.
    if (message === "cursor-updated") updateCursorReading?.(1,0);
    if (message === "cursor-old") updateCursorReading?.(0,27*3600_000);
    if (message === "edit-workspace") offlineOpen = false;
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
  // The provider matrix renders two pages at each of 72 sizes and theme combinations.
  const killed = setTimeout(() => child.kill(), args["agents-only"] ? 480_000 : 240_000);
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
