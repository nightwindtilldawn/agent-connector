// Screenshots of the Team page for visual review (docs/ui-components.md, "Review checklist"; docs/team.md).
//
// A private engine on synthetic data: an in-memory ledger, empty agent folders in a temporary directory, two
// synthetic integrations that connect nothing, and one made-up project. No agent runs, nothing is sent, and the
// owner's data folder is never read. The page is the build in --web (default dist/web); the Team page's own data is
// the page's sample data (`?team-sample=<state>`), since this engine has no Team routes yet.
//
//   node experiments/team-page/capture.mjs --out <folder> [--web <dist>] [--electron <electron.exe>]
//
// It first checks that a project with Team off shows no Team control, turns Team on through the owner's settings
// route, then writes team-<state>-<theme>-<width>.png for each state, light and dark, at 1440, 1024 and 390 pixels,
// and runs the keyboard and layout checks in window.cjs.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: { out: { type: "string" }, web: { type: "string", default: "dist/web" }, electron: { type: "string" }, states: { type: "string" } },
});
if (!args.out) throw Error("--out <folder> is required");
mkdirSync(args.out, { recursive: true });

const dir = mkdtempSync(join(tmpdir(), "ac-team-preview-"));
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
const { Billing } = await import("../../src/billing.ts");
const { WorkingState } = await import("../../src/working-state.ts");
const { WorkClaims } = await import("../../src/working-claims.ts");
const { sessionStanding, Workstreams } = await import("../../src/workstreams.ts");
const { ledgerOwners } = await import("../../src/session-hierarchy.ts");
const { startServer } = await import("../../src/server.ts");
const { appBearer } = await import("../../app/engine.mjs");
const { freePort } = await import("../../test/workbench-client.ts");
const electron = args.electron ?? (await import("electron")).default;

const db = openDb(":memory:");
const instance = randomBytes(16).toString("hex");
const workbenchKey = randomBytes(32).toString("hex");
const folder = join(dir, "my-app");
mkdirSync(folder);
const projects = new Projects(db);
if (!projects.register(folder).ok) throw Error("The example project did not register.");
const project = projects.place(folder)?.project?.id;
if (!project) throw Error("The example project has no id.");
const integrations = new Integrations({ billing: new Billing(db) }).register({ id: "codex", name: "Codex" }).register({ id: "claude", name: "Claude Code" });
const access = new AgentAccess(db);
const engine = new Engine(db, []);
const workingState = new WorkingState(db);
const workClaims = new WorkClaims(db, workingState, { access, projectOf: (w) => projects.place(w)?.project?.id ?? null });
const workstreams = new Workstreams(db, {
  projects,
  sessions: sessionStanding(db, ledgerOwners(db, [{ id: "codex", reportsOwnership: true }])),
  onChange: () => engine.emit("change"),
});
// One real task, so the project and its workstream exist on the board. Agents stay on Ask; Team starts off.
workingState.create([
  {
    id: "example-task",
    title: "An example task",
    objective: "Shows the project in the workbench.",
    acceptance: ["It is listed."],
    assignee: null,
    dependencies: [],
    status: "open",
    blocker: null,
    evidence: [],
    project,
  },
]);
workClaims.setSettings(project, { mode: "ask" });

const port = await freePort();
const policy = new PolicyStore(process.env.AGENT_CONNECTOR_DATA);
const agentKey = randomBytes(32).toString("hex");
const server = startServer({
  db,
  port,
  instance,
  workbenchKey,
  dataDir: process.env.AGENT_CONNECTOR_DATA,
  integrations,
  engine,
  requests: new Requests(),
  webDir: resolve(args.web),
  workingState,
  workClaims,
  workstreams,
  launchers: [],
  messaging: {
    projects,
    tools: new AgentTools(),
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
const bearer = appBearer(workbenchKey, { pid: process.pid, instance });
let code = 0;
try {
  const paired = await fetch(`${origin}/api/v1/workbench/pair-codes`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, origin } });
  if (!paired.ok) throw Error("Isolated pairing failed");
  const pair = (await paired.json()).code;
  const child = spawn(electron, [resolve(import.meta.dirname, "window.cjs")], {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    windowsHide: true,
    env: {
      ...process.env,
      TEAM_PREVIEW_ORIGIN: origin,
      TEAM_PREVIEW_PAIR: pair,
      TEAM_PREVIEW_BEARER: bearer,
      TEAM_PREVIEW_PROJECT: project,
      TEAM_PREVIEW_PROFILE: join(dir, "profile"),
      TEAM_PREVIEW_OUT: resolve(args.out),
      TEAM_PREVIEW_HOME: homedir(),
      TEAM_PREVIEW_TEMP: dir,
      TEAM_PREVIEW_STATES: args.states ?? "",
    },
  });
  // The window asks for Team to be turned on, as the owner's settings route does it, once it has seen the page without.
  child.on("message", (message) => {
    if (message === "team-on") {
      workClaims.setSettings(project, { team: "ask" });
      engine.emit("change");
    }
  });
  const killed = setTimeout(() => child.kill(), 420_000);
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
