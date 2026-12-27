// Agent Connector's plugin for DeepSeek Harness. `npm run dsh-plugin:install`
// copies this file into Agent Connector's data folder and adds one marked row
// to $DSH_HOME/cordis.patch.yml, which every Harness host reads (the Desktop
// app's included) and reloads when it changes. Taking the row out unloads it.
// Modeled on agent-hud-open's deepseek_plugin/agent-hud.mjs.
//
// It shares one folder with the engine, `config.channel`:
// - sessions/<session>.json: every open session checks in every 5 seconds.
//   Each plugin instance lists its exact outstanding asks and recent answer receipts;
// - prompts/<session>/<id>.json: words the page leaves for a session, which
//   this plugin queues as the session's next message;
// - asks/<id>.json: an approval or a question a session waits on. The page
//   may answer it first, in asks/<id>.answer; whichever answer comes first
//   wins, and the other side's card goes away;
// - app.json: the engine writes it while it watches asks.
//
// It uses only ctx and Node's own modules. A throw that escapes a timer or a
// promise stops the whole Harness host, the Desktop app's too, so every
// callback catches its own errors and every service is looked up when used.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const name = "agent-connector";
export const inject = ["agents"];

const CHECK_IN_MS = 5_000;
const RECEIPT_MS = 30_000;
const PROMPT_POLL_MS = 1_000;
const ANSWER_POLL_MS = 250;
/** The engine writes app.json while it watches asks; older than this, it is gone. */
const APP_LIFETIME_MS = 10_000;
/** How much of a tool call's arguments an approval card carries. */
const ARGUMENTS_LIMIT = 8_000;
const NAME = /^[A-Za-z0-9_-]{1,128}$/;

export function apply(ctx, config) {
  const channel = config?.channel;
  if (typeof channel !== "string" || !path.isAbsolute(channel)) return;
  const plugin = start(ctx, channel);
  ctx.effect(() => () => plugin.stop());
}

