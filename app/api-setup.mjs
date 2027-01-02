import { BrowserWindow, session, dialog } from "electron";
import { gptCommand } from "./openai-approval.mjs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";

// The ordinary workbench may read numeric spend and setup status. No keys or account identifiers
// passes through its renderer, browser APIs, engine, request logs or history.
const providers = new Set(["claude-agent", "openai-api", "deepseek-api", "xai-api", "gemini-api"]);
// Keys that only read usage (src/api-routes/usage-key.ts). They have no budget, chat or preview.
const usageSources = new Set(["cursor-cloud"]);
const origin = "https://api-setup.invalid";
const page = origin + "/api-setup.html";
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
function command(node, root, provider, input) {
  const usage = usageSources.has(provider);
  return new Promise((resolve) => {
    const child = spawn(node, [join(import.meta.dirname, "api-setup-worker.mjs"), ...(usage ? ["usage-key"] : []), provider], {
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: {
        SystemRoot: process.env.SystemRoot,
        [usage ? "AGENT_CONNECTOR_DATA" : "LOCALAPPDATA"]: root,
        PATH: join(process.env.SystemRoot, "System32"),
      },
      timeout: 30000,
    });
    let result = null;
    child.on("error", () => resolve(null));
    child.once("message", (value) => {
      result = value;
    });
    child.once("exit", (code) => resolve(code === 0 ? result : null));
    child.send(input, (error) => {
      if (error) resolve(null);
    });
  });
}

export const spendingSummary = (node, root) => command(node, root, "summary", null);

