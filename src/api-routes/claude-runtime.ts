import { randomUUID } from "node:crypto";
import type { Db } from "../db.ts";
import { Billing } from "../billing.ts";
import { AuditLog } from "../messaging/audit.ts";
import { threshold } from "../billing-types.ts";
import type { Statement } from "../billing-statements.ts";
import { Registry, dimensionState } from "../registry/registry.ts";
import { sonnetTariff } from "./pricing.ts";
import { samples, challengePrompt, validQuestion, type Sample, type TrialAction, type ClaudeView } from "./workbench.ts";
import { meteredHttp } from "./metered-http.ts";
import { claudeOperation, requestCeiling, messagesRequest } from "./claude-messages.ts";
import type { Account, Accounts } from "./accounts.ts";
import type { runClaude } from "./claude-sdk.ts";

const route = { id: "claude-agent", name: "Claude Agent" };
interface Runtime {
  db: Db;
  store: Accounts;
  account: Account;
  identity: string;
  current(): boolean;
  run(input: Omit<Parameters<typeof runClaude>[0], "client" | "profile">): ReturnType<typeof runClaude>;
  stream(request: Request, sample: Sample, index: number): Promise<Response>;
  read(lease: Account): Promise<Statement[]>;
  intervalMs?: number;
  control?: "expiry" | "refusal";
}

export function claudeRuntime(options: Runtime) {
  if (options.db.location() !== null || !options.store.synthetic || !options.account.reporting) throw Error("Offline account required.");
  return controller(options, false);
}

type Prior = {
  task: string;
  fingerprint: string;
  revision: number;
  measured?: { task: string; fingerprint: string; input: number; output: number; micros: number };
};
export function supervisedRuntime(options: Omit<Runtime, "control" | "intervalMs" | "read">, prior?: Prior) {
  if (!options.db.location() || options.store.synthetic) throw Error("Durable account required.");
  return controller({ ...options, control: undefined, read: async () => [] }, true, prior);
}

