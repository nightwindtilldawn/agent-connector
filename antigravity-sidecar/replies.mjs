import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const [dir, languageServer] = process.argv.slice(2);
const workerId = randomUUID();
const validId = (id) => /^[\w-]{1,128}$/.test(id);
function folders(path) {
  try {
    return readdirSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}
// Windows refuses to replace a file while another process has it open (Agent Connector reading this prompt):
// EPERM, EACCES or EBUSY for a moment. Try again briefly rather than fail the delivery loop.
const pause = new Int32Array(new SharedArrayBuffer(4));
function publish(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(temp, path);
      return;
    } catch (error) {
      if (attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(error?.code)) throw error;
      Atomics.wait(pause, 0, 0, 25); // up to about half a second in all
    }
  }
}

// This standalone file is copied into Desktop. Keep the startup selections
// fixed and stop dispatch on replacement. This is not publisher verification.
function stamp(path) {
  try {
    if (!path || !isAbsolute(path) || (process.platform === "win32" && !/^[a-z]:\\/i.test(path)) || realpathSync.native(path) !== path) return;
    const file = statSync(path, { bigint: true });
    if (file.isFile() && file.ino) return [file.dev, file.ino, file.birthtimeNs, file.mtimeNs, file.size].join("/");
  } catch {} // quota reporting may continue without a dispatch path
}
const helper = fileURLToPath(import.meta.url);
const workerStamp = stamp(helper);
const serverStamp = stamp(languageServer);
function pinned() {
  return workerStamp && serverStamp && stamp(helper) === workerStamp && stamp(languageServer) === serverStamp;
}

// Stdout is not a stable vendor contract. Never persist arbitrary command
// output, diagnostic text or credentials. An ID-shaped value is just a
// candidate for the engine's independent transcript check.
function candidate(output) {
  const text = output.trim();
  if (!text) return { shape: "empty" };
  // Accept only a single scalar. A JSON parser alone would silently
  // collapse duplicate keys and turn ambiguous output into a candidate.
  const field = /^\{\s*"(id|messageId)"\s*:\s*"([\da-f-]+)"\s*\}$/i.exec(text);
  const quoted = /^"([\da-f-]+)"$/i.exec(text);
  const message = field?.[2] ?? quoted?.[1] ?? text;
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(message)) return { shape: "unrecognized" };
  return { shape: field?.[1] ?? (quoted ? "string" : "text"), message };
}

async function send(session, text) {
  if (!pinned()) throw Error("Desktop helper or server unavailable.");
  const { stdout } = await run(languageServer, ["agentapi", "send-message", session, text], {
    windowsHide: true, timeout: 15_000, maxBuffer: 16_384,
  });
  if (!pinned()) throw Error("Desktop helper or server changed.");
  return candidate(stdout);
}

async function drain() {
  const outbox = join(dir, "prompts");
  for (const session of folders(outbox).filter(validId)) {
    for (const name of folders(join(outbox, session))) {
      if (!name.endsWith(".json") || !validId(name.slice(0, -5))) continue;
      const path = join(outbox, session, name);
      let prompt;
      try {
        prompt = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        continue; // request still being written or cleaned up
      }
      if (prompt?.id !== name.slice(0, -5) || prompt.startedAt || prompt.refused || prompt.submittedAt !== undefined) continue;
      const { id, expiresAt } = prompt;
      if (prompt.takenAt) {
        publish(path, { id, refused: "Delivery couldn't be confirmed. Check Antigravity before sending again." });
        continue;
      }
      // A probe has no ordinary text field. Old copies cannot execute it.
      // A new process must never pick up the previous worker's attempt.
      const probe = prompt.probe !== undefined;
      if (probe && (prompt.probe !== true || prompt.workerId !== workerId || prompt.session !== session || prompt.text !== undefined)) {
        publish(path, { id, refused: "Desktop probe binding changed." });
        continue;
      }
      const text = probe ? "Reply with exactly AC_DESKTOP_OK_01. Do not use tools or change files." : prompt.text;
      if (typeof text !== "string" || !Number.isFinite(expiresAt)) continue;
      if (expiresAt <= Date.now()) {
        publish(path, { id, refused: "This reply expired before Antigravity could pick it up." });
        continue;
      }
      // Record the attempt before dispatch. A restarted worker must not resend it.
      const takenAt = Date.now();
      publish(path, { id, takenAt, expiresAt });
      try {
        const result = await send(session, text);
        const submittedAt = Date.now();
        if (!result.message) {
          publish(path, { id, session, prompt: id, takenAt, submittedAt, expiresAt, shape: result.shape, refused: "Delivery unconfirmed. Check the Antigravity conversation before sending again." });
          continue;
        }
        publish(path, { id, takenAt, submittedAt, expiresAt, session, prompt: id, ...result, finished: false });
      } catch {
        publish(path, { id, session, prompt: id, takenAt, submittedAt: Date.now(), expiresAt, shape: "error", refused: "Antigravity couldn't confirm delivery. Check the conversation before sending again." });
      }
    }
  }
}

