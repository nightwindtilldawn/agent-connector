import { randomUUID } from "node:crypto";
import type { Db } from "../db.ts";
import { Billing } from "../billing.ts";
import { threshold } from "../billing-types.ts";
import { recoverBillingRequests, requestFingerprint } from "../billing-requests.ts";
import { conversationFixtureAccount, type Accounts, type Account } from "./accounts.ts";
import { openAITransport, gptStream, checkGPTModel } from "./openai-transport.ts";
import type { GPTSession } from "./openai-session.ts";
import { gptTimeout, untilAbort } from "./openai-timeout.ts";
import type { GPTApproval } from "./provider-catalog.ts";
import { conversationCosts } from "./conversation-costs.ts";
import { reconciliationIntervalMs } from "./pricing.ts";
import { journal } from "./conversation-journal.ts";
import { validLimits, type ApiLimits, type ApiProvider, type PreviewCommand, type PreviewView } from "./provider-catalog.ts";
import { providerStatement, type CostWindow } from "./provider-costs.ts";
import { selectedModel, textModels, type TextModel } from "./provider-models.ts";
import { textReceipt, textRequest, type Message } from "./provider-text.ts";
import { validPrompt } from "./workbench.ts";

export interface PreviewTransport {
  send(request: Request): Promise<Response>;
  collect(key: string): Promise<CostWindow[]>;
}
const refuse = () => Error("Preview action unavailable.");
const continuation = "Continue the previous reply from where it ended.";

function quote(model: TextModel, turns: PreviewView["turns"], prompt: string, ceiling: number) {
  const messages: Message[] = [{ role: "user", content: prompt }];
  const size = (items: Message[]) => Buffer.byteLength(JSON.stringify(items)) + 64 * items.length;
  let bytes = size(messages) + 512;
  const limit = Math.min(32000, Math.floor((ceiling * 1e7 - 128 * model.output) / model.input));
  if (bytes > limit) return;
  let shortened = false;
  for (const t of turns.slice().reverse()) {
    if (!t.measurement?.provisional || !t.text.trim() || !["completed", "partial"].includes(t.status)) continue;
    const pair: Message[] = [
      { role: "user", content: t.prompt },
      { role: "assistant", content: t.text },
    ];
    if (bytes + size(pair) > limit) {
      shortened = true;
      break;
    }
    messages.unshift(...pair);
    bytes += size(pair);
  }
  const max = Math.min(8192, Math.floor((ceiling * 1e7 - bytes * model.input) / model.output));
  return { messages, max, shortened, ceiling: Math.ceil((bytes * model.input + max * model.output) / 1e7) };
}

// Owned by the offline desktop worker with its own profile lock. No access
// to the key vault, enabled desktop accounts, HTTP server or native clients.
export function previewChat(db: Db, provider: ApiProvider, limits: ApiLimits, transport: PreviewTransport, intervalMs = 15000) {
  if (
    !db.location() ||
    !textModels.some((m) => m.provider === provider) ||
    !validLimits(limits) ||
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='gpt_profile'").get()
  )
    throw refuse();
  db.exec("CREATE TABLE IF NOT EXISTS preview_owner(provider TEXT PRIMARY KEY) STRICT");
  if (db.prepare("SELECT provider FROM preview_owner WHERE provider<>?").get(provider)) throw refuse();
  db.prepare("INSERT OR IGNORE INTO preview_owner VALUES (?)").run(provider);
  const store = conversationFixtureAccount();
  const account = store.enable(
    store.add({ provider, label: "Offline preview", inference: "synthetic-" + randomUUID(), reporting: "synthetic-" + randomUUID() }).id,
  );
  return chatRuntime(db, provider, limits, transport, intervalMs, store, account);
}

