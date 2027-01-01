import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { appBearer } from "../../app/engine.mjs";
import { providerFixture } from "./provider.ts";

// A dedicated process only. No user project, production database, secret,
// launch registry or browser profile is attached to this workbench.
export async function host(control?: "expiry" | "refusal", conversationDirectory?: string, checkConversations = false) {
  const dir = mkdtempSync(join(tmpdir(), "ac-claude-workbench-"));
  if (checkConversations) conversationDirectory = join(dir, "check-conversations");
  for (const variable of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGENT_CONNECTOR_DATA", "GROK_HOME", "DSH_HOME", "GROK_BOT_DIR", "ANTIGRAVITY_HOME"]) {
    process.env[variable] = join(dir, variable);
    mkdirSync(join(dir, variable));
  }
  process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1";
  const { openDb } = await import("../../src/db.ts");
  const { Registry } = await import("../../src/registry/registry.ts");
  const { FxRates } = await import("../../src/fx.ts");
  const { Workstreams } = await import("../../src/workstreams.ts");
  const { serveWorkbench } = await import("../../test/workbench-client.ts");
  const { openClaudeClient } = await import("../../src/api-routes/claude-sdk.ts");
  const { syntheticAccounts } = await import("../../src/api-routes/accounts.ts");
  const { claudeRuntime } = await import("../../src/api-routes/claude-runtime.ts");
  const db = openDb(":memory:");
  const store = syntheticAccounts();
  const fixture = providerFixture();
  const account = store.enable(
    store.add({ provider: "claude-agent", label: "Offline workspace", inference: fixture.inference, reporting: fixture.reporting }).id,
  );
  const registry = new Registry(db);
  registry.observe({
    kind: "route",
    subject: "claude-agent-qualification",
    field: "entitlement",
    scope: { account: account.id },
    value: true,
    source: { kind: "reader", id: "fixture" },
  });
  registry.promote("fixture");
  let client: Awaited<ReturnType<typeof openClaudeClient>> | undefined;
  let runtime: ReturnType<typeof claudeRuntime> | ReturnType<typeof import("./conversation-host.ts").offlineConversations> | undefined;
  let http: Awaited<ReturnType<typeof serveWorkbench>> | undefined;
  async function close() {
    if (http) {
      http.server.closeAllConnections();
      http.server.close();
    }
    await runtime?.close();
    await client?.close();
    store.close();
    db.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  try {
    client = await openClaudeClient(AbortSignal.timeout(90000));
    const chat = conversationDirectory ? (await import("./conversation-host.ts")).offlineConversations(conversationDirectory, client) : undefined;
    runtime =
      chat ??
      claudeRuntime({
        db,
        store,
        account,
        control,
        identity: client.identity,
        current: client.current,
        run: client.run,
        stream: fixture.stream,
        intervalMs: 1000,
        async read(lease) {
          return store.withKey(lease, "reporting", (key) => fixture.read(key, account.id));
        },
      });
    const instance = randomBytes(16).toString("hex");
    const workbenchKey = randomBytes(32).toString("hex");
    http = await serveWorkbench({
      db,
      instance,
      workbenchKey,
      claudeQualification: runtime,
      webDir: resolve("dist/web"),
      dataDir: process.env.AGENT_CONNECTOR_DATA!,
      workstreams: new Workstreams(db, { projects: { contactProject: () => null }, sessions: () => "unknown" }),
      fx: new FxRates(dir, async () => {
        throw Error("Offline.");
      }),
    });
    return {
      close,
      base: http.base,
      dir,
      bearer: appBearer(workbenchKey, { pid: process.pid, instance }),
      fileVersion: client.fileVersion,
      requests: chat?.count ?? fixture.count,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