/** Runs the plugin against `channel`; `stop` ends it. Exported for tests. */
export function start(ctx, channel, options = {}) {
  const now = options.now ?? Date.now;
  const host = options.host ?? process.pid;
  const instance = crypto.randomUUID();
  const folder = (...parts) => path.join(channel, ...parts);
  const timers = new Set();
  const checkedIn = new Set();
  const queues = new Map();
  const submitting = new Map();
  const asks = new Map();
  const received = new Map();
  const calls = new Map();
  let answerTimer = null;
  let stopped = false;

  const quietly = (work) => {
    try {
      const result = work();
      if (result && typeof result.then === "function") result.then(undefined, () => {});
    } catch {}
  };
  const every = (ms, work) => {
    const timer = setInterval(() => quietly(work), ms);
    timer.unref?.();
    timers.add(timer);
    return timer;
  };
  const service = (key) => {
    try {
      return ctx.get?.(key);
    } catch {
      return undefined;
    }
  };

  // ---- Files ----
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(value));
      fs.renameSync(temp, file);
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {}
      throw error;
    }
  };
  const read = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
  };
  const remove = (file) => {
    try {
      fs.rmSync(file, { force: true });
    } catch {}
  };

  // ---- Sessions ----
  /** A session the user talks to: a root agent, not a subagent. */
  const root = (agent) => agent && typeof agent.id === "string" && NAME.test(agent.id) && !agent.parent;
  const roots = () => {
    try {
      const list = ctx.agents?.list?.();
      return Array.isArray(list) ? list.filter(root) : [];
    } catch {
      return [];
    }
  };
  const checkIn = (id) => {
    if (stopped) return;
    // An old timer can run once more during reload. It must not reclaim the new instance's session.
    const owner = checkedIn.has(id) && read(folder("sessions", `${id}.json`))?.instance;
    if (owner && owner !== instance) return;
    const pending = [...submitting].filter(([, session]) => session === id).map(([prompt]) => prompt);
    const at = now();
    const waiting = {};
    const consumed = [];
    for (const [key, ask] of asks) if (ask.sessionId === id) waiting[key] = ask.digest;
    for (const [key, receipt] of received) {
      if (at - receipt.at > RECEIPT_MS) received.delete(key);
      else if (receipt.sessionId === id) consumed.push(key);
    }
    write(folder("sessions", `${id}.json`), { at, host, client: "deepseek-harness", pending, instance, waiting, consumed });
    checkedIn.add(id);
  };
  const current = (id) => read(folder("sessions", `${id}.json`))?.instance === instance;
  const refresh = (id) => {
    if (!stopped && checkedIn.has(id) && current(id)) checkIn(id);
  };
  const end = (id) => {
    if (!checkedIn.delete(id) || !current(id)) return;
    quietly(() => write(folder("sessions", `${id}.json`), { ended: now(), instance }));
  };
  const checkIns = () => {
    const open = new Set();
    for (const agent of roots()) {
      open.add(agent.id);
      quietly(() => checkIn(agent.id));
    }
    for (const id of [...checkedIn]) if (!open.has(id)) end(id);
  };

  // ---- Words the page leaves for a session ----
  const submit = (sessionId, file, prompt) => {
    const controller = service("sessionController");
    if (typeof controller?.prompt !== "function") return;
    const takenAt = now();
    // Claimed before it is submitted, so a reload never submits it twice.
    const receipt = { id: prompt.id, at: prompt.at, expiresAt: prompt.expiresAt, takenAt };
    write(file, receipt);
    submitting.set(prompt.id, sessionId);
    const became = (what) => quietly(() => write(file, { ...receipt, ...what }));
    const previous = queues.get(sessionId) ?? Promise.resolve();
    const next = previous
      .then(() =>
        controller.prompt(
          { requestId: String(prompt.id), sessionId, mode: "queue", content: [{ type: "text", text: prompt.text }] },
          new AbortController().signal,
        ),
      )
      .then(
        (result) => became(result?.accepted === false ? { refused: String(result?.reason ?? "refused") } : { startedAt: now() }),
        (error) => became({ refused: String(error?.message ?? error) }),
      );
    queues.set(sessionId, next);
    next.then(() => {
      submitting.delete(prompt.id);
      if (queues.get(sessionId) === next) queues.delete(sessionId);
    });
  };
  const prompts = () => {
    for (const agent of roots()) {
      const dir = folder("prompts", agent.id);
      let names;
      try {
        names = fs.readdirSync(dir).filter((entry) => entry.endsWith(".json"));
      } catch {
        continue;
      }
      const pending = [];
      for (const entry of names) {
        const file = path.join(dir, entry);
        const prompt = read(file);
        if (!prompt || typeof prompt.text !== "string" || !NAME.test(String(prompt.id))) continue;
        if (prompt.takenAt !== undefined || prompt.refused !== undefined || prompt.expiredAt !== undefined) continue;
        pending.push({ file, prompt });
      }
      pending.sort((a, b) => Number(a.prompt.at) - Number(b.prompt.at) || String(a.prompt.id).localeCompare(String(b.prompt.id)));
      for (const { file, prompt } of pending)
        quietly(() => {
          if (typeof prompt.expiresAt === "number" && prompt.expiresAt <= now()) return write(file, { id: prompt.id, at: prompt.at, expiredAt: now(), refused: "expired" });
          submit(agent.id, file, prompt);
        });
    }
  };

  // ---- Approvals and questions: the page asked alongside the Harness's own card ----
  /** The call an approval is about, so its card can show what it does. */
  const remember = (exec) => {
    const callId = exec?.callId;
    if (typeof callId !== "string" || typeof exec?.name !== "string") return;
    let text = "";
    try {
      text = JSON.stringify(exec.arguments ?? {});
    } catch {}
    calls.set(callId, { name: exec.name, arguments: text.length > ARGUMENTS_LIMIT ? text.slice(0, ARGUMENTS_LIMIT) : text });
    while (calls.size > 200) calls.delete(calls.keys().next().value);
  };
  const appWatching = () => {
    const app = read(folder("app.json"));
    return typeof app?.at === "number" && now() - app.at < APP_LIFETIME_MS;
  };
  /** The page's answer, checked against what the ask allows. */
  const answer = (ask, value) => {
    if (ask.kind === "approval") return value === "allowed-once" || value === "rejected" ? value : undefined;
    const items = value?.answers;
    if (!Array.isArray(items) || items.length !== ask.questions.length) return undefined;
    const ids = new Set(ask.questions);
    for (const item of items) {
      if (!ids.delete(item?.id)) return undefined;
      if (!Array.isArray(item.selected) || item.selected.some((s) => typeof s !== "string")) return undefined;
      if (item.custom !== undefined && typeof item.custom !== "string") return undefined;
    }
    return { answers: items.map(({ id, selected, custom }) => ({ id, selected, ...(custom === undefined ? {} : { custom }) })) };
  };
  const digest = (record) => crypto.createHash("sha256").update(JSON.stringify(record)).digest("hex");
  // The original UI may stay unresolved after a cancellation. Stop advertising the ask immediately.
  const dismiss = (id) => {
    const ask = asks.get(id);
    if (!ask) return;
    asks.delete(id);
    ask.settle(undefined);
    quietly(() => refresh(ask.sessionId));
    remove(folder("asks", `${id}.json`));
    remove(folder("asks", `${id}.answer`));
  };
  const pollAnswers = () => {
    for (const [id, ask] of asks) {
      const file = folder("asks", `${id}.answer`);
      if (!fs.existsSync(file)) continue;
      const record = read(folder("asks", `${id}.json`));
      if (!record || digest(record) !== ask.digest || !current(ask.sessionId)) continue;
      const value = answer(ask, read(file));
      if (value !== undefined) ask.settle(value);
      else remove(file);
    }
    if (asks.size === 0 && answerTimer) {
      clearInterval(answerTimer);
      timers.delete(answerTimer);
      answerTimer = null;
    }
  };
  /** Asks the page alongside the Harness's own card; the first answer wins. */
  const race = async (kind, request, next, body) => {
    const original = request?.signal;
    const sessionId = request?.agent?.id;
    if (stopped || original?.aborted || !root(request?.agent) || !NAME.test(sessionId)) return next();
    const ours = new AbortController();
    try {
      // The Harness's card listens to this signal: aborting ours takes it away when the page answers first.
      request.signal = original ? AbortSignal.any([original, ours.signal]) : ours.signal;
    } catch {}
    if (request.signal === original) return next();
    const id = crypto.randomUUID();
    const file = folder("asks", `${id}.json`);
    let settle;
    const fromPage = new Promise((resolve) => {
      settle = resolve;
    });
    const record = { id, kind, sessionId, host, at: now(), protocol: 2, instance, ...body };
    try {
      write(file, record);
    } catch {
      return next();
    }
    asks.set(id, { kind, sessionId, digest: digest(record), questions: (body.questions ?? []).map((q) => q.id), settle });
    quietly(() => refresh(sessionId));
    if (!answerTimer) answerTimer = every(ANSWER_POLL_MS, pollAnswers);
    const onAbort = () => dismiss(id);
    original?.addEventListener?.("abort", onAbort, { once: true });
    let consumed = false;
    try {
      const fromHarness = Promise.resolve().then(next);
      const first = await Promise.race([
        fromHarness.then(
          (value) => ({ value }),
          (error) => ({ error }),
        ),
        fromPage.then((value) => (value === undefined ? new Promise(() => {}) : { value, page: true })),
      ]);
      if (first.page) {
        consumed = true;
        ours.abort(new Error("Answered in Agent Connector"));
        return first.value;
      }
      if (first.error === undefined) return first.value;
      // No card in this host (a host without a window): the page still can, while the engine watches.
      const nobody = first.error?.code === "NO_PROVIDER";
      if (!nobody || original?.aborted || !appWatching()) throw first.error;
      const value = await fromPage;
      if (value === undefined) throw first.error;
      consumed = true;
      return value;
    } finally {
      original?.removeEventListener?.("abort", onAbort);
      asks.delete(id);
      // Only the winner can confirm consumption. An answer file alone says nothing about the race.
      if (consumed) received.set(id, { sessionId, at: now() });
      quietly(() => refresh(sessionId));
      remove(file);
      remove(folder("asks", `${id}.answer`));
    }
  };
  const questionBody = (request) => ({
    questions: (Array.isArray(request?.questions) ? request.questions : []).map((q) => ({
      id: String(q?.id ?? ""),
      question: String(q?.question ?? ""),
      ...(typeof q?.header === "string" ? { header: q.header } : {}),
      ...(typeof q?.detail === "string" ? { detail: q.detail } : {}),
      options: (Array.isArray(q?.options) ? q.options : []).map((o) => ({
        label: String(o?.label ?? ""),
        ...(typeof o?.description === "string" ? { description: o.description } : {}),
      })),
      multiSelect: q?.multiSelect === true,
    })),
  });
  const approvalBody = (request) => {
    const call = typeof request?.callId === "string" ? calls.get(request.callId) : undefined;
    const reason = request?.displayReason;
    return {
      toolName: String(request?.toolName ?? ""),
      ...(typeof request?.callId === "string" ? { callId: request.callId } : {}),
      ...(typeof request?.reason === "string" ? { reason: request.reason } : {}),
      ...(reason && typeof reason === "object" ? { displayReason: { en: String(reason.en ?? ""), zh: String(reason.zh ?? "") } } : {}),
      ...(call ? { arguments: call.arguments } : {}),
    };
  };

  // ---- Wiring ----
  const first = { prepend: true };
  ctx.on?.(
    "user-questions/request",
    (request, next) => {
      let body;
      try {
        body = questionBody(request);
      } catch {
        return next();
      }
      return race("question", request, next, body);
    },
    first,
  );
  ctx.on?.(
    "approval/request",
    (request, next) => {
      let body;
      try {
        body = approvalBody(request);
      } catch {
        return next();
      }
      return race("approval", request, next, body);
    },
    first,
  );
  ctx.on?.("tools/pre-execute", (exec, next) => {
    quietly(() => remember(exec));
    return next();
  });
  ctx.on?.("tools/result", (exec) => {
    if (typeof exec?.callId === "string") calls.delete(exec.callId);
  });
  ctx.on?.("agent/created", (event) => {
    quietly(() => {
      if (root(event?.agent)) checkIn(event.agent.id);
    });
    return undefined;
  });
  ctx.on?.("agent/disposed", (event) => {
    const sessionId = event?.agent?.id;
    if (typeof sessionId !== "string") return;
    for (const [id, ask] of asks) if (ask.sessionId === sessionId) dismiss(id);
    end(sessionId);
  });

  quietly(checkIns);
  every(options.checkInMs ?? CHECK_IN_MS, checkIns);
  every(options.promptPollMs ?? PROMPT_POLL_MS, prompts);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      for (const timer of timers) clearInterval(timer);
      timers.clear();
      for (const id of asks.keys()) dismiss(id);
      for (const id of [...checkedIn]) end(id);
    },
    /** One round of each timer, for tests. */
    tick() {
      if (stopped) return;
      quietly(checkIns);
      quietly(prompts);
      quietly(pollAnswers);
    },
  };
}
