// A local demo of the Team page's parts from the two rounds of Team autonomy, for a visual review before a merge.
//
//   node experiments/team-page/demo.mjs [--port 4410] [--gallery <folder>] [--web <dist>]
//   node experiments/team-page/demo.mjs --gallery <folder> --write      writes <folder>/index.html and ends
//
// It serves one hub page on 127.0.0.1 (never on the engine's own port) and, for each scene of the hub, a private
// engine on synthetic data (test/team-page-world.ts, as capture.mjs opens them): an in-memory ledger, a temporary
// folder, made-up sessions and test homes. No agent runs, nothing is sent, nothing is spent, and the owner's data
// folder, ledger and clients' homes are never read. The page is the build in --web (default dist/web: run
// `npm run build:web` first).
//
// A scene's page is opened through a port of this demo that stands between the browser and the scene's engine. It
// adds the desktop app's credential for that engine to every request, as the rooms' hidden window does (room.cjs), so
// the page is the desktop app's: what only the app may write (a policy, an authority) can be written. "As a browser
// page" opens the same engine through a pairing link instead, where the engine refuses those writes. A step button of
// the hub makes something happen in the scene's engine (capture.mjs's own steps), and "Start over" ends that engine
// and begins the scene again on a new one.
//
// --gallery names a folder with gallery.json and pictures/ (the rooms' screenshots): the hub then shows them under
// each decision. --write writes the hub as a plain file there, which opens without this server (its scenes say how
// to start it). Stop the demo with Ctrl+C: every engine stops and the temporary folder is removed.
import { createReadStream, existsSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { hubPage, readGallery } from "./demo-hub.mjs";
import { demoSections, NOT_SHOWN } from "./demo-scenes.mjs";

const { values: args } = parseArgs({
  options: {
    port: { type: "string", default: "4410" },
    gallery: { type: "string" },
    web: { type: "string", default: "dist/web" },
    write: { type: "boolean", default: false },
  },
});
const PORT = Number(args.port);
/** The port the engine an owner runs answers on (src/main.ts): never this demo's. */
const ENGINE_PORT = 4321;
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535 || PORT === ENGINE_PORT) throw Error(`--port is a port from 1024 to 65535, and never ${ENGINE_PORT}.`);
const galleryDir = args.gallery ? resolve(args.gallery) : null;
const root = resolve(import.meta.dirname, "../..");
const gallery = readGallery(galleryDir);

if (args.write) {
  if (!galleryDir) throw Error("--write needs --gallery <folder>.");
  writeFileSync(join(galleryDir, "index.html"), hubPage({ sections: demoSections(null), gallery, root, live: null, port: PORT, notShown: NOT_SHOWN }));
  console.log(`Wrote ${join(galleryDir, "index.html")}`);
  process.exit(0);
}
if (!existsSync(join(resolve(args.web), "index.html"))) throw Error(`The page isn't built in ${resolve(args.web)}. Run npm run build:web first.`);

// capture.mjs reads its own arguments and, told that it is loaded for the demo, opens no window and takes no picture.
process.env.TEAM_PAGE_DEMO = "1";
process.argv.splice(2, process.argv.length, "--web", args.web);
// Each scene's engine listens for the process's end. Ten of them at once is this demo's ordinary state, not a leak.
process.setMaxListeners(64);
const { demo: parts } = await import("./capture.mjs");

const sections = demoSections(parts);
const scenes = new Map(sections.flatMap((section) => section.scenes ?? []).map((scene) => [scene.id, scene]));
const cases = new Map(sections.flatMap((section) => section.cases ?? []).map((one) => [one.id, one]));

// ---- one thing at a time: the steps act on one engine, chosen before each ----
let chain = Promise.resolve();
const serial = (run) => {
  const next = chain.then(run, run);
  chain = next.catch(() => {});
  return next;
};

/** What runs of a scene: its engine, what its steps keep, which steps were made, and the ports its page is opened through. */
const running = new Map();
const of = (id) => {
  if (!running.has(id)) running.set(id, { live: null, state: null, done: [], log: [], proxies: {}, began: 0 });
  return running.get(id);
};

/** The scene's engine is there: begun now where it wasn't. Inside `serial`. */
async function begun(scene) {
  const r = of(scene.id);
  if (r.live) return r;
  const opened = await parts.openWorld({ web: "this" });
  const world = parts.world();
  r.live = { world, origin: opened.origin, bearer: opened.bearer, port: Number(new URL(opened.origin).port) };
  r.done = [];
  r.log = [];
  r.away = new Set();
  r.state = (await scene.begin(r)) ?? {};
  r.began = Date.now();
  world.changed();
  return r;
}