export function supervisedChat(db: Db, session: GPTSession, send: (req: Request) => Promise<Response>) {
  const { account, store, limits, project, rehearsal } = session;
  if (
    !db.location() ||
    !validLimits(limits) ||
    !limits.taskCents ||
    !store.current(account) ||
    account.provider !== "openai-api" ||
    account.enabled ||
    (account.reporting && !project) ||
    (project && project !== account.id) ||
    account.id === "offline-conversation-fixture" ||
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='preview_owner'").get()
  )
    throw refuse();
  db.exec("CREATE TABLE IF NOT EXISTS gpt_profile(provider TEXT,account TEXT,rehearsal INTEGER NOT NULL,PRIMARY KEY(provider,account)) STRICT");
  if (db.prepare("SELECT 1 FROM gpt_profile WHERE rehearsal<>?").get(Number(rehearsal))) throw refuse();
  db.prepare("INSERT OR IGNORE INTO gpt_profile VALUES(?,?,?)").run(account.provider, account.id, Number(rehearsal));
  const lifetime = new AbortController();
  const transport = openAITransport(project, (req) => {
    if (lifetime.signal.aborted || !store.current(account) || req.signal.aborted) throw refuse();
    return send(req.url.includes("/organization/costs") ? new Request(req, { signal: AbortSignal.any([req.signal, lifetime.signal]) }) : req);
  });
  const runtime = chatRuntime(db, "openai-api", limits, transport, reconciliationIntervalMs, store, account, session);
  return {
    ...runtime,
    async close() {
      lifetime.abort();
      await runtime.close();
    },
  };
}
function chatRuntime(
  db: Db,
  provider: ApiProvider,
  limits: ApiLimits,
  transport: PreviewTransport,
  intervalMs: number,
  store: Pick<Accounts, "current" | "withKey" | "close">,
  account: Account,
  gpt?: GPTSession,
) {
  const models = textModels.filter((m) => m.provider === provider);
  let closed = false;
  const authorized = () => !closed && store.current(account);
  recoverBillingRequests(db);
  const billing = new Billing(db);
  for (const m of models) billing.requests.retireUnsent(provider, m.tariff);
  // Never send earlier conversation history under a replacement key.
  const chat = journal(db, gpt ? JSON.stringify([account.id, account.revision]) : account.id, models[0].id);
  const route = { id: provider };
  const policy = () => billing.view([route]);
  const { monthlyCents, taskCents, stopPercent } = limits;
  function spending(pause: boolean) {
    const rule = { monthlyCents, taskCents, stopPercent, mode: pause ? "subscription" : "monitored", sources: pause ? [] : ["api"] };
    if (billing.change({ kind: "user" }, { provider, revision: policy().revision, rule, ...(pause ? {} : { acceptOvershoot: true }) }, [route])) throw refuse();
  }
  const prior = policy().providers[0].override;
  if (!prior || prior.monthlyCents !== monthlyCents || prior.taskCents !== taskCents || prior.stopPercent !== stopPercent)
    spending(!!prior && prior.mode !== "monitored");
  const costs = conversationCosts({
    db,
    store,
    account,
    current: authorized,
    intervalMs,
    grossFloor: true,
    pauseOnConflict: !!gpt,
    read: !account.reporting
      ? undefined
      : async () =>
          store.withKey(account, "reporting", async (key) => {
            const windows = await transport.collect(key);
            const statements = [];
            for (const w of windows) {
              try {
                statements.push(providerStatement(provider, account.id, w));
              } catch {
                /* A different month can still be complete. */
              }
            }
            return statements;
          }),
  });
  let revision: string = randomUUID();
  let active: AbortController | undefined;
  let running: Promise<void> | undefined;
  let draft = "";
  const budget = costs.view;
  function allowance() {
    const { stopCents, budgetCents, reservedCents } = budget();
    return Math.min(threshold(Math.min(taskCents, monthlyCents - budgetCents), stopPercent), stopCents - budgetCents - reservedCents);
  }
  function view(): PreviewView {
    if (closed) throw refuse();
    const state = chat.view();
    if (active && draft && state.turns.length) state.turns.at(-1)!.text = draft;
    const model = selectedModel(provider, state.model);
    const money = budget();
    const available = allowance();
    const canContinue = state.canContinue && (quote(model, state.turns, continuation, available)?.messages.length ?? 0) > 1;
    return {
      ...state,
      ...money,
      ...(gpt ? { supervised: { project: gpt.project, reporting: account.reporting, rehearsal: gpt.rehearsal } } : {}),
      monthlyCents,
      taskCents,
      revision,
      provider,
      canContinue,
      running: !!active,
      blocked: !!active || money.blocked || !quote(model, [], "x", available),
    };
  }
  async function run(id: string, session: string, prompt: string, model: TextModel, plan: NonNullable<ReturnType<typeof quote>>, control: AbortController) {
    let task: string | undefined;
    let measured = false;
    let answer = "",
      limited = false;
    const policyRevision = policy().revision;
    const deadline = gpt ? gptTimeout(control.signal) : undefined;
    const signal = deadline?.signal ?? AbortSignal.any([control.signal, AbortSignal.timeout(9500)]);
    let release: (() => void) | undefined;
    const stillAuthorized = () =>
      active === control && !control.signal.aborted && authorized() && policy().revision === policyRevision && !costs.view().discrepancy;
    const current = () => stillAuthorized() && (deadline?.current() ?? !signal.aborted);
    let checking = !!gpt;
    // Only local stage labels and a numeric HTTP status cross the gateway.
    // Keep this outside forward(), which intentionally discards exceptions.
    let stage = "admission";
    let http = "";
    const observeStatus = (response: Response) => {
      const status = response.status;
      if (Number.isInteger(status) && status >= 100 && status <= 599) http = " · HTTP " + status;
      return response;
    };
    try {
      if (gpt) {
        const checkSignal = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
        await store.withKey(account, "inference", (token) =>
          untilAbort(
            checkSignal,
            checkGPTModel(model, token, gpt.project, (req) => transport.send(req).then(observeStatus), checkSignal),
          ),
        );
        if (!current() || plan.ceiling > allowance()) throw refuse();
        checking = false;
        http = "";
      }
      const pricing = { account: account.id, tariff: model.tariff };
      const guarded = billing.guard({
        ...route,
        workbench: { desktopOnly: true },
        billing: {
          requestMetered: true,
          ...(gpt ? { supervisedPricing: pricing } : { previewPricing: pricing }),
          verify: (key) => (key === session && current() ? { source: "api", currency: "USD" } : { source: "unknown" }),
          meter: {
            sources: ["api"],
            async read(key) {
              if (!current()) throw refuse();
              return { id: key, at: Date.now(), kind: "estimate", source: "api", currency: "USD", cents: billing.requests.snapshot(key).reported };
            },
            async cancel() {
              control.abort("meter");
            },
          },
        },
        replies: {
          status: () => undefined,
          async send(key, text, reservation, ownerCurrent) {
            if (!reservation || key !== session || text !== prompt || !ownerCurrent?.(key)) throw refuse();
            task = reservation;
            chat.bind(id, reservation);
            const identity = requestFingerprint(JSON.stringify([provider, model.tariff, session, plan]));
            const outcome = await billing.requests.forward({ task: reservation, attempt: id, identity, ceiling: plan.ceiling }, current, async (report) => {
              stage = "dispatch";
              const response = await store.withKey(account, "inference", (token) => {
                if (!current()) throw refuse();
                const request = textRequest(model, plan.messages, plan.max, token, signal, gpt);
                if (deadline) {
                  release = billing.requests.trackGPT(reservation, id, { signal, expiresAt: deadline.expiresAt, current });
                  deadline.progress();
                }
                const post = transport.send(request);
                return deadline ? untilAbort(signal, post) : post;
              });
              if (gpt) observeStatus(response);
              const result = deadline
                ? await gptStream(
                    model,
                    response,
                    plan.max,
                    (text) => {
                      if (!current()) throw refuse();
                      deadline.progress();
                      draft = text;
                    },
                    (code) => {
                      stage = code;
                    },
                    signal,
                  )
                : await textReceipt(model, response, plan.max);
              deadline?.drained();
              if (gpt && !current()) throw refuse();
              stage = "receipt commit";
              if ((await report(result.usage)) !== "counted") throw refuse();
              stage = "token breakdown";
              if (result.detailsKnown) chat.split(reservation, result.usage.tokens.cached, result.usage.tokens.reasoning);
              answer = result.text;
              limited = result.limited;
              stage = "settlement";
            });
            if (outcome !== "sent" || (gpt && !current()) || (await billing.requests.complete(reservation, 1)) !== "provisional") throw refuse();
            measured = true;
            return { id: reservation };
          },
        },
      });
      const result = await guarded.replies!.send(
        session,
        prompt,
        undefined,
        (key) => key === session && current(),
        () => (current() ? undefined : "Withdrawn."),
      );
      // The GPT writer checked the deadline inside the successful settlement.
      // A slow commit cannot invalidate that decision. Recheck access before saving.
      if ("error" in result || !measured || !(gpt ? stillAuthorized() : current())) throw refuse();
      const notice = !answer.trim()
        ? "No answer text was returned. Usage was measured."
        : limited
          ? "Output limit reached."
          : plan.shortened
            ? "Only recent exchanges fit the prompt budget."
            : undefined;
      chat.save(id, answer, limited || !answer.trim() ? "partial" : "completed", limited, notice);
    } catch {
      if (task && !measured && billing.requests.stop(task)) billing.requests.retireUnsent(provider, model.tariff, task);
      const cancelled = control.signal.aborted && control.signal.reason !== "meter";
      // Guard cleanup also calls meter.cancel after an unrelated failure.
      // Report the observed stage, never attribute the cause to that cleanup.
      const failure = checking
        ? "Could not verify OpenAI model access" + http + ". Check the key, project and connection. "
        : gpt
          ? (signal.reason === "inactive"
              ? "GPT stream inactive for 30 seconds"
              : signal.reason === "total"
                ? "GPT reached the 115-second time limit"
                : draft
                  ? "Reply received, verification failed"
                  : "GPT request failed") +
            " (" +
            stage +
            http +
            "). "
          : "Turn failed. ";
      chat.save(
        id,
        draft,
        cancelled ? "cancelled" : "failed",
        false,
        (cancelled ? "Cancelled. " : failure) +
          (measured ? "Usage measured." : costs.view().reservedCents ? "Usage uncertain. Budget remains on hold." : "Nothing sent."),
      );
    } finally {
      release?.();
      deadline?.close();
      active = undefined;
      draft = "";
      revision = randomUUID();
      if (!closed && !gpt) await costs.poll();
    }
  }
  let pending: { nonce: string; input: PreviewCommand; binding: string; expires: number } | undefined;
  function prepare(input: PreviewCommand) {
    if (!gpt || !authorized() || active || !input || input.revision !== revision || !["prompt", "continue"].includes(input.action)) throw refuse();
    const state = view();
    const prompt = input.action === "prompt" ? input.text : continuation;
    if (state.blocked || !validPrompt(prompt) || /(?:sk-|xai-|AIza)[a-zA-Z0-9_-]{12,}/.test(prompt) || (input.action === "continue" && !state.canContinue))
      throw refuse();
    const model = selectedModel(provider, state.model);
    const plan = quote(model, state.turns, prompt, allowance());
    if (!plan) throw refuse();
    const nonce = randomUUID();
    pending = { input: { ...input }, nonce, binding: JSON.stringify([state.id, state.model, plan, state.budgetCents]), expires: Date.now() + 120000 };
    const approval: GPTApproval = {
      nonce,
      model: model.id,
      prompt,
      history: (plan.messages.length - 1) / 2,
      max: plan.max,
      reservedCents: state.taskCents,
      ceiling: plan.ceiling,
      stopCents: state.stopCents,
      project: gpt.project,
    };
    return approval;
  }
  function confirm(nonce: string) {
    const saved = pending;
    pending = undefined;
    if (!gpt || !saved || nonce !== saved.nonce || Date.now() >= saved.expires) throw refuse();
    apply(saved.input, saved.binding);
  }
  function apply(input: PreviewCommand, binding?: string) {
    if (!authorized() || !input || input.revision !== revision || Array.isArray(input)) throw refuse();
    const exact = (...fields: string[]) => {
      if (Object.keys(input).length !== fields.length + 2 || !["revision", "action", ...fields].every((k) => Object.hasOwn(input, k))) throw refuse();
    };
    if (active && input.action !== "pause" && input.action !== "cancel") throw refuse();
    switch (input.action) {
      case "prompt":
      case "continue": {
        exact(...(input.action === "prompt" ? ["text"] : []));
        const state = view();
        const prompt = input.action === "prompt" ? input.text : continuation;
        if (state.blocked || !validPrompt(prompt) || /(?:sk-|xai-|AIza)[a-zA-Z0-9_-]{12,}/.test(prompt) || (input.action === "continue" && !state.canContinue))
          throw refuse();
        const model = selectedModel(provider, state.model);
        const plan = quote(model, state.turns, prompt, allowance());
        if (!plan || (gpt && binding !== JSON.stringify([state.id, state.model, plan, state.budgetCents]))) throw refuse();
        const id = chat.start(prompt);
        active = new AbortController();
        running = run(id, state.id, prompt, model, plan, active);
        break;
      }
      case "new":
        exact("model");
        chat.create(selectedModel(provider, input.model).id);
        break;
      case "select":
        exact("id");
        if (typeof input.id !== "string") throw refuse();
        chat.select(input.id);
        break;
      case "pause":
        exact();
        active?.abort();
        spending(true);
        break;
      case "resume": {
        exact();
        const money = budget();
        if (!money.ownerPaused || money.discrepancy || money.exhausted || money.reservedCents) throw refuse();
        spending(false);
        break;
      }
      case "cancel":
        exact();
        if (!active || active.signal.aborted) throw refuse();
        active.abort();
        break;
      default:
        throw refuse();
    }
    revision = randomUUID();
  }
  return {
    view,
    change(input: PreviewCommand) {
      pending = undefined;
      apply(input);
    },
    prepare,
    confirm,
    dismiss() {
      pending = undefined;
    },
    poll: costs.poll,
    idle: () => running,
    async close() {
      closed = true;
      active?.abort();
      await running;
      costs.close();
      store.close();
    },
  };
}
