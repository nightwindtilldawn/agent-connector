import { randomUUID } from "node:crypto";
import { Billing } from "../billing.ts";
import { threshold } from "../billing-types.ts";
import { recoverBillingRequests, requestFingerprint } from "../billing-requests.ts";
import { gatewayScope } from "../billing-statements.ts";
import { attemptFor } from "./metered-http.ts";
import { samples, challengePrompt } from "./workbench.ts";
import { sonnetTariff } from "./pricing.ts";
import type { Db } from "../db.ts";
import { Registry } from "../registry/registry.ts";
import type { Accounts } from "./accounts.ts";
import { model, messageEndpoint, claudeOperation } from "./claude-messages.ts";
import { supervisedRuntime, trialEntitlement } from "./claude-runtime.ts";
import { trialReports, type ClaudeReporting } from "./claude-reporting.ts";
import type { openClaudeClient } from "./claude-sdk.ts";
import type { ClaudeView, TrialAction } from "./workbench.ts";

const models = "https://api.anthropic.com/v1/models/" + model;
const provider = "claude-agent";
const unavailable = () => Error("Action unavailable. Check the key, model access and spending status.");
// Treat the Developer key suffix as opaque. The vault accepts at most 4096
// printable ASCII characters. Only the provider check can grant model access.
const valid = (key: unknown): key is string => typeof key === "string" && /^sk-ant-[!-~]{1,4089}$/.test(key) && !/^sk-ant-(?:admin|oat|ort|sid)/i.test(key);

// Only local messages cross the desktop bridge. Never forward an exception,
// response body, request header or even a partial secret to the renderer.
function statusIssue(status: number, workspace?: string) {
  switch (status) {
    case 400:
      return workspace
        ? "Anthropic rejected the model check (400). Check the workspace ID and key scope."
        : "Anthropic rejected the model check (400). For an organization key, enter its workspace ID as well.";
    case 401:
      return "Anthropic rejected the key (401). Copy the full Developer API key from Claude Console or replace it if expired or revoked.";
    case 402:
      return "Anthropic reported a billing problem (402). Check billing in Claude Console.";
    case 403:
      return "Anthropic denied access (403). Check your workspace permissions and access to Sonnet 4.6.";
    case 404:
      return workspace
        ? "Anthropic could not find the workspace or Sonnet 4.6 (404). Check the ID and key scope."
        : "Anthropic could not find Sonnet 4.6 for this account (404). Check model availability.";
    case 429:
      return "Anthropic limited the check (429). Check workspace limits or try again later.";
    default:
      return status >= 500
        ? "Anthropic is temporarily unavailable (" + status + "). Try again later."
        : "The model check returned HTTP " + status + ". Check the API connection.";
  }
}

