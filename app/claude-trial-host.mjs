import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, lstatSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { appBearer } from "./engine.mjs";

// The Workbench has a separate empty database. Only the private controller
// owns the vault and durable spending ledger. No Team or web API has either.
export async function openTrial({ directory, electron, transport, uiCheck = false, analysis = false, reporting }) {
  if (uiCheck && reporting) throw Error();
  const dir = mkdtempSync(join(tmpdir(), "ac-api-window-"));
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGENT_CONNECTOR_DATA", "GROK_HOME", "DSH_HOME", "GROK_BOT_DIR", "ANTIGRAVITY_HOME"]) {
    process.env[name] = join(dir, name);
    mkdirSync(process.env[name]);
  }
  process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1";
  const { openDb } = await import("../src/db.ts");
  const { windowsAccounts } = await import("../src/api-routes/accounts.ts");
  const { openClaudeClient } = await import("../src/api-routes/claude-sdk.ts");
  const { claudeTrial } = await import("../src/api-routes/claude-trial.ts");
  const { Engine } = await import("../src/engine.ts");
  const { Requests } = await import("../src/requests.ts");
  const { Integrations } = await import("../src/messaging/integration.ts");
  const { startServer } = await import("../src/server.ts");
  const { Workstreams } = await import("../src/workstreams.ts");
  const { FxRates } = await import("../src/fx.ts");
  const server = createServer();
  let store, lock, ledger, db, client, trial;
  const jobs = new Set();
  try {
    const root = join(directory, "AgentConnector-Claude-Trial");
    mkdirSync(root, { recursive: true });
    store = windowsAccounts(root);
    function safe(file) {
      const name = join(root, "api-accounts", file);
      const entry = lstatSync(name, { throwIfNoEntry: false });
      if (entry && (!entry.isFile() || entry.nlink !== 1 || realpathSync.native(name).toLowerCase() !== name.toLowerCase())) throw Error();
      return name;
    }
    lock = new DatabaseSync(safe("trial-lock.sqlite"));
    lock.exec("BEGIN EXCLUSIVE");
    ledger = openDb(safe("trial.sqlite"));
    client = await openClaudeClient(AbortSignal.timeout(90000));
    trial = claudeTrial(ledger, store, client, transport, analysis, reporting);
    if (analysis && trial.view().trial?.analysis && store.list()[0]?.enabled) {
      // A model lookup only. A paid send still requires native confirmation.
      await trial.change({ action: "check", revision: trial.view().revision, ...(reporting && { workspace: reporting.workspace }) }).catch(() => {});
    }
    db = openDb(":memory:");
    const instance = randomBytes(16).toString("hex");
    const workbenchKey = randomBytes(32).toString("hex");
    await new Promise((done, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", done);
    });
    const { port } = server.address();
    startServer({
      db,
      engine: new Engine(db, []),
      requests: new Requests(),
      integrations: new Integrations(),
      dataDir: process.env.AGENT_CONNECTOR_DATA,
      webDir: resolve("dist/web"),
      workbenchKey,
      instance,
      port,
      boundServer: server,
      workstreams: new Workstreams(db, { projects: { contactProject: () => null }, sessions: () => "unknown" }),
      fx: new FxRates(dir, async () => {
        throw Error("Disabled.");
      }),
      isolatedDesktop: true,
    });
    const profile = join(dir, "desktop");
    const temp = join(dir, "temp");
    mkdirSync(profile);
    mkdirSync(temp);
    const child = spawn(electron, [join(import.meta.dirname, "claude-trial-window.cjs")], {
      windowsHide: uiCheck,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      env: {
        SystemRoot: process.env.SystemRoot,
        SystemDrive: process.env.SystemDrive,
        WINDIR: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        ProgramData: process.env.ProgramData,
        ProgramFiles: process.env.ProgramFiles,
        PATH: join(process.env.SystemRoot, "System32"),
        TEMP: temp,
        TMP: temp,
        USERPROFILE: dir,
        APPDATA: dir,
        LOCALAPPDATA: dir,
        CLAUDE_TRIAL_PROFILE: profile,
      },
    });
    await new Promise((done, fail) => {
      child.once("error", fail);
      child.once("exit", (code) => (code === 0 ? done() : fail(Error("Window closed unexpectedly."))));
      child.on("message", (message) => {
        if (message === "ready") {
          child.send({ base: "http://127.0.0.1:" + port, bearer: appBearer(workbenchKey, { pid: process.pid, instance }), uiCheck });
          return;
        }
        const { id, input } = message;
        const answer = (value) => {
          if (child.connected) child.send({ id, value }, () => {});
        };
        const job = Promise.resolve()
          .then(() => (input === undefined ? trial.view() : trial.change(input)))
          .catch(() => {
            // A failed key check withdraws the old session. Return the new,
            // sanitized state in the same reply without forwarding the error.
            if (input?.action === "save" || input?.action === "check") {
              const state = trial.view();
              if (state.verificationIssue && !state.trial?.checked) return state;
            }
            return null;
          })
          .then(answer, () => answer(null));
        jobs.add(job);
        void job.finally(() => jobs.delete(job));
      });
    });
  } finally {
    server.closeAllConnections();
    server.close();
    await trial?.close();
    await Promise.allSettled([...jobs]);
    await client?.close();
    db?.close();
    ledger?.close();
    lock?.close();
    store?.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
}
