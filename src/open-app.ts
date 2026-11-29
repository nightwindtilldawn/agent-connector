// "Open in its app": the link that brings a session up in the agent's own
// window, as agent-hud-open's platform/src/navigation.rs builds it. Grok Bot
// opens on a bot (grokbot://app/v1/agent?id=<bot>); DeepSeek Harness switches
// to a session (dsh://open?session=<id>); the Codex app opens a thread
// (codex://threads/<id>). A link is offered only when its scheme is
// registered on this PC, and opened by Windows' own URL handler, with no
// shell between. Each entry names its app, so the page never words it itself:
// a new app is one entry here (a web address works too: Windows opens it in
// the browser).
import { spawn, spawnSync } from "node:child_process";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LINKS: Record<string, { app: string; scheme: string; build: (id: string) => string | null }> = {
  codex: {
    app: "Codex",
    scheme: "codex",
    build: (id) => (UUID.test(id) ? `codex://threads/${id}` : null),
  },
  "grok-bot": {
    app: "Grok Bot",
    scheme: "grokbot",
    build: (id) => (/^[A-Za-z0-9_-]{1,128}$/.test(id) ? `grokbot://app/v1/agent?id=${encodeURIComponent(id)}` : null),
  },
  deepseek: {
    app: "DeepSeek Harness",
    scheme: "dsh",
    build: (id) => (/^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? `dsh://open?session=${encodeURIComponent(id)}` : null),
  },
};

/** Whether a scheme has a handler, checked once a minute at most. */
const known = new Map<string, { at: number; ok: boolean }>();
export function schemeRegistered(scheme: string, now = Date.now()): boolean {
  if (process.platform !== "win32") return false;
  const seen = known.get(scheme);
  if (seen && now - seen.at < 60_000) return seen.ok;
  if (scheme === "https") return true; // the browser
  // A classic app registers an open command; a Store app (Codex) marks the
  // scheme with "URL Protocol" and its package handles it.
  const query = (...args: string[]) => spawnSync("reg", ["query", ...args], { encoding: "utf8", windowsHide: true }).status === 0;
  const ok = query(`HKCR\\${scheme}\\shell\\open\\command`) || query(`HKCR\\${scheme}`, "/v", "URL Protocol");
  known.set(scheme, { at: now, ok });
  return ok;
}

/** The link for a session, when its agent has one and it is registered. */
export function appLink(agent: string, sessionId: string): string | null {
  const link = LINKS[agent];
  if (!link || !schemeRegistered(link.scheme)) return null;
  return link.build(sessionId);
}

/** The app a session can be opened in, by name; null when it can't be. */
export const openIn = (agent: string, sessionId: string): string | null => (appLink(agent, sessionId) !== null ? LINKS[agent].app : null);

/** Opens a link with Windows' URL handler. */
export function openLink(url: string) {
  spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true }).unref();
}