function controller(options: Runtime, supervised: boolean, prior?: Prior) {
  const { db, store, account } = options;
  const challenge = !!prior?.measured;
  const carried = challenge ? 2 : prior ? 1 : 0;
  const extended = challenge ? { monthlyCents: 100, taskCents: 6, stopPercent: 99 } : { monthlyCents: 10, taskCents: 4, stopPercent: 80 };
  const monitored = {
    mode: "monitored",
    sources: ["api"],
    monthlyCents: supervised ? 5 : 100,
    taskCents: supervised ? 4 : options.control === "refusal" ? 2 : 10,
    stopPercent: 80,
  } as const;
  const approvalMs = options.control === "expiry" ? 1500 : 60000;
  if (account.provider !== route.id || !store.current(account)) throw Error("Account unavailable.");
  let lease = account;
  const ledger = (revision: number) => new Billing(db, prior && { ...prior, revision, provider: route.id, account: account.id, tariff: sonnetTariff });
  let billing = ledger(prior?.revision ?? 0);
  let approved = false;
  const registry = new Registry(db);
  const entitlement = supervised
    ? trialEntitlement(account)
    : { kind: "route", subject: "claude-agent-qualification", field: "entitlement", scope: { account: account.id } };
  const ref = registry.reference([entitlement]);
  const available = () => {
    const resolved = registry.resolve(entitlement);
    return dimensionState(resolved) === "confirmed" && JSON.stringify(resolved.seqs) === JSON.stringify(ref.items[0].resolved.seqs);
  };
  if (!available()) throw Error("Missing account enrollment.");
  let revision: string = randomUUID();
  let session: string | undefined;
  let turns: ClaudeView["turns"] = [];
  let status: ClaudeView["status"] = "idle";
  let approval: ClaudeView["approval"];
  let decide: ((allow: boolean) => void) | undefined;
  let notice: string | undefined;
  let closed = false;
  let running: Promise<void> | undefined;
  let active: AbortController | undefined;
  const policy = () => billing.view([route]);
  const row = () => policy().providers[0];
  const enabled = () => !closed && store.current(lease);
  function setSpending(mode: "pause" | "resume" | "extend") {
    const settings = policy();
    const existing = settings.providers[0].override ?? monitored;
    const error = billing.change(
      { kind: "user" },
      {
        provider: route.id,
        revision: mode === "extend" ? prior?.revision : settings.revision,
        rule: mode === "pause" ? { ...existing, mode: "subscription", sources: [] } : mode === "extend" ? { ...monitored, ...extended } : monitored,
        ...(mode !== "pause" && { acceptOvershoot: true }),
      },
      [route],
    );
    if (error) throw Error(error);
  }
  // Only initialize an empty ledger. A pause survives closing or replacing the key.
  if (!prior && !row().override) setSpending("resume");
  const paused = () => row().override?.mode !== "monitored";
  const stopReports = supervised
    ? () => {}
    : billing.statements.schedule(
        async () => {
          const bound = lease;
          if (!enabled() || !available()) return [];
          const reports = await options.read(bound);
          if (!enabled() || lease !== bound || !available()) return [];
          return reports.filter((s) => s.provider === route.id && s.account === account.id);
        },
        { intervalMs: options.intervalMs },
      );
  function view(): ClaudeView {
    const ownerPaused = paused();
    const { gateway, reserved, pending, blocked, charged, override } = row();
    const limit = override ?? monitored;
    const stopCents = threshold(limit.monthlyCents, limit.stopPercent);
    const budgetCents = charged + Math.max(gateway?.budgetCents ?? 0, supervised ? Math.ceil((gateway?.estimatedMicros ?? 0) / 10_000) : 0);
    const exhausted =
      budgetCents + (prior ? reserved : 0) + (challenge ? 5 : requestCeiling) >
      (prior && !approved ? threshold(extended.monthlyCents, extended.stopPercent) : stopCents);
    const requests = Number(
      db.prepare("SELECT COUNT(*) AS n FROM billing_request_holds h JOIN billing_tasks t ON t.id=h.task WHERE t.provider=?").get(route.id)!.n,
    );
    const used = requests > carried;
    const unavailable = prior ? approved || requests !== carried || reserved !== 4 * carried || budgetCents !== 0 : used;
    return {
      available: true,
      revision,
      account: account.label,
      enabled: enabled(),
      ownerPaused,
      discrepancy: !!gateway?.paused,
      exhausted,
      blocked: blocked || (!active && pending !== carried) || ownerPaused || exhausted || !enabled() || !available() || (supervised && unavailable),
      status,
      turns: turns.map((t) => ({ ...t })),
      resumable: !supervised && !!session && !active && enabled() && available(),
      approval: approval && { ...approval },
      notice,
      estimatedMicros: gateway?.estimatedMicros ?? 0,
      reportedCents: gateway?.providerCents ?? null,
      budgetCents,
      reservedCents: reserved,
      stopCents,
      requests,
      ...(supervised && {
        trial: {
          saved: true,
          checked: enabled() && available(),
          used: used || approved,
          ...(prior && { analysis: challenge ? challengePrompt : samples.analysis }),
          ...(challenge && { challenge: true }),
        },
      }),
    };
  }

  async function run(sample: Sample, control: AbortController, question?: string) {
    const bound = lease;
    const resume = session;
    session = undefined;
    const turn = { prompt: question ?? samples[sample], text: "" };
    turns.push(turn);
    const signal = AbortSignal.any([control.signal, AbortSignal.timeout(120000)]);
    const ruleRevision = policy().revision;
    const current = () =>
      !signal.aborted && bound === lease && enabled() && !paused() && options.current() && available() && policy().revision === ruleRevision;
    const key = options.identity;
    let task: string | undefined;
    let stage = "gateway";
    let httpStatus: number | undefined;
    let completedSession: string | undefined;
    let outputLimited = false;
    let settled = false;
    let decisionConsumed = false;
    const approve = async (description: string) => {
      if (!current() || decisionConsumed || sample !== "tool") return false;
      decisionConsumed = true;
      const expires = Date.now() + approvalMs;
      approval = { id: randomUUID(), description, expires };
      status = "approval";
      revision = randomUUID();
      const choice = Promise.withResolvers<boolean>();
      decide = choice.resolve;
      const withdraw = () => choice.resolve(false);
      signal.addEventListener("abort", withdraw, { once: true });
      const timer = setTimeout(() => control.abort(), approvalMs);
      const allowed = await choice.promise;
      clearTimeout(timer);
      signal.removeEventListener("abort", withdraw);
      approval = undefined;
      decide = undefined;
      status = "running";
      revision = randomUUID();
      return allowed === true && Date.now() < expires && current();
    };
    try {
      const guarded = billing.guard({
        ...route,
        workbench: { desktopOnly: true },
        billing: {
          requestMetered: true,
          ...(supervised
            ? { supervisedPricing: { account: account.id, tariff: sonnetTariff } }
            : { offlinePricing: { account: account.id, tariff: sonnetTariff } }),
          verify: (id) => (id === key && current() ? { source: "api", currency: "USD" } : { source: "unknown" }),
          meter: {
            sources: ["api"],
            async read(id) {
              if (!current()) throw Error();
              if (task === id) billing.requests.idle(id);
              return { id, kind: "estimate", currency: "USD", source: "api", at: Date.now(), cents: billing.requests.snapshot(id).reported };
            },
            async cancel() {
              if (!control.signal.aborted) control.abort("meter");
            },
          },
        },
        replies: {
          status: () => undefined,
          async send(id, text, reservation, ownerCurrent) {
            if (!reservation || text !== turn.prompt || id !== key || !ownerCurrent?.(id)) return { error: "Permission changed." };
            task = reservation;
            let initialized = false;
            let index = 0;
            const http = await meteredHttp({
              singleRequest: supervised,
              question,
              task,
              requests: billing.requests,
              current,
              prepare: (path, body) =>
                claudeOperation(path, body, {
                  question,
                  ...(challenge && {
                    onProgress: () => {
                      if (current() && task) billing.requests.streamProgress(task);
                    },
                  }),
                  ...(supervised && { supervised: prior ? ("analysis" as const) : ("hello" as const) }),
                  outputLimited() {
                    outputLimited = true;
                  },
                  progress(point, status) {
                    stage = point;
                    if (status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599) httpStatus = status;
                  },
                  send: (data) =>
                    store.withKey(bound, "inference", (token) => {
                      if (!initialized || !current() || (supervised && index !== 0)) throw Error();
                      return options.stream(messagesRequest(data, token, signal), sample, index++);
                    }),
                }),
            });
            let result: Awaited<ReturnType<typeof runClaude>> | undefined;
            let evidence;
            try {
              if (!current()) throw Error();
              result = await options.run({
                url: http.url,
                key: http.key,
                signal,
                prompt: text,
                onInit() {
                  initialized = true;
                },
                resume,
                approve,
                onText(chunk) {
                  if (current() && turn.text.length + chunk.length <= 64000) turn.text += chunk;
                },
              });
            } catch (error) {
              // A supervised turn has only one upstream operation. An SDK
              // failure after the receipt cannot invalidate its metering.
              // Never infer client success or resume from a gateway receipt.
              if (!supervised) throw error;
            } finally {
              evidence = await http.close();
            }
            if (
              !current() ||
              evidence.failed ||
              !evidence.sent ||
              (supervised && evidence.sent !== 1) ||
              (await billing.requests.complete(task, evidence.sent)) !== "provisional"
            )
              throw Error();
            settled = true;
            // Accounting survives a late cancellation. The session itself is
            // published only after the guard and every writer wait below.
            completedSession = result?.sessionId;
            return { id: task };
          },
        },
      });
      const result = await guarded.replies!.send(
        key,
        turn.prompt,
        undefined,
        (id) => key === id && current(),
        () => (current() ? undefined : "Session withdrawn."),
      );
      if ("error" in result || !current()) throw Error();
      // SDK success alone says nothing about whether the owner received
      // an answer. A complete receipt can accompany an empty text block.
      if (supervised && settled && (outputLimited || (completedSession && !turn.text.trim()))) {
        status = "partial";
        const reason = outputLimited ? "Claude reached the output limit. " : "";
        const reply = turn.text.trim() ? "The reply may be incomplete." : "No reply text was received.";
        notice = reason + reply + " Usage was measured and the cost is estimated.";
        return;
      }
      if (!completedSession) throw Error();
      session = completedSession;
      status = "completed";
    } catch {
      if (task && !settled && billing.requests.stop(task) && supervised) {
        // The listener's finally has joined every writer. Never release a
        // task with even one hold, regardless of the client exit status.
        try {
          billing.requests.retireUnsent(route.id, sonnetTariff, task);
        } catch {
          /* Recovery retries under the directory lock at startup. */
        }
      }
      status = control.signal.aborted && control.signal.reason !== "meter" ? "cancelled" : "failed";
      const diagnostic = "Last step · " + stage + (httpStatus ? " · HTTP " + httpStatus : "") + ".";
      if (supervised && task) {
        try {
          new AuditLog(db).record({ kind: "system", component: "billing" }, "claude-trial", task, status, diagnostic);
        } catch {
          // A diagnostic is never a settlement or evidence of non-delivery.
        }
      }
      notice =
        supervised && settled
          ? "The client did not finish the turn. Usage was measured and the cost is estimated. No retry was sent."
          : supervised
            ? row().pending
              ? diagnostic + " Final usage is unverified. The reservation remains in place. Check your Anthropic workspace."
              : "The request did not finish. Check the account and spending status."
            : row().pending
              ? "The unfinished prompt remains reserved. Restart the disposable demo to reset it."
              : completedSession
                ? "The session was withdrawn. Completed usage still counts toward the budget."
                : "No completed response. Check the offline client and budget.";
    } finally {
      active = undefined;
      approval = undefined;
      decide = undefined;
      revision = randomUUID();
    }
  }

  function change(body: unknown) {
    const input = body as TrialAction;
    if (
      closed ||
      !input ||
      input.revision !== revision ||
      Object.keys(input).length !== (input.action === "send" ? (challenge ? 4 : 3) : input.action === "decide" ? 4 : 2)
    )
      throw Error();
    switch (input.action) {
      case "send": {
        const question = "question" in input ? input.question : undefined;
        if (challenge ? !validQuestion(question) : "question" in input) throw Error();
        if (supervised ? input.sample !== (prior ? "analysis" : "hello") : input.sample === "analysis") throw Error();
        if (active || typeof input.sample !== "string" || !Object.hasOwn(samples, input.sample) || view().blocked || (input.sample === "followup" && !session))
          throw Error();
        if (prior) {
          // Only the new, separately confirmed send expands this allowance.
          // No restart, verification, report, or resume can do so.
          const rule = row().override;
          if (
            !options.current() ||
            policy().revision !== prior.revision ||
            rule?.mode !== "monitored" ||
            rule.monthlyCents !== (challenge ? 10 : 5) ||
            rule.taskCents !== 4 ||
            rule.stopPercent !== 80 ||
            rule.sources.length !== 1 ||
            rule.sources[0] !== "api"
          )
            throw Error();
          setSpending("extend");
          approved = true;
          billing = ledger(prior.revision + 1);
        }
        active = new AbortController();
        status = "running";
        notice = undefined;
        running = run(input.sample, active, question);
        break;
      }
      case "decide":
        if (!approval || !decide || approval.id !== input.id || typeof input.allow !== "boolean" || Date.now() >= approval.expires || active?.signal.aborted)
          throw Error();
        decide(input.allow);
        approval = undefined;
        decide = undefined;
        break;
      case "pause":
        active?.abort();
        setSpending("pause");
        break;
      case "resume":
        if (prior || !paused()) throw Error();
        setSpending("resume");
        break;
      case "disable":
        active?.abort();
        store.disable(account.id);
        session = undefined;
        break;
      case "enable":
        if (supervised || enabled() || active) throw Error();
        lease = store.enable(account.id);
        break;
      case "cancel":
        if (!active) throw Error();
        active.abort();
        break;
      case "new":
        if (active) throw Error();
        turns = [];
        session = undefined;
        status = "idle";
        notice = undefined;
        break;
      default:
        throw Error();
    }
    revision = randomUUID();
  }
  return {
    view,
    change,
    async close() {
      closed = true;
      stopReports();
      active?.abort();
      await running;
    },
  };
}

export function trialEntitlement(account: Account) {
  return { kind: "route", subject: "claude-agent-supervised", field: "entitlement", scope: { account: account.id, connection: account.revision } };
}
