import type { Register } from "claude-code";

// Agent Connector's Claude Code plugin: lets the workbench send the user's
// replies into this session. It shares a folder with the Agent Connector
// engine (named in channel.json beside this plugin, written by
// `npm run plugin:install`):
//
//   sessions/<session id>.json         this session checks in every 5 s: { at, version, features }
//   prompts/<session id>/<id>.json      words the engine left for this session
//   stops/<session id>/<id>.json        a request (from the workbench's Stop button) to stop the running turn
//
// A prompt file is claimed before it is submitted, so a reload never submits
// it twice; its words are then removed from disk. It is submitted as the
// user's own message, and waits for the session to be idle.
// No Node imports: everything goes through `$`.

const POLL_MS = 1000;
const CHECK_IN_EVERY = 5; // polls
/** A stop request older than this is answered "expired": the click was meant for a turn that has likely ended. */
const STOP_LIFETIME_MS = 15_000;

interface OuterTurn {
  id: string;
  session?: string;
  startedAt?: number;
}

interface StopRequest {
  id?: unknown;
  at?: unknown;
  handledAt?: unknown;
}

/**
 * Whether to stop the running turn for this request. Only a turn that was already running when the user asked
 * is stopped: a click can never stop a newer turn.
 */
function stopRefusal(request: StopRequest, session: string, turn: OuterTurn | null, now: number): string | undefined {
  if (typeof request.at !== "number" || !Number.isSafeInteger(request.at) || request.at > now) return "invalid request time";
  if (now - request.at > STOP_LIFETIME_MS) return "expired before the session saw it";
  if (!turn) return "no turn was running";
  if (turn.session !== session || turn.startedAt === undefined) return "could not confirm the running turn";
  // A start in the same millisecond as the click could be a replacement.
  if (turn.startedAt >= request.at) return "the turn may have changed. It was left running";
}

interface Prompt {
  id?: unknown;
  text?: unknown;
  at?: unknown;
  expiresAt?: unknown;
  takenAt?: unknown;
}

export const register: Register = (on) => {
  // The outer turn running now: its id is what $.turn.abort takes. A turn that starts while one runs (a
  // subagent's) is left alone, so a stop ends the user's turn, not one step inside it.
  let turn: OuterTurn | null = null;
  on("turn.start", async ($, e, next) => {
    const id = (e as { turnId?: unknown }).turnId;
    if (!turn && typeof id === "string" && id) {
      // Reserve this identity before yielding. A concurrent completion can retire it while we read the clock.
      const outer: OuterTurn = { id };
      turn = outer;
      try {
        outer.session = await $.session.id();
        outer.startedAt = await $.clock.now();
      } catch {} // The turn still runs. Without both facts it cannot be stopped from here.
    }
    return next(e);
  });
  on("turn.complete", async (_$, e, next) => {
    const id = (e as { turnId?: unknown }).turnId;
    if (turn && (id === undefined || id === turn.id)) turn = null;
    return next(e);
  });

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
    // An unresolved submit can be a long, genuine wait for the outer turn to finish.
    const submitting = new Map<string, string>();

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
            const pending = [...submitting].filter(([, session]) => session === id).map(([prompt]) => prompt);
            await $.fs.write(`${channel}/sessions/${id}.json`, JSON.stringify({ at: now, version, protocol: 2, features: ["stop"], pending }));
          }
          // Stop requests first: a click should take effect within a second, before anything new is submitted.
          const stops = `${channel}/stops/${id}`;
          if (await $.fs.exists(stops)) {
            for (const entry of await $.fs.list(stops)) {
              if (entry.kind !== "file" || !entry.name.endsWith(".json")) continue;
              const path = `${stops}/${entry.name}`;
              const request = JSON.parse(await $.fs.read(path)) as StopRequest;
              if (request.handledAt !== undefined) continue;
              const base = { id: request.id, at: request.at, handledAt: await $.clock.now() };
              const target = turn;
              const refused = stopRefusal(request, id, target, base.handledAt);
              if (refused || !target) {
                await $.fs.write(path, JSON.stringify({ ...base, refused }));
                continue;
              }
              await $.fs.write(path, JSON.stringify(base)); // claimed: a reload in between never acts twice
              try {
                const checkedAt = await $.clock.now();
                const session = await $.session.id();
                // Compare the captured object too. A later turn could reuse the same id.
                if (session !== id || turn !== target || stopRefusal(request, id, target, checkedAt)) {
                  await $.fs.write(path, JSON.stringify({ ...base, refused: "could not confirm the same turn was still running in time" }));
                  continue;
                }
                await $.turn.abort({ turnId: target.id });
              } catch (error) {
                await $.fs.write(path, JSON.stringify({ ...base, refused: String(error) }));
                continue;
              }
              // If writing a successful result fails, leave the claim. A refusal would be misleading.
              await $.fs.write(path, JSON.stringify({ ...base, stoppedAt: await $.clock.now() }));
            }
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
            const base = { id: prompt.id, at: prompt.at, expiresAt: prompt.expiresAt };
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
            const submit = async () => {
              if (typeof prompt.id === "string") submitting.set(prompt.id, id);
              try {
                let result: unknown;
                try {
                  result = await $.prompt.submit({ text: String(prompt.text), asUser: true });
                } catch (error) {
                  return await settle({ refused: String(error) });
                }
                const dropped = (result as { drop?: unknown }).drop;
                await settle(dropped === undefined ? { startedAt: await $.clock.now() } : { refused: String(dropped) });
              } catch {
                // A lost result after submission is not a refusal.
              } finally {
                if (typeof prompt.id === "string") submitting.delete(prompt.id);
              }
            };
            void submit();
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
    if (turn?.session === e.sessionId) turn = null;
    try {
      const { channel } = JSON.parse(await $.fs.read(`${$.plugin.root}/channel.json`));
      if (typeof channel === "string" && channel) {
        await $.fs.write(`${channel}/sessions/${e.sessionId}.json`, JSON.stringify({ ended: await $.clock.now() }));
      }
    } catch {}
    return next(e);
  });
};
