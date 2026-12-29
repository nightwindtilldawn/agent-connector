import type { openClaudeSession } from "./openai-session.ts";
import { validLimits } from "./provider-catalog.ts";
import { model } from "./claude-messages.ts";
import { randomUUID } from "node:crypto";
import { Billing } from "../billing.ts";
import { threshold } from "../billing-types.ts";
import { recoverBillingRequests } from "../billing-requests.ts";
import { Registry, dimensionState } from "../registry/registry.ts";
import type { Db } from "../db.ts";
import type { Accounts, Account } from "./accounts.ts";
import type { openClaudeClient } from "./claude-sdk.ts";
import { claudeOperation, messagesRequest, conversationBudget, type Conversation, type FileCall } from "./claude-messages.ts";
import { conversationCosts, type ConversationReport } from "./conversation-costs.ts";
import type { conversationProject } from "./conversation-project.ts";
import { journal } from "./conversation-journal.ts";
import { meteredHttp } from "./metered-http.ts";
import { sonnetTariff } from "./pricing.ts";
import { validPrompt, type ClaudeView, type ClaudeAction } from "./workbench.ts";

const route = { id: "claude-agent", name: "Claude Agent" };
const continuation = "Continue the previous answer from where it stopped. Do not repeat the completed part.";
const refuse = () => Error("Conversation action unavailable.");
interface Options {
  db: Db;
  store: Accounts;
  account: Account;
  client: Pick<Awaited<ReturnType<typeof openClaudeClient>>, "identity" | "current" | "run">;
  project: ReturnType<typeof conversationProject>;
  stream: (request: Request) => Promise<Response>;
  read: () => Promise<readonly ConversationReport[]>;
  intervalMs?: number;
}

function planned(turns: ClaudeView["turns"], prompt: string, available: number) {
  const tools = available >= 12;
  const budgetCents = Math.min(24, Math.floor(available / (tools ? 2 : 1)));
  // Keep whole exchanges. No assistant output from failed or cancelled attempts
  // becomes context. Leave room for the tools, formatting and one result.
  const history: Conversation["history"][number][] = [];
  let bytes = Buffer.byteLength(JSON.stringify(prompt)) + (tools ? 1600 : 256);
  const maxBytes = Math.min(32000, Math.floor((budgetCents * 10000 - 15 * 128) / 3) - 1000);
  if (bytes > maxBytes) return;
  let shortened = false;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if ((t.status !== "completed" && t.status !== "partial") || !t.text.trim() || !t.measurement?.provisional) continue;
    const pair = [Object.freeze({ role: "user" as const, content: t.prompt }), Object.freeze({ role: "assistant" as const, content: t.text })];
    const size = Buffer.byteLength(JSON.stringify(pair));
    if (bytes + size > maxBytes) {
      shortened = true;
      if (!history.length) {
        const tail = Array.from(t.text)
          .slice(-Math.max(1, Math.floor((maxBytes - bytes - 256) / 6)))
          .join("");
        if (maxBytes - bytes > 512 && tail.trim()) {
          history.push(Object.freeze({ role: "user", content: "Earlier exchange (excerpt)" }), Object.freeze({ role: "assistant", content: tail }));
          bytes += Buffer.byteLength(JSON.stringify(history));
        }
      }
      break;
    }
    bytes += size;
    history.unshift(...pair);
  }
  const maxTokens = conversationBudget(bytes, budgetCents).maxTokens;
  return { conversation: Object.freeze({ prompt, tools, budgetCents, maxTokens, history: Object.freeze(history) }), shortened };
}

