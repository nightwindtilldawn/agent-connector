// Agent Connector's plugin for DeepSeek Harness. `npm run dsh-plugin:install`
// copies this file into Agent Connector's data folder and adds one marked row
// to $DSH_HOME/cordis.patch.yml, which every Harness host reads (the Desktop
// app's included) and reloads when it changes. Taking the row out unloads it.
// Modeled on agent-hud-open's deepseek_plugin/agent-hud.mjs.
//
// It shares one folder with the engine, `config.channel`, in the same layout
// as the Claude Code plugin's (src/claude-channel.ts reads both):
// - sessions/<session>.json: every open session checks in every 5 seconds;
// - prompts/<session>/<id>.json: words the page leaves for a session, which
//   this plugin queues as the session's next message.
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
const PROMPT_POLL_MS = 1_000;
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
  const folder = (...parts) => path.join(channel, ...parts);
  const timers = new Set();
  const checkedIn = new Set();
  const queues = new Map();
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
    write(folder("sessions", `${id}.json`), { at: now(), host, client: "deepseek-harness" });
    checkedIn.add(id);
  };
  const end = (id) => {
    if (!checkedIn.delete(id)) return;
    quietly(() => write(folder("sessions", `${id}.json`), { ended: now() }));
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
    write(file, { ...prompt, takenAt });
    const became = (what) => quietly(() => write(file, { ...prompt, takenAt, ...what }));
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
          if (typeof prompt.expiresAt === "number" && prompt.expiresAt <= now()) return write(file, { ...prompt, expiredAt: now(), refused: "expired" });
          submit(agent.id, file, prompt);
        });
    }
  };

  ctx.on?.("agent/created", (event) => {
    quietly(() => {
      if (root(event?.agent)) checkIn(event.agent.id);
    });
    return undefined;
  });
  ctx.on?.("agent/disposed", (event) => {
    if (typeof event?.agent?.id === "string") end(event.agent.id);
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
      for (const id of [...checkedIn]) end(id);
    },
    /** One round of each timer, for tests. */
    tick() {
      quietly(checkIns);
      quietly(prompts);
    },
  };
}