// ---- Plan usage ----
// Antigravity hands each sidecar its language server's address and a token to
// call it (ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN). Once a minute, ask
// it the read-only question its own app asks for your plan usage, and keep only
// the numbers: each limit's name, window, share remaining and reset time, and
// the plan's name. The token is never written; nothing that changes your quota
// is called. Agent Connector reads quota.json (src/agents/antigravity-quota.ts).
const QUOTA_EVERY_MS = 60_000;
const PLAN_EVERY_MS = 10 * 60_000;

/** One Connect-protocol JSON call to the local language server (plain HTTP on the loopback, as Antigravity serves it). */
async function callServer(method, body) {
  const address = process.env.ANTIGRAVITY_LS_ADDRESS;
  const url = new URL(`/exa.language_server_pb.LanguageServerService/${method}`, /^https?:\/\//.test(address) ? address : `http://${address}`);
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost" && url.hostname !== "[::1]") throw new Error("not a local address");
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-codeium-csrf-token": process.env.ANTIGRAVITY_CSRF_TOKEN ?? "" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const str = (v, max = 200) => (typeof v === "string" ? v.slice(0, max) : null);

/** The quota summary, reduced to named fields. */
function quotaOf(summary) {
  const groups = Array.isArray(summary?.response?.groups) ? summary.response.groups : [];
  return groups.map((g) => ({
    name: str(g.displayName),
    buckets: (Array.isArray(g.buckets) ? g.buckets : []).map((b) => ({
      id: str(b.bucketId),
      name: str(b.displayName),
      window: str(b.window, 40),
      remainingFraction: typeof b.remainingFraction === "number" && Number.isFinite(b.remainingFraction) ? b.remainingFraction : null,
      resetTime: str(b.resetTime, 40),
    })),
  }));
}

let plan = null;
let planAt = 0;
let last = null; // the last good reading, kept when one read fails
async function readQuota() {
  try {
    if (Date.now() - planAt > PLAN_EVERY_MS) {
      try {
        plan = str((await callServer("GetUserStatus", {}))?.userStatus?.planStatus?.planInfo?.planName, 60);
      } catch {} // the plan's name is a nicety: the limits come without it
      planAt = Date.now();
    }
    const groups = quotaOf(await callServer("RetrieveUserQuotaSummary", {}));
    last = { at: Date.now(), plan, groups };
    publish(join(dir, "quota.json"), last);
  } catch (error) {
    publish(join(dir, "quota.json"), { ...last, error: String(error?.message ?? error).slice(0, 200), errorAt: Date.now() });
  }
}

if (!dir || !process.env.ANTIGRAVITY_LS_ADDRESS) process.exit(1);
mkdirSync(dir, { recursive: true });
const checkIn = () => publish(join(dir, "sidecar.json"), {
  at: Date.now(), ...(pinned() && { helper, server: languageServer, promptReceipts: true, workerId }),
});
checkIn();
setInterval(checkIn, 2_000);
readQuota();
setInterval(readQuota, QUOTA_EVERY_MS);
for (;;) {
  await drain();
  await setTimeout(500);
}