// A new nonpersistent partition serves only built assets from disk. Even the
// top-level document uses no sockets, bearer, service worker or external URLs.
// `root` is the user's local app data, or the engine's data folder for a key that only reads usage.
export async function setupWindow({ parent, provider, node, theme, root, workspace = false, limitsOnly = false, reporting = false, check = false }) {
  const usageKey = usageSources.has(provider);
  if ((!usageKey && !providers.has(provider)) || process.platform !== "win32" || !root || !node) throw Error("Unavailable.");
  const local = session.fromPartition("api-setup-" + randomUUID(), { cache: false });
  local.setPermissionCheckHandler(() => false);
  local.setPermissionRequestHandler((_wc, _perm, answer) => answer(false));
  local.on("will-download", (event) => event.preventDefault());
  const allowed = ({ url, method }) =>
    method === "GET" &&
    (url === page || (url.startsWith(origin + "/assets/") && /^[-a-zA-Z0-9_.]+\.(css|js|svg|png|woff2)$/.test(url.slice((origin + "/assets/").length))));
  local.webRequest.onBeforeRequest((req, answer) => answer({ cancel: !allowed(req) }));
  local.protocol.handle("https", async (req) => {
    if (!allowed(req)) return new Response(null, { status: 403 });
    const path = req.url.slice(origin.length + 1);
    try {
      const data = await readFile(join(import.meta.dirname, "../dist/web", path));
      return new Response(data, {
        headers: {
          "content-type": types[extname(path)],
          "cache-control": "no-store",
          "content-security-policy":
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
  // A limits edit stays over Settings. Keep the existing private renderer and native
  // modality so the workbench never receives a credential, revision or write channel.
  const overlay = (limitsOnly || usageKey) && parent;
  const win = new BrowserWindow({
    parent,
    modal: !!parent,
    title: usageKey
      ? "Agent Connector · Cloud usage"
      : limitsOnly
        ? "Agent Connector · Spending limits"
        : workspace
          ? "Agent Connector · API conversation"
          : "Agent Connector · API account",
    ...(overlay
      ? {
          ...parent.getContentBounds(),
          frame: false,
          transparent: true,
          backgroundColor: "#00000000",
          hasShadow: false,
          resizable: false,
          movable: false,
          skipTaskbar: true,
          minimizable: false,
          maximizable: false,
        }
      : { width: workspace ? 980 : 640, height: workspace ? 800 : 720, minWidth: 360, minHeight: 450 }),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      session: local,
      preload: join(import.meta.dirname, "api-setup-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false,
      spellcheck: false,
      offscreen: check,
      backgroundThrottling: false,
    },
  });
  const wc = win.webContents;
  win.removeMenu();
  if (overlay) {
    const align = () => {
      if (!parent.isDestroyed() && !win.isDestroyed()) win.setBounds(parent.getContentBounds());
    };
    parent.on("move", align);
    parent.on("resize", align);
    win.once("closed", () => {
      parent.off("move", align);
      parent.off("resize", align);
    });
    win.on("page-title-updated", (event) => event.preventDefault());
  }
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  for (const event of ["will-navigate", "will-redirect", "will-attach-webview"]) wc.on(event, (e) => e.preventDefault());
  const claude = provider === "claude-agent";
  let busy = false,
    paid = false,
    preview;
  const current = (event) => !wc.isDestroyed() && event.sender === wc && event.senderFrame === wc.mainFrame && wc.mainFrame.url === page;
  function stop() {
    const child = preview;
    preview = undefined;
    if (child?.connected) child.disconnect();
    paid = false;
  }
  wc.ipc.handle("provider-preview", async (event, input) => {
    if (usageKey || !current(event) || busy || (input !== null && !check && !win.isFocused())) return null;
    busy = true;
    try {
      let starting = false;
      if (!preview) {
        const supervised = claude ? input?.action === "open-claude" : input?.action === "open-gpt" && provider === "openai-api";
        if (!supervised && (claude || input?.action !== "open")) return null;
        const setup = await command(node, root, provider, null);
        if (!current(event) || !setup || setup.revision !== input.revision || setup.provider !== provider) return null;
        const { monthlyCents, taskCents, stopPercent } = setup;
        if (supervised && (!setup.saved || !taskCents || (!check && !win.isFocused()))) return null;
        if (!supervised) input = setup.sampleBudget === true ? { monthlyCents: 100, taskCents: 25, stopPercent: 99 } : { monthlyCents, taskCents, stopPercent };
        starting = true;
        paid = supervised;
        const args = paid
          ? [join(import.meta.dirname, claude ? "claude-worker.mjs" : "openai-worker.mjs"), check ? "--rehearse" : "--supervised"]
          : [join(import.meta.dirname, "api-preview-worker.mjs"), provider];
        preview = spawn(node, args, {
          windowsHide: true,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          env: {
            TEMP: process.env.TEMP,
            TMP: process.env.TMP,
            SystemRoot: process.env.SystemRoot,
            LOCALAPPDATA: root,
            PATH: join(process.env.SystemRoot, "System32"),
          },
        });
      }
      const child = preview;
      const call = (message) =>
        new Promise((resolve) => {
          const timer = setTimeout(
            () => {
              child.kill();
              fail();
            },
            claude && starting ? 60000 : 15000,
          );
          const fail = () => done(null);
          const done = (value) => {
            clearTimeout(timer);
            child.off("exit", fail).off("message", done).off("error", fail);
            resolve(current(event) && preview === child ? value : null);
          };
          if (!child.connected) return fail();
          child.once("error", fail).once("message", done).once("exit", fail);
          child.send(message, (error) => {
            if (error) fail();
          });
        });
      const value = !paid
        ? await call(input)
        : starting
          ? (await call({ op: "start", input }))?.view
          : await gptCommand(
              input,
              call,
              (opts) => (check ? Promise.resolve({ response: 1 }) : dialog.showMessageBox(win, opts)),
              () => current(event) && preview === child && (check || win.isFocused()),
              claude,
            );
      if (value?.provider !== provider || !!value.supervised !== paid || (paid && value.supervised.rehearsal !== check)) {
        if (starting) stop();
        return null;
      }
      return value;
    } catch {
      stop();
      return null;
    } finally {
      busy = false;
    }
  });
  wc.ipc.handle("provider-setup", async (event, input) => {
    const named = usageKey ? input?.source : input?.provider;
    if (!current(event) || preview || busy || (input !== null && ((!check && !win.isFocused()) || named !== provider))) return null;
    busy = true;
    try {
      const view = await command(node, root, provider, input);
      if (!current(event) || !view) return null;
      return usageKey ? { usageKey: view, theme } : { view, theme, workspace, limitsOnly, reporting };
    } catch {
      return null;
    } finally {
      busy = false;
    }
  });
  win.once("closed", () => {
    stop();
    local.protocol.unhandle("https");
  });
  try {
    await win.loadURL(page);
    if (overlay) {
      win.setBounds(parent.getContentBounds());
      wc.setZoomFactor(parent.webContents.getZoomFactor());
    }
    if (!check) win.show();
    return win;
  } catch (error) {
    win.destroy();
    throw error;
  }
}