// This host has its own directory lock, vault and ledger. No HTTP route or
// renderer can supply a URL, transport, amount, model or authorization proof.
export function claudeTrial(
  db: Db,
  store: Accounts,
  client: Pick<Awaited<ReturnType<typeof openClaudeClient>>, "current" | "identity" | "run">,
  transport: (request: Request) => Promise<Response>,
  analysis: boolean | "challenge" = false,
  reporting?: ClaudeReporting,
) {
  if (!db.location() || store.synthetic) throw unavailable();
  const billing = new Billing(db);
  const challenge = analysis === "challenge";
  // The host already holds its directory lock. No earlier process or
  // gateway can still dispatch. Retain every hold, even an unreported one.
  recoverBillingRequests(db);
  billing.requests.retireUnsent(provider, sonnetTariff);
  const registry = new Registry(db);
  const lifetime = new AbortController();
  let revision = randomUUID();
  let controller: ReturnType<typeof supervisedRuntime> | undefined;
  let verificationIssue: string | undefined;
  let checkedWorkspace: string | undefined;
  let updating = false;
  function saved() {
    const rows = store.list();
    if (rows.length > 1 || rows.some((a) => a.provider !== provider || a.reporting)) throw unavailable();
    return rows[0];
  }
  const reports = trialReports(db, saved, transport, reporting);
  function priorGreeting() {
    if (!analysis) return;
    const account = saved();
    const policy = billing.view([{ id: provider, name: "Claude Agent" }]);
    const row = policy.providers[0];
    const rule = row.override;
    if (
      !account ||
      row.pending !== (challenge ? 2 : 1) ||
      row.reserved !== (challenge ? 8 : 4) ||
      row.charged ||
      row.gateway?.paused ||
      row.gateway?.budgetCents ||
      rule?.mode !== "monitored" ||
      rule.monthlyCents !== (challenge ? 10 : 5) ||
      rule.stopPercent !== 80 ||
      rule.taskCents !== 4 ||
      rule.sources.length !== 1 ||
      rule.sources[0] !== "api"
    )
      return;
    const greeting = claudeOperation("/v1/messages", JSON.stringify({ model, stream: true, messages: [{ role: "user", content: samples.hello }] }), {
      supervised: "hello",
      send: async () => {
        throw unavailable();
      },
    });
    const fingerprint = requestFingerprint(attemptFor(greeting.identity));
    const record = db
      .prepare(`SELECT h.task FROM billing_request_holds h JOIN billing_tasks t ON t.id=h.task JOIN billing_gateway_prompts g ON g.task=h.task
      WHERE t.provider=? AND t.month=? AND t.stopping=1 AND t.estimate=0 AND t.charged IS NULL AND t.reserved=4 AND t.stop_at=3
      AND g.scope=? AND g.tariff=? AND g.completed IS NULL AND g.disputed=0 AND h.fingerprint=? AND h.ceiling=3 AND h.state='unresolved'
      AND (SELECT COUNT(*) FROM billing_request_holds)=?`)
      .get(provider, policy.month, gatewayScope(provider, account.id), sonnetTariff, fingerprint, challenge ? 2 : 1);
    if (!record) return;
    const prior = { task: String(record.task), fingerprint, revision: policy.revision };
    if (!challenge) return prior;
    const previous = claudeOperation("/v1/messages", JSON.stringify({ model, stream: true, messages: [{ role: "user", content: samples.analysis }] }), {
      supervised: "analysis",
      send: async () => {
        throw unavailable();
      },
    });
    const second = requestFingerprint(attemptFor(previous.identity));
    const measured = db
      .prepare(`SELECT h.task,u.input,u.output,u.micros FROM billing_request_holds h JOIN billing_tasks t ON t.id=h.task
      JOIN billing_gateway_prompts g ON g.task=t.id JOIN billing_gateway_usage u ON u.task=h.task AND u.attempt=h.attempt
      WHERE t.provider=? AND t.month=? AND t.stopping=1 AND t.estimate=h.cents AND t.charged IS NULL AND t.reserved=4 AND t.stop_at=3
      AND g.scope=? AND g.tariff=? AND g.completed IS NULL AND g.disputed=0 AND h.fingerprint=? AND h.ceiling=3 AND h.state='reported'
      AND u.input>0 AND u.output BETWEEN 1 AND 512 AND u.micros=3*u.input+15*u.output AND h.cents<=3`)
      .get(provider, policy.month, gatewayScope(provider, account.id), sonnetTariff, second);
    if (measured)
      return {
        ...prior,
        measured: {
          task: String(measured.task),
          fingerprint: second,
          input: Number(measured.input),
          output: Number(measured.output),
          micros: Number(measured.micros),
        },
      };
  }
  function view(): ClaudeView {
    if (lifetime.signal.aborted) throw unavailable();
    const state = snapshot();
    const costs = reports.view();
    if (costs) {
      state.budgetCents = costs.budgetCents;
      if (costs.discrepancy) state.blocked = state.discrepancy = true;
      if (reporting && costs.reportStatus !== "current" && !state.notice) {
        state.notice =
          costs.reportStatus === "unavailable"
            ? "Workspace costs unavailable. The budget keeps local estimates and holds."
            : "Waiting for comparable workspace costs. The budget keeps local estimates and holds.";
      }
    }
    return state;
  }
  function snapshot(): ClaudeView {
    // Show a measured exchange even if the client exited before the
    // reservation settled. Reading the receipt never changes the ledger.
    const receipt = db
      .prepare(`SELECT u.input,u.output,u.micros,g.completed,
        SUM(u.micros) FILTER (WHERE t.month=? AND g.completed IS NULL) OVER () AS unsettled
      FROM billing_gateway_usage u
      JOIN billing_tasks t ON t.id=u.task
      JOIN billing_gateway_prompts g ON g.task=u.task
      JOIN billing_request_holds h ON h.task=u.task AND h.attempt=u.attempt
      WHERE t.provider=? AND g.tariff=? AND g.disputed=0 AND h.state='reported'
      ORDER BY h.opened DESC LIMIT 1`)
      .get(new Date().toISOString().slice(0, 7), provider, sonnetTariff);
    // A metered request can still have an open reservation. Include its
    // tokens once in the display. The budget continues to hold the full
    // reservation until completion moves the estimate into gateway totals.
    const unsettledMicros = Number(receipt?.unsettled ?? 0);
    const lastMeasurement = receipt
      ? { model, input: Number(receipt.input), output: Number(receipt.output), micros: Number(receipt.micros), provisional: receipt.completed !== null }
      : undefined;
    if (controller) {
      const state = controller.view();
      state.estimatedMicros += unsettledMicros;
      if (lastMeasurement) state.lastMeasurement = lastMeasurement;
      if (state.trial && checkedWorkspace) state.trial.workspace = checkedWorkspace;
      return state;
    }
    const row = billing.view([{ id: provider, name: "Claude Agent" }]).providers[0];
    const requests = Number(db.prepare("SELECT COUNT(*) AS n FROM billing_request_holds").get()!.n);
    const account = saved();
    const offered = priorGreeting();
    return {
      available: true,
      trial: {
        saved: !!account,
        checked: false,
        used: !offered && requests > 0,
        ...(offered && { analysis: challenge ? challengePrompt : samples.analysis }),
        ...(challenge && { challenge: true }),
        ...(analysis && !offered && { analysisUnavailable: true }),
      },
      verificationIssue,
      lastMeasurement,
      revision,
      account: account?.label ?? "Not connected",
      enabled: false,
      ownerPaused: !!row.override && row.override.mode !== "monitored",
      discrepancy: !!row.gateway?.paused,
      exhausted: false,
      blocked: true,
      status: "idle",
      turns: [],
      resumable: false,
      notice: row.pending ? "An unfinished request is still reserved. Check your Anthropic workspace." : undefined,
      estimatedMicros: (row.gateway?.estimatedMicros ?? 0) + unsettledMicros,
      reportedCents: row.gateway?.providerCents ?? null,
      budgetCents: row.charged + Math.max(row.gateway?.budgetCents ?? 0, Math.ceil((row.gateway?.estimatedMicros ?? 0) / 10_000)),
      reservedCents: row.reserved,
      stopCents: row.override ? threshold(row.override.monthlyCents, row.override.stopPercent) : 4,
      requests,
    };
  }
  function rejectCheck(issue: string): never {
    verificationIssue = issue;
    throw unavailable();
  }
  async function verify(key: string, workspace?: string) {
    if (!valid(key))
      rejectCheck("Enter a complete sk-ant- Developer API key from Claude Console. Admin keys and sign-in tokens are unsupported. No key was sent.");
    if (workspace !== undefined && (typeof workspace !== "string" || !/^wrkspc_[a-zA-Z0-9]{1,96}$/.test(workspace)))
      rejectCheck("Enter a workspace ID beginning with wrkspc_ from Claude Console, or leave it blank for a workspace key. No key was sent.");
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15000)]);
    const headers = new Headers({ "x-api-key": key, "anthropic-version": "2023-06-01" });
    if (workspace) headers.set("anthropic-workspace-id", workspace);
    let response: Response;
    try {
      response = await transport(new Request(models, { redirect: "error", signal, headers }));
    } catch {
      rejectCheck(
        signal.aborted
          ? "The Anthropic model check timed out or was cancelled. Try again."
          : "Couldn’t connect securely to api.anthropic.com. Check your internet connection, proxy and certificates.",
      );
    }
    if (response.redirected) rejectCheck("The model check was redirected. Check the connection to api.anthropic.com.");
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      rejectCheck(statusIssue(response.status, workspace));
    }
    if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json"))
      rejectCheck("The model check returned an unexpected response. Check your network or proxy.");
    const record = await response.json().catch(() => null);
    if (signal.aborted) rejectCheck("The Anthropic model check timed out or was cancelled. Try again.");
    if (record?.type !== "model" || record.id !== model) rejectCheck("The response did not confirm Sonnet 4.6. No spending is enabled.");
    if (!client.current()) rejectCheck("The desktop client check expired. Reopen Claude Agent and check the key again.");
  }
  async function change(input: TrialAction) {
    if (updating || !input || input.revision !== view().revision) throw unavailable();
    const state = view();
    const action = input.action;
    if (action === "save" || action === "check" || action === "remove") {
      const prior = action === "check" ? priorGreeting() : undefined;
      if (
        Object.keys(input).length !== (action === "save" ? 3 : 2) + Number(action !== "remove" && Object.hasOwn(input, "workspace")) ||
        state.status === "running" ||
        state.status === "approval" ||
        (action !== "remove" && !prior && (analysis || state.requests || state.reservedCents))
      )
        throw unavailable();
      const old = saved();
      updating = true;
      try {
        // Withdraw before verifying even the syntax of a replacement. A
        // failed check preserves the encrypted key but never its send grant.
        const previous = controller;
        controller = undefined;
        reports.stop();
        checkedWorkspace = undefined;
        verificationIssue = undefined;
        revision = randomUUID();
        await previous?.close();
        if (old && old.enabled) store.disable(old.id);
        if (lifetime.signal.aborted) throw unavailable();
        if (action === "remove") {
          if (!old) throw unavailable();
          store.remove(old.id);
          return view();
        }
        const workspace = input.workspace;
        if (reports.requiredWorkspace && workspace !== reports.requiredWorkspace)
          rejectCheck("Enter the same dedicated workspace ID used for reporting. No key was sent.");
        if (action === "save") {
          await verify(input.key, workspace);
          if (old) store.rotate(old.id, "inference", input.key);
          else store.add({ provider, label: "Anthropic", inference: input.key });
        }
        const account = store.enable(saved().id);
        try {
          if (action === "check") await store.withKey(account, "inference", (key) => verify(key, workspace));
          if (lifetime.signal.aborted || !store.current(account)) throw unavailable();
          reports.bind(account, workspace);
          checkedWorkspace = workspace;
          registry.observe({ ...trialEntitlement(account), value: true, source: { kind: "provider-api", id: "anthropic-model-access" } });
          registry.promote("Verified access to " + model);
          controller = supervisedRuntime(
            {
              db,
              store,
              account,
              identity: client.identity,
              current: () => client.current() && !reports.view()?.discrepancy,
              run: client.run,
              stream(request, sample, index) {
                if (
                  lifetime.signal.aborted ||
                  !store.current(account) ||
                  index !== 0 ||
                  sample !== (prior ? "analysis" : "hello") ||
                  request.url !== messageEndpoint ||
                  request.method !== "POST" ||
                  request.redirect !== "error"
                )
                  throw unavailable();
                if (workspace) request.headers.set("anthropic-workspace-id", workspace);
                return transport(request);
              },
            },
            prior,
          );
        } catch {
          reports.stop();
          store.disable(account.id);
          verificationIssue ??= "The desktop could not enable this account. Check Windows key storage and reopen Claude Agent.";
          throw unavailable();
        }
      } catch {
        if (action !== "remove")
          verificationIssue ??= old
            ? "The saved key could not be updated. To use the existing key, choose Check saved key. Otherwise check Windows key storage."
            : "Couldn’t store the verified key. Check your Windows profile and private account storage.";
        throw unavailable();
      } finally {
        updating = false;
      }
    } else {
      if (action === "send" && (state.blocked || (analysis && (input.sample !== "analysis" || challenge !== Object.hasOwn(input, "question")))))
        throw unavailable();
      if (!controller || !["pause", "resume", "cancel", "send"].includes(action)) throw unavailable();
      controller.change(input);
    }
    return view();
  }
  return {
    view,
    async change(input: TrialAction) {
      try {
        return await change(input);
      } catch {
        throw unavailable();
      }
    },
    async close() {
      lifetime.abort();
      reports.stop();
      await controller?.close();
    },
  };
}
