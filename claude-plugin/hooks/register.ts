import type { Register } from "claude-code";

// Agent Connector's Claude Code plugin: lets the workbench send the user's
// replies into this session. It shares a folder with the Agent Connector
// engine (named in channel.json beside this plugin, written by
// `npm run plugin:install`):
//
//   sessions/<session id>.json         this session checks in every 5 s: { at, version }
//   prompts/<session id>/<id>.json      words the engine left for this session
//
// A prompt file is claimed before it is submitted, so a reload never submits
// it twice; its words are then removed from disk. It is submitted as the
// user's own message, and waits for the session to be idle.
// No Node imports: everything goes through `$`.

const POLL_MS = 1000;
const CHECK_IN_EVERY = 5; // polls

interface Prompt {
  id?: unknown;
  text?: unknown;
  at?: unknown;
  expiresAt?: unknown;
  takenAt?: unknown;
}

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    const started = await next(e);
    let channel: string;
    try {
      channel = JSON.parse(await $.fs.read(`${$.plugin.root}/channel.json`)).channel;
      if (typeof channel !== "string" || !channel) return started;
    } catch {
      return started; // not set up by Agent Connector: do nothing
    }
    const { version } = await $.session.version();
    let busy = false;
    let ticks = 0;
    let last = "";

    $.clock.every(POLL_MS, () => {
      if (busy) return;
      busy = true;
      void (async () => {
        try {
          // /clear and resume can change the session id without a new session.start.
          const id = await $.session.id();
          const now = await $.clock.now();
          if (ticks++ % CHECK_IN_EVERY === 0 || id !== last) {
            last = id;
            await $.fs.write(`${channel}/sessions/${id}.json`, JSON.stringify({ at: now, version, protocol: 1 }));
          }
          const folder = `${channel}/prompts/${id}`;
          if (!(await $.fs.exists(folder))) return;
          const entries = (await $.fs.list(folder)).filter((f) => f.kind === "file" && f.name.endsWith(".json"));
          const waiting: { path: string; prompt: Prompt }[] = [];
          for (const entry of entries) {
            const path = `${folder}/${entry.name}`;
            const prompt = JSON.parse(await $.fs.read(path)) as Prompt;
            if (typeof prompt.text === "string" && prompt.takenAt === undefined) waiting.push({ path, prompt });
          }
          waiting.sort((a, b) => Number(a.prompt.at) - Number(b.prompt.at));
          for (const { path, prompt } of waiting) {
            const base = { id: prompt.id, at: prompt.at };
            if (typeof prompt.expiresAt === "number" && prompt.expiresAt <= now) {
              await $.fs.write(path, JSON.stringify({ ...base, takenAt: now, refused: "expired" }));
              continue;
            }
            // Claim first, then submit: a reload in between never sends it twice.
            await $.fs.write(path, JSON.stringify({ ...base, takenAt: now }));
            const settle = async (what: Record<string, unknown>) => {
              try {
                await $.fs.write(path, JSON.stringify({ ...base, takenAt: now, ...what }));
              } catch {}
            };
            // Never await it here: it waits for the session to be idle, and the
            // check-ins must go on meanwhile.
            void $.prompt.submit({ text: String(prompt.text), asUser: true }).then(
              async (result) => {
                const dropped = (result as { drop?: unknown }).drop;
                await settle(dropped === undefined ? { startedAt: await $.clock.now() } : { refused: String(dropped) });
              },
              (error) => settle({ refused: String(error) }),
            );
          }
        } catch {
          // One failed pass is tried again on the next tick.
        } finally {
          busy = false;
        }
      })();
    });
    return started;
  });

  on("session.end", async ($, e, next) => {
    try {
      const { channel } = JSON.parse(await $.fs.read(`${$.plugin.root}/channel.json`));
      if (typeof channel === "string" && channel) {
        await $.fs.write(`${channel}/sessions/${e.sessionId}.json`, JSON.stringify({ ended: await $.clock.now() }));
      }
    } catch {}
    return next(e);
  });
};