// The desktop host holds the private simulator lock for the entire controller
// lifetime. No renderer command can choose the account, paths, price or upstream.
export function conversations(opts: Options) {
  if (!opts.store.synthetic || !opts.account.reporting) throw refuse();
  return runtime(opts);
}
type Access = ReturnType<typeof openClaudeSession>;
type Desktop = Omit<Options, "store" | "read" | "account" | "intervalMs"> & { access: Access };
export async function supervisedConversations(opts: Desktop) {
  const { access, client, stream } = opts;
  const { account, store, limits, project } = access;
  if (
    account.provider !== route.id ||
    account.enabled ||
    !store.current(account) ||
    !client.current() ||
    !validLimits(limits) ||
    !limits.taskCents ||
    (account.reporting && !project) ||
    (project && project !== account.id)
  )
    throw refuse();
  const signal = AbortSignal.timeout(15000);
  const response = await store.withKey(account, "inference", (key) => {
    const headers = new Headers({ "x-api-key": key, "anthropic-version": "2023-06-01" });
    if (project) headers.set("anthropic-workspace-id", project);
    if (!store.current(account) || !client.current()) throw refuse();
    return stream(new Request("https://api.anthropic.com/v1/models/" + model, { headers, signal, redirect: "error" }));
  });
  if (response.redirected || response.status !== 200 || !response.headers.get("content-type")?.startsWith("application/json")) throw refuse();
  const evidence = await response.json();
  if (signal.aborted || evidence?.type !== "model" || evidence.id !== model) throw refuse();
  return runtime({ ...opts, account, store }, access);
}
function runtime(opts: Omit<Options, "store" | "read"> & { store: Pick<Accounts, "current" | "withKey">; read?: Options["read"] }, access?: Access) {
  const { db, store, account, project, client } = opts;
  if (!db.location() || !store.current(account) || account.provider !== route.id) throw refuse();
  const registry = new Registry(db);
  const entitlement = { kind: "route", subject: "claude-agent-qualification", field: "entitlement", scope: { account: account.id } };
  const grant = registry.reference([entitlement]).items[0].resolved.seqs;
  let closed = false;
  const authorized = () => {
    if (closed || !client.current() || !store.current(account)) return false;
    if (access) return true;
    const resolved = registry.resolve(entitlement);
    return dimensionState(resolved) === "confirmed" && JSON.stringify(resolved.seqs) === JSON.stringify(grant);
  };
  if (!authorized()) throw refuse();
  recoverBillingRequests(db);
  const billing = new Billing(db);
  billing.requests.retireUnsent(route.id, sonnetTariff);
  const chat = journal(db, access ? JSON.stringify([account.id, account.revision]) : account.id);
  const policy = () => billing.view([route]);
  const rule = () => policy().providers[0].override;
  const spending = (pause: boolean) => {
    const existing = access?.limits ?? rule() ?? { monthlyCents: 100, taskCents: 49, stopPercent: 99 };
    const next = { ...existing, mode: pause ? "subscription" : "monitored", sources: pause ? [] : ["api"] };
    if (billing.change({ kind: "user" }, { revision: policy().revision, provider: route.id, rule: next, ...(pause ? {} : { acceptOvershoot: true }) }, [route]))
      throw refuse();
  };
  const prior = rule();
  if (
    !prior ||
    (access &&
      (prior.monthlyCents !== access.limits.monthlyCents || prior.taskCents !== access.limits.taskCents || prior.stopPercent !== access.limits.stopPercent))
  )
    spending(!!prior && prior.mode !== "monitored");
  const lifetime = new AbortController();
  const costs = conversationCosts({
    db,
    store,
    account,
    current: authorized,
    read: opts.read,
    intervalMs: opts.intervalMs,
    grossFloor: !!access,
    pauseOnConflict: !!access,
    ...(access && account.reporting
      ? {
          workspace: access.project,
          readCosts: (url, init) => {
            if (!authorized()) throw refuse();
            const request = new Request(url, init);
            return opts.stream(new Request(request, { signal: AbortSignal.any([request.signal, lifetime.signal]) }));
          },
        }
      : {}),
  });
  let revision: string = randomUUID();
  let active: AbortController | undefined;
  let running: Promise<void> | undefined;
  let approval: ClaudeView["approval"];
  let decide: ((allowed: boolean) => void) | undefined;
  let draft: string | undefined;
  const changeRevision = () => {
    revision = randomUUID();
  };
  function allowance() {
    const current = costs.view();
    const r = rule()!;
    return Math.min(
      threshold(Math.min(r.taskCents, r.monthlyCents - current.budgetCents), r.stopPercent),
      current.stopCents - current.budgetCents - current.reservedCents,
    );
  }
  function view(): ClaudeView {
    if (closed) throw refuse();
    const state = chat.view();
    if (draft !== undefined && state.turns.length) state.turns.at(-1)!.text = draft;
    const money = costs.view();
    const { includedCents, paidCents, reportStatus, through, unknownCents, ...summary } = money;
    const available = allowance();
    const plan = planned(state.turns, "x", available);
    const lastMeasurement = state.turns.at(-1)?.measurement;
    return {
      available: true,
      ...summary,
      revision,
      enabled: authorized(),
      account: account.label,
      status: state.status,
      blocked: !!active || money.blocked || !plan,
      exhausted: money.exhausted || (!active && !plan),
      turns: state.turns,
      approval: approval && { ...approval },
      notice: state.notice,
      resumable: !active && !!state.turns.length,
      lastMeasurement,
      requests: Number(db.prepare("SELECT COUNT(*) AS n FROM billing_request_holds").get()!.n),
      conversation: {
        id: state.id,
        sessions: state.sessions,
        canContinue: state.canContinue && !!planned(state.turns, continuation, available)?.conversation.history.length,
        maxOutput: plan?.conversation.maxTokens ?? 0,
        monthlyCents: rule()!.monthlyCents,
        project: access ? "Private notes" : "Delivery plan",
        ...(access ? { supervised: { workspace: access.project, reporting: account.reporting, rehearsal: access.rehearsal } } : {}),
        files: [...project.files],
        unknownMicros: unknownCents === null ? null : unknownCents * 10000,
        paidMicros: paidCents === null ? null : paidCents * 10000,
        includedMicros: includedCents === null ? null : includedCents * 10000,
        reportStatus,
        through,
      },
    };
  }

  async function run(id: string, conversation: Conversation, control: AbortController, shortened: boolean) {
    const signal = AbortSignal.any([control.signal, AbortSignal.timeout(180000)]);
    const policyRevision = policy().revision;
    let task: string | undefined;
    let measured = false,
      limited = false,
      completed = false,
      initialized = false;
    let permission: { call: FileCall; apply: () => string } | undefined;
    let checkpoint = 0;
    let edited = false;
    const current = () =>
      !signal.aborted &&
      active === control &&
      authorized() &&
      policy().revision === policyRevision &&
      rule()?.mode === "monitored" &&
      !costs.view().discrepancy;
    async function approve(description: string, call?: FileCall) {
      if (!current() || !call || approval || permission) return false;
      let apply: () => string;
      try {
        apply = project.prepare(call);
      } catch {
        return false;
      }
      const expires = Date.now() + 60000;
      const choice = Promise.withResolvers<boolean>();
      approval = { id: randomUUID(), description, expires };
      decide = choice.resolve;
      chat.save(id, draft!, "approval");
      changeRevision();
      const withdraw = () => choice.resolve(false);
      signal.addEventListener("abort", withdraw, { once: true });
      const timer = setTimeout(withdraw, 60000);
      try {
        if ((await choice.promise) && Date.now() < expires && current()) {
          permission = { call, apply };
          return true;
        }
        return false;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", withdraw);
        approval = undefined;
        decide = undefined;
        chat.save(id, draft!, "running");
        changeRevision();
      }
    }
    try {
      const guarded = billing.guard({
        ...route,
        workbench: { desktopOnly: true },
        billing: {
          requestMetered: true,
          supervisedPricing: { account: account.id, tariff: sonnetTariff },
          verify: (key) => (key === client.identity && current() ? { source: "api", currency: "USD" } : { source: "unknown" }),
          meter: {
            sources: ["api"],
            async read(key) {
              if (!current()) throw refuse();
              if (task === key) billing.requests.idle(key);
              return { id: key, at: Date.now(), source: "api", kind: "estimate", currency: "USD", cents: billing.requests.snapshot(key).reported };
            },
            async cancel() {
              control.abort("meter");
            },
          },
        },
        replies: {
          status: () => undefined,
          async send(key, text, reservation, ownerCurrent) {
            if (!reservation || key !== client.identity || text !== conversation.prompt || !ownerCurrent?.(key)) throw refuse();
            task = reservation;
            chat.bind(id, task);
            const http = await meteredHttp({
              conversation,
              task,
              requests: billing.requests,
              current,
              prepare: (path, body) =>
                claudeOperation(path, body, {
                  conversation,
                  onProgress() {
                    if (current()) billing.requests.streamProgress(reservation);
                  },
                  outputLimited() {
                    limited = true;
                  },
                  send: (data) =>
                    store.withKey(account, "inference", (token) => {
                      if (!initialized || !current() || (!access && !token.startsWith("synthetic-"))) throw refuse();
                      const request = messagesRequest(data, token, signal);
                      if (access?.project) request.headers.set("anthropic-workspace-id", access.project);
                      return opts.stream(request);
                    }),
                }),
            });
            // Seal the listener on cancellation even if the client takes time
            // to exit. Only fully drained, individually reported calls settle.
            let closing: Promise<void> | undefined;
            let failed = false;
            const drain = () => {
              closing ??= http
                .close()
                .then(async (evidence) => {
                  failed = evidence.failed;
                  if (!measured && evidence.sent) measured = (await billing.requests.complete(reservation, evidence.sent)) === "provisional";
                })
                .catch(() => {
                  failed = true;
                });
              return closing;
            };
            const seal = () => {
              void drain();
              const sent = http.sealedCount();
              if (sent && !measured) measured = billing.requests.completeIdle(reservation, sent);
            };
            signal.addEventListener("abort", seal, { once: true });
            try {
              if (!current()) throw refuse();
              await client.run({
                url: http.url,
                key: http.key,
                signal,
                conversation,
                prompt: text,
                approve,
                onInit() {
                  initialized = true;
                },
                async file(call) {
                  const grant = permission;
                  permission = undefined;
                  if (!grant || grant.call !== call || !current()) throw refuse();
                  const result = grant.apply();
                  edited = call.name === "edit";
                  return result;
                },
                onText(chunk) {
                  if (!current()) throw refuse();
                  if (draft!.length + chunk.length > 131072) throw refuse();
                  draft += chunk;
                  if (Date.now() - checkpoint >= 250) {
                    chat.save(id, draft!, "running");
                    checkpoint = Date.now();
                  }
                },
              });
              completed = true;
            } catch {
              /* Independently settle only a complete gateway exchange. */
            } finally {
              await drain();
              signal.removeEventListener("abort", seal);
            }
            if (!current() || failed || !measured) throw refuse();
            return { id: reservation };
          },
        },
      });
      const result = await guarded.replies!.send(
        client.identity,
        conversation.prompt,
        undefined,
        (key) => key === client.identity && current(),
        () => (current() ? undefined : "Withdrawn."),
      );
      if ("error" in result || !current() || !measured) throw refuse();
      const text = draft!;
      const partial = limited || !text.trim() || !completed;
      const note = !text.trim()
        ? "No reply text was received."
        : limited
          ? "Output limit reached. Continue to request the next part."
          : !completed
            ? "The client stopped before finishing. Usage was measured."
            : shortened
              ? "Only recent context was sent. The full transcript is saved locally."
              : undefined;
      chat.save(id, text, partial ? "partial" : "completed", limited, note);
    } catch {
      if (task && !measured && billing.requests.stop(task)) billing.requests.retireUnsent(route.id, sonnetTariff, task);
      const cancelled = control.signal.aborted && control.signal.reason !== "meter";
      const note =
        (cancelled ? "Cancelled." : "Turn interrupted.") +
        (edited ? " The approved edit was applied." : "") +
        (measured ? " Usage was measured." : costs.view().reservedCents ? " Usage remains on hold. No retry was sent." : " No request is pending.");
      chat.save(id, draft ?? "", cancelled ? "cancelled" : "failed", false, note);
    } finally {
      approval = undefined;
      decide = undefined;
      draft = undefined;
      active = undefined;
      changeRevision();
    }
  }
  function quote(input: Extract<ClaudeAction, { action: "prompt" | "continue" }>) {
    if (
      closed ||
      !input ||
      input.revision !== revision ||
      !["prompt", "continue"].includes(input.action) ||
      !authorized() ||
      Object.keys(input).length !== (input.action === "prompt" ? 3 : 2)
    )
      throw refuse();
    const state = view();
    if (state.blocked || active || (input.action === "continue" && !state.conversation!.canContinue)) throw refuse();
    const prompt = input.action === "prompt" ? input.text : continuation;
    if (!validPrompt(prompt) || (access && /(?:sk-|xai-|AIza)[a-zA-Z0-9_-]{12,}/.test(prompt))) throw refuse();
    const plan = planned(state.turns, prompt, allowance());
    if (!plan) throw refuse();

    return { plan, prompt };
  }
  let pending: { nonce: string; until: number; input: Parameters<typeof quote>[0]; fingerprint: string } | undefined;
  function prepare(body: unknown) {
    pending = undefined;
    if (!access) throw refuse();
    const input = structuredClone(body) as Parameters<typeof quote>[0];
    const { plan, prompt } = quote(input);
    const c = plan.conversation;
    const nonce = randomUUID();
    pending = { nonce, input, until: Date.now() + 120000, fingerprint: JSON.stringify([plan, policy().revision, costs.view().budgetCents]) };
    return {
      nonce,
      prompt,
      model,
      project: access.project,
      history: c.history.length / 2,
      max: c.maxTokens,
      tools: c.tools,
      reservedCents: access.limits.taskCents,
      ceiling: c.budgetCents * (c.tools ? 2 : 1),
      stopCents: costs.view().stopCents,
    };
  }
  function confirm(nonce: string) {
    const request = pending;
    pending = undefined;
    if (
      !request ||
      request.nonce !== nonce ||
      Date.now() >= request.until ||
      request.fingerprint !== JSON.stringify([quote(request.input).plan, policy().revision, costs.view().budgetCents])
    )
      throw refuse();
    apply(request.input, true);
  }
  function apply(body: unknown, confirmed = false) {
    const input = body as ClaudeAction;
    if (closed || !input || input.revision !== revision) throw refuse();
    const keys = Object.keys(input);
    const exact = (...fields: string[]) => {
      if (keys.length !== fields.length + 2 || !["action", "revision", ...fields].every((k) => keys.includes(k))) throw refuse();
    };
    switch (input.action) {
      case "prompt":
      case "continue": {
        if (access && !confirmed) throw refuse();
        const { plan, prompt } = quote(input);
        const id = chat.start(prompt);
        draft = "";
        active = new AbortController();
        running = run(id, plan.conversation, active, plan.shortened);
        break;
      }
      case "new":
        exact();
        if (active) throw refuse();
        chat.create();
        break;
      case "select":
        exact("id");
        if (active || typeof input.id !== "string") throw refuse();
        chat.select(input.id);
        break;
      case "decide":
        exact("id", "allow");
        if (!approval || input.id !== approval.id || !decide || typeof input.allow !== "boolean" || Date.now() >= approval.expires) throw refuse();
        decide(input.allow);
        decide = undefined;
        break;
      case "cancel":
        exact();
        if (!active || active.signal.aborted) throw refuse();
        active.abort();
        break;
      case "pause":
        exact();
        active?.abort();
        spending(true);
        break;
      case "resume":
        exact();
        if (active || !authorized() || rule()?.mode !== "subscription" || costs.view().discrepancy || costs.view().exhausted || costs.view().reservedCents)
          throw refuse();
        spending(false);
        break;
      default:
        throw refuse();
    }
    changeRevision();
  }
  return {
    view,
    prepare,
    confirm,
    dismiss() {
      pending = undefined;
    },
    change(body: unknown) {
      pending = undefined;
      apply(body);
    },
    poll: costs.poll,
    async close() {
      closed = true;
      lifetime.abort();
      costs.close();
      active?.abort();
      await running;
      access?.store.close();
    },
  };
}