/** The scene's engine stops. Its ports stay, for the engine that follows. Inside `serial`. */
async function ended(scene) {
  const r = of(scene.id);
  if (!r.live) return;
  const { world } = r.live;
  r.live = null;
  r.state = null;
  parts.forget(world);
  await world.stop();
}

/**
 * A session that says nothing for a few minutes is taken to be closed (src/queries.ts, RECENT_MS), and a demo is left
 * open for longer than that. Each minute every session of every scene is heard of again, apart from the ones a step
 * closed.
 */
setInterval(
  () =>
    void serial(() => {
      for (const r of running.values()) {
        if (!r.live) continue;
        for (const p of r.state?.players ?? ["lead", "auth", "mobile", "docs"]) if (!r.away.has(p)) r.live.world.db.prepare("UPDATE sessions SET updated_at = ? WHERE key = ?").run(Date.now(), r.live.world.keyOf(p));
      }
    }),
  60_000,
).unref();

// ---- the port a scene's page is opened through ----
const plain = (res, status, text) => {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
};
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/** The page that sets what the Team page keeps in this port's own storage (the theme, the place it opens on), and goes there. */
function launcher(res, r, url) {
  const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
  const pair = /^[0-9a-f]{32}$/.test(url.searchParams.get("pair") ?? "") ? url.searchParams.get("pair") : "";
  const world = r.live?.world;
  const room = world && {
    project: world.project,
    side: true,
    sideWidth: 400,
    places: { [world.project]: { stream: r.state?.place ?? null, session: null, seen: 0 } },
  };
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><meta charset="utf-8"><title>Opening the scene</title><script>
try {
  localStorage.setItem("theme", ${JSON.stringify(theme)});
  ${room ? `localStorage.setItem("agent-connector.team-room", ${JSON.stringify(JSON.stringify(room))});` : ""}
} catch {}
location.replace("/?view=team${pair ? `#pair=${pair}` : ""}");
</script>`);
}

function proxy(scene, as) {
  const r = of(scene.id);
  const server = createServer((req, res) => {
    const own = `127.0.0.1:${server.address().port}`;
    if (req.headers.host !== own) return plain(res, 403, "unknown host");
    const url = new URL(req.url ?? "/", `http://${own}`);
    if (url.pathname === "/__demo/open") return launcher(res, r, url);
    const target = r.live;
    if (!target) return plain(res, 503, "This scene is starting over. Open it again from the demo's hub.");
    // Only this port's own page speaks through it: the credential it adds is never lent to another site's request.
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return plain(res, 403, "cross-site request");
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers.origin !== `http://${own}`) return plain(res, 403, "a change must come from the scene's own page");
    const headers = { ...req.headers, host: `127.0.0.1:${target.port}` };
    if (headers.origin) headers.origin = target.origin;
    if (headers.referer) headers.referer = headers.referer.replace(`http://${own}`, target.origin);
    if (as === "app") headers.authorization = `Bearer ${target.bearer}`;
    const out = request({ host: "127.0.0.1", port: target.port, method: req.method, path: req.url, headers }, (back) => {
      res.writeHead(back.statusCode ?? 502, back.headers);
      back.pipe(res);
    });
    out.on("error", () => (res.headersSent ? res.destroy() : plain(res, 502, "The scene's engine didn't answer. Open the scene again from the demo's hub.")));
    res.on("close", () => out.destroy());
    req.pipe(out);
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

/** The address a scene's page is opened at, as the desktop app or as a browser page. Inside `serial`. */
async function address(scene, as, theme) {
  const r = await begun(scene);
  r.proxies[as] ??= await proxy(scene, as);
  const at = `http://127.0.0.1:${r.proxies[as].address().port}/__demo/open?theme=${theme}`;
  if (as === "app") return at;
  // A browser page signs in with a pairing code, which only the app's credential can ask for, and which is used once.
  const paired = await fetch(`${r.live.origin}/api/v1/workbench/pair-codes`, { method: "POST", headers: { authorization: `Bearer ${r.live.bearer}`, origin: r.live.origin } });
  if (!paired.ok) throw Error("The scene's engine gave no pairing code.");
  return `${at}&pair=${(await paired.json()).code}`;
}

/** What the hub shows of a scene as it stands. */
const shown = (scene) => {
  const r = of(scene.id);
  return { id: scene.id, open: Boolean(r.live), done: r.done, log: r.log, can: (scene.steps ?? []).filter((step) => possible(step, r)).map((step) => step.id) };
};
const possible = (step, r) => (!step.after || r.done.includes(step.after)) && (!step.once || !r.done.includes(step.id)) && (!step.until || !r.done.includes(step.until));

/** What a step answered, as the hub's log keeps it: the sentence, and the engine's own answer as text. */
const said = (label, result) => ({
  at: Date.now(),
  label,
  says: result?.says ?? "",
  answer: result?.answer === undefined ? "" : JSON.stringify(result.answer, null, 2),
  ...(result?.tool && { tool: result.tool }),
  ...(result?.look && { look: result.look }),
});

