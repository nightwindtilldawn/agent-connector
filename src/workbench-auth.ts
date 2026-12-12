// Who may call which part of the engine's API, and how the workbench proves
// it's the workbench (docs/stage-7-design.md §7.11).
//
// Default deny: every /api/ route belongs to the workbench unless the route
// table below names another audience. Each audience has its own credential;
// none is accepted in another's place:
//   public    → nothing (which engine this is; redeeming a one-time pairing code)
//   hook      → the hook key (server.json): submitting a permission request, or asking the owner to authorize an
//               operation (docs/operation-authorization.md). Never deciding either
//   agent     → the agent key and grants (src/messaging/agent-api.ts)
//   workbench → a bearer derived from the workbench key and this engine run (pid and random instance id)
//               (the desktop app, `npm run open`), or a paired browser's
//               session cookie together with its page's bind value
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { ensureSecret, keyMatches } from "./secret-file.ts";
import { appBearer } from "../app/engine.mjs";

export type Audience = "public" | "hook" | "agent" | "workbench";

interface Route {
  method?: string;
  path: RegExp;
  audience: Exclude<Audience, "workbench">;
}

/** The routes that aren't the workbench's. Anything not here needs a workbench credential. */
export const ROUTES: readonly Route[] = [
  { method: "GET", path: /^\/api\/v1\/engine$/, audience: "public" },
  { method: "POST", path: /^\/api\/v1\/workbench\/pair$/, audience: "public" },
  { method: "POST", path: /^\/api\/hook\/[\w-]+\/permission$/, audience: "hook" },
  { method: "POST", path: /^\/api\/v1\/operations\/requests(\/[0-9a-f-]{36}\/(view|step|end))?$/, audience: "hook" },
  { path: /^\/api\/v1\/agent\//, audience: "agent" },
];

export function audienceOf(method: string, path: string): Audience {
  for (const route of ROUTES) if ((!route.method || route.method === method) && route.path.test(path)) return route.audience;
  return "workbench";
}

export const WORKBENCH_KEY_FILE = "workbench-key";
export const workbenchKeyPath = (dataDir: string) => join(dataDir, WORKBENCH_KEY_FILE);
/** The workbench key, created when there's none yet. Never served, never in server.json. */
export const ensureWorkbenchKey = (dataDir: string) => ensureSecret(workbenchKeyPath(dataDir));

const DAY = 24 * 60 * 60 * 1000;
export const SESSION_MS = 30 * DAY;
const RENEW_AFTER_MS = DAY;
export const PAIR_CODE_MS = 2 * 60 * 1000;
const MAX_PAIR_CODES = 20;

export type WorkbenchCheck = { ok: true; via: "app" | "session"; renew?: string } | { ok: false; status: 401 | 403; error: string };

export interface WorkbenchAuthOptions {
  key: string;
  port: number;
  /** The engine's process id (default: this process) and this run's random instance id: the app's bearer is derived from both. */
  pid?: number;
  instance: string;
  now?: () => number;
  dataDir?: string;
}

/** What a browser page keeps in its own (port-scoped) storage and sends with each request: 32 random bytes, hex. */
export const BIND = /^[0-9a-f]{64}$/;
const bindHash = (bind: string) => createHash("sha256").update(bind).digest("hex").slice(0, 32);

export class WorkbenchAuth {
  readonly cookieName: string;
  private readonly bearer: string;
  private readonly secret: Buffer;
  private epoch = "";
  private readonly epochFile?: string;
  private readonly origins: Set<string>;
  private readonly now: () => number;
  private readonly codes = new Map<string, number>(); // code → expiry

  constructor({ key, port, pid = process.pid, instance, dataDir, now = Date.now }: WorkbenchAuthOptions) {
    // The app and `npm run open` present a bearer derived from the key and this run, never the key itself: one sent
    // to whatever holds the port after this engine is gone is worthless to it, and to any later run, even one that
    // Windows gives the same pid (the instance id is random per run).
    if (!/^[0-9a-f]{32}$/.test(instance)) throw new Error("WorkbenchAuth needs this run's instance id");
    this.bearer = appBearer(key, { pid, instance });
    // Sessions are signed with a secret derived from the key: a new key ends every session.
    this.secret = createHmac("sha256", key).update("agent-connector/workbench-session/2").digest();
    this.origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
    this.cookieName = `ac_workbench_${port}`;
    this.now = now;
    if (dataDir) {
      this.epochFile = join(dataDir, "browser-session-generation");
      try {
        this.epoch = readFileSync(this.epochFile, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  signOutBrowsers() {
    const next = randomBytes(32).toString("hex");
    if (this.epochFile) {
      const temp = this.epochFile + ".tmp";
      writeFileSync(temp, next, { mode: 0o600 });
      renameSync(temp, this.epochFile);
    }
    this.epoch = next;
    this.codes.clear();
  }

  /** Whether `origin` is this engine's own page. */
  ownOrigin(origin: string | undefined): boolean {
    return typeof origin === "string" && this.origins.has(origin);
  }

  /**
   * Checks a workbench request: the app's bearer, or a session cookie together with the page's bind value
   * (`x-workbench-bind`, or `bind` for the event stream, which can't send headers). A cookie goes to every
   * server on 127.0.0.1 whatever its port; the bind value lives in the page's own storage, which is per port,
   * so a cookie alone is worth nothing.
   */
  check(req: IncomingMessage, streamBind?: string | null): WorkbenchCheck {
    const auth = req.headers.authorization;
    if (auth !== undefined) {
      const bearer = /^Bearer (\S+)$/.exec(auth)?.[1];
      return keyMatches(bearer, this.bearer) ? { ok: true, via: "app" } : { ok: false, status: 401, error: "wrong workbench credential" };
    }
    const value = cookieOf(req.headers.cookie, this.cookieName);
    const header = req.headers["x-workbench-bind"];
    const bind = typeof header === "string" ? header : (streamBind ?? undefined);
    if (!value || !bind) return { ok: false, status: 401, error: "sign in: open the workbench from the Agent Connector app, or run npm run open" };
    const issuedAt = this.verifySession(value, bind);
    if (issuedAt === null) return { ok: false, status: 401, error: "this browser's sign-in has expired: open the workbench from the app again" };
    // A session cookie is good only on requests the engine's own page made.
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return { ok: false, status: 403, error: "cross-site request" };
    const method = req.method ?? "GET";
    if (method !== "GET" && method !== "HEAD" && !this.ownOrigin(req.headers.origin as string | undefined)) {
      return { ok: false, status: 403, error: "a change must come from the workbench page" };
    }
    return { ok: true, via: "session", renew: this.now() - issuedAt > RENEW_AFTER_MS ? this.issueSession(bind) : undefined };
  }

  /** A new session value for a page holding `bind`: issuedAt.nonce.bindHash.mac. */
  issueSession(bind: string): string {
    const body = `${this.now()}.${randomBytes(16).toString("hex")}.${bindHash(bind)}`;
    return `${body}.${this.mac(body)}`;
  }

  /** The session's issue time, or null when it isn't one of ours, has expired, or belongs to another page's bind value. */
  verifySession(value: string, bind: string): number | null {
    const m = /^(\d{1,15})\.([0-9a-f]{32})\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(value);
    if (!m || !BIND.test(bind)) return null;
    const expected = Buffer.from(this.mac(`${m[1]}.${m[2]}.${m[3]}`), "hex");
    if (!timingSafeEqual(expected, Buffer.from(m[4], "hex"))) return null;
    if (!timingSafeEqual(Buffer.from(m[3]), Buffer.from(bindHash(bind)))) return null;
    const issuedAt = Number(m[1]);
    const age = this.now() - issuedAt;
    return age >= 0 && age < SESSION_MS ? issuedAt : null;
  }

  /** The Set-Cookie header for a session. */
  cookie(value: string): string {
    return `${this.cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_MS / 1000)}`;
  }

  /** A one-time code that pairs one browser; only the workbench key may ask for one. */
  issuePairCode(): { code: string; expiresAt: number } {
    this.prune();
    while (this.codes.size >= MAX_PAIR_CODES) this.codes.delete(this.codes.keys().next().value as string);
    const code = randomBytes(16).toString("hex");
    const expiresAt = this.now() + PAIR_CODE_MS;
    this.codes.set(code, expiresAt);
    return { code, expiresAt };
  }

  /** Uses up a pairing code for a page holding `bind`: a new session value, or null when the code is unknown, used or expired. */
  redeemPairCode(code: unknown, bind: unknown): string | null {
    this.prune();
    if (typeof code !== "string" || typeof bind !== "string" || !BIND.test(bind) || !this.codes.has(code)) return null;
    this.codes.delete(code);
    return this.issueSession(bind);
  }

  private prune() {
    const now = this.now();
    for (const [code, expiresAt] of this.codes) if (expiresAt <= now) this.codes.delete(code);
  }

  private mac(body: string): string {
    return createHmac("sha256", this.secret).update(this.epoch).update(body).digest("hex");
  }
}

function cookieOf(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}