async function step(scene, id) {
  const one = (scene.steps ?? []).find((s) => s.id === id);
  if (!one) throw Error("no such step");
  const r = await begun(scene);
  if (!possible(one, r)) throw Error("That step doesn't follow from where the scene stands. Start over, or take the step before it first.");
  parts.use(r.live.world);
  let result;
  try {
    result = await one.run(r.state, r);
  } catch (error) {
    // A refusal of the engine's stops a script. Here it is an answer like any other, in the engine's own words.
    const text = String(error?.message ?? error);
    const at = text.indexOf("{");
    let answer = text;
    try {
      if (at >= 0) answer = JSON.parse(text.slice(at));
    } catch {}
    const why = typeof answer === "object" && answer ? [answer.code && `(${answer.code})`, answer.refused ?? answer.error].filter(Boolean).join(" ") : "";
    result = { says: why ? `The engine refused it ${why}` : "The engine refused it.", answer };
  }
  r.live.world.changed();
  if (!r.done.includes(id)) r.done.push(id);
  r.log.push(said(one.label, result));
  if (r.log.length > 30) r.log.shift();
}

// ---- the hub ----
const TYPES = { ".png": "image/png", ".html": "text/html; charset=utf-8", ".json": "application/json; charset=utf-8" };
const hub = createServer(async (req, res) => {
  const own = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
  if (!own.includes(req.headers.host ?? "")) return plain(res, 403, "unknown host");
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const path = url.pathname;
  try {
    if (req.method === "GET" && path === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(hubPage({ sections, gallery: readGallery(galleryDir), root, live: { origin: `http://${req.headers.host}` }, port: PORT, notShown: NOT_SHOWN }));
    }
    if (req.method === "GET" && path === "/state") return json(res, 200, { scenes: [...scenes.values()].map(shown) });
    if (req.method === "GET" && path.startsWith("/pictures/") && galleryDir) {
      const file = resolve(galleryDir, decodeURIComponent(path.slice(1)));
      if (!file.startsWith(join(galleryDir, "pictures") + sep) || !file.endsWith(".png") || !existsSync(file) || !statSync(file).isFile()) return plain(res, 404, "not found");
      res.writeHead(200, { "content-type": TYPES[".png"], "cache-control": "max-age=60" });
      return createReadStream(file).pipe(res);
    }
    // The hub's own "Stop the demo": for whoever started it without a terminal to press Ctrl+C in.
    if (req.method === "POST" && path === "/stop" && own.map((host) => `http://${host}`).includes(req.headers.origin ?? "")) {
      json(res, 200, { ok: true });
      return void setTimeout(stop, 50);
    }
    const [, kind, id, action, more] = path.split("/");
    if (kind === "scene" && scenes.has(id)) {
      const scene = scenes.get(id);
      if (req.method === "GET" && action === "open") {
        const as = url.searchParams.get("as") === "browser" ? "browser" : "app";
        const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
        const to = await serial(() => address(scene, as, theme));
        res.writeHead(302, { location: to, "cache-control": "no-store" });
        return res.end();
      }
      // A change comes from the hub's own page, never from another site's.
      if (req.method !== "POST" || !own.map((host) => `http://${host}`).includes(req.headers.origin ?? "")) return plain(res, 403, "a step is taken from the hub's own page");
      if (action === "step") {
        await serial(() => step(scene, more));
        return json(res, 200, shown(scene));
      }
      if (action === "reset") {
        await serial(async () => {
          await ended(scene);
          await begun(scene);
        });
        return json(res, 200, shown(scene));
      }
    }
    if (kind === "case" && cases.has(id) && req.method === "POST") {
      if (!own.map((host) => `http://${host}`).includes(req.headers.origin ?? "")) return plain(res, 403, "a case is run from the hub's own page");
      return json(res, 200, { text: await cases.get(id).run() });
    }
    return plain(res, 404, "not found");
  } catch (error) {
    return json(res, 500, { error: String(error?.message ?? error) });
  }
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  hub.close();
  hub.closeAllConnections?.();
  for (const r of running.values())
    for (const server of Object.values(r.proxies)) {
      server.close();
      server.closeAllConnections?.();
    }
  await serial(() => parts.stop());
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

hub.on("error", (error) => {
  console.error(error.code === "EADDRINUSE" ? `Port ${PORT} is taken. Start the demo with --port <another>.` : String(error));
  void stop();
});
hub.listen(PORT, "127.0.0.1", () => {
  console.log(`Team autonomy demo: http://127.0.0.1:${PORT}/`);
  console.log("Everything is synthetic. Stop it with Ctrl+C.");
});
