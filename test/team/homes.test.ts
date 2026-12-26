// A rehearsal reads nothing of the agents this computer really has (test/team/homes.ts), and hands out nothing of its
// own data folder as website files.
import "./homes.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Harness, NO_PAGE, pageBuilt, rehearse } from "./harness.ts";
import { HOMES, UNSET } from "./homes.ts";

const MARK = "decoy-0000-4000-8000-000000000001";

/** A folder with a home for each variable, each holding a session that is marked, and the process that runs the probe among them. */
async function probe(what: "rehearsal" | "agents" | "loads", file = "", given: (decoy: string) => NodeJS.ProcessEnv = () => ({})): Promise<any> {
  const decoy = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-team-decoy-")));
  try {
    const homes = Object.fromEntries(Object.entries(HOMES).map(([name, folder]) => [name, join(decoy, folder)]));
    for (const dir of Object.values(homes)) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${MARK}.json`), "{}");
    }
    const put = (file: string, value: unknown) => {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, `${JSON.stringify(value)}\n`);
    };
    // Sessions that run: the process they name is this one.
    put(join(homes.CLAUDE_CONFIG_DIR, "sessions", `${process.pid}.json`), {
      pid: process.pid,
      sessionId: `claude-${MARK}`,
      status: "busy",
      cwd: decoy,
      startedAt: Date.now(),
    });
    put(join(homes.GROK_HOME, "active_sessions.json"), [{ session_id: `grok-${MARK}`, pid: process.pid, cwd: decoy }]);
    put(join(homes.GROK_BOT_DIR, `${MARK}.json`), {});
    put(join(homes.ANTIGRAVITY_HOME, "conversation_summaries.db"), {});
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--test-name-pattern=^no test has this name$", join(import.meta.dirname, "homes-probe.ts"), what, file],
      {
        env: { ...process.env, ...homes, TEAM_DECOY: decoy, ...given(decoy) },
        timeout: 60_000,
      },
    );
    return { ...JSON.parse(stdout), decoy };
  } finally {
    rmSync(decoy, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("the decoys are where the real agents look: each finds its sessions there and nowhere else", async () => {
  const { agents, places, running, decoy } = await probe("agents");
  assert.ok(agents.length >= 4);
  for (const { id, inside, outside } of agents) {
    assert.ok(inside > 0, `${id} looks for its sessions in one of HOMES (test/team/homes.ts)`);
    assert.deepEqual(outside, [], `${id} looks outside HOMES (test/team/homes.ts)`);
  }
  for (const place of places) assert.ok(place.startsWith(decoy + sep), `${place} is in one of HOMES`);
  assert.deepEqual(running, [`claude-${MARK}`, `grok-${MARK}`]);
});

test("a rehearsal reads nothing in the homes of this computer's agents, and shows none of their sessions", async () => {
  const { pages, asked, config, root } = await probe("rehearsal");
  assert.deepEqual(asked, [], "no path in a real agent's home was asked for");
  assert.ok(pages.includes("test-steady"), "the rehearsal's own sessions are shown");
  assert.ok(!pages.includes(MARK));
  for (const [name, place] of Object.entries(config))
    if (name.endsWith("Home")) assert.ok(String(place).startsWith(root + sep), `config.${name} is in the rehearsal's own folder`);
});

/** What a file loads as it starts, in order: its import and export-from statements, whatever lines they are on. Types alone load nothing. */
function loadsOf(file: string): string[] {
  let loads = known.get(file);
  if (!loads) {
    loads = [...readFileSync(file, "utf8").matchAll(/^(?:import|export)\b(?!\s+type\b)(?:[^;"'(]*?\bfrom)?\s*["']([^"']+)["']/gm)].map((m) => m[1]);
    known.set(file, loads);
  }
  return loads;
}
const known = new Map<string, string[]>();

test("every file here has the homes set before it loads anything else", () => {
  const files = readdirSync(import.meta.dirname).filter((f) => f.endsWith(".ts"));
  assert.ok(files.includes("demo.ts") && files.includes("wakes.test.ts"));
  for (const file of files) {
    const loads = loadsOf(join(import.meta.dirname, file));
    // The homes themselves, and the probe, which first watches the file system: nothing of this repository before that.
    if (file === "homes.ts" || file === "homes-probe.ts")
      assert.deepEqual(
        loads.filter((l) => !l.startsWith("node:")),
        [],
        file,
      );
    else assert.equal(loads[0], "./homes.ts", `${file} imports ./homes.ts first`);
  }
});

const TESTS = join(import.meta.dirname, "..");
const HOMES_FILE = join(import.meta.dirname, "homes.ts");
// The other tests' own way to the same end (test/empty-homes.ts): each agent's folder is an empty one. A rehearsal has
// more pointed away, the user's own folders too, so every file in this folder still takes ./homes.ts.
const EMPTY_HOMES_FILE = join(TESTS, "empty-homes.ts");
const HOMES_FILES = [HOMES_FILE, EMPTY_HOMES_FILE];
const CONFIG_FILE = join(TESTS, "..", "src", "config.ts");
// Where the older tests' servers are started for them (serveWorkbench). It loads nothing of src until it is called, so
// the file that calls it is the one that starts a server.
const STARTER = join(TESTS, "workbench-client.ts");

// The test files that started a server before there were rehearsals, and still set no homes first. Nothing is added
// here: a new one imports the homes. One that has them set now, or starts no server any more, leaves the list.
const OLDER = [
  "approvals.test.ts",
  "engine-start-child.ts",
  "operations-http.test.ts",
  "reply.test.ts",
  "requests.test.ts",
  "workbench-auth.test.ts",
  "workstreams.test.ts",
].map((f) => join(TESTS, f));

/** Every file a file loads as it starts, itself last, in the order they are run: what a file imports runs before it does. */
function runs(file: string, seen = new Set<string>(), order: string[] = []): string[] {
  if (seen.has(file)) return order;
  seen.add(file);
  for (const load of loadsOf(file)) if (/^\..*\.tsx?$/.test(load)) runs(join(file, "..", load), seen, order);
  order.push(file);
  return order;
}

/** Whether the first thing a file loads is one of the two files that set the homes. */
function homesFirst(file: string): boolean {
  const first = loadsOf(file)[0];
  return Boolean(first?.startsWith(".")) && HOMES_FILES.includes(join(file, "..", first));
}

test("every test file that starts a server has the homes set first, and so does every file that loads one", () => {
  const files = readdirSync(TESTS, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => join(TESTS, f));
  const starts = files.filter((f) => f !== STARTER && /^(?!\s*(?:\/\/|\*)).*\b(?:startServer|serveWorkbench)\(/m.test(readFileSync(f, "utf8")));
  assert.match(readFileSync(STARTER, "utf8"), /\bstartServer\(/, "test/workbench-client.ts is where serveWorkbench starts a server");
  assert.deepEqual(
    OLDER.filter((f) => !starts.includes(f)),
    [],
    "one that starts no server any more leaves the list",
  );
  assert.deepEqual(OLDER.filter(homesFirst), [], "one that has the homes set first leaves the list");
  const held = starts.filter((f) => !OLDER.includes(f));
  assert.ok(held.length >= 10, `${held.length} files start a server`);
  for (const file of held) assert.ok(homesFirst(file), `${file} imports test/team/homes.ts or test/empty-homes.ts first`);
  // src/config.ts reads the homes once, as it is loaded. A file that loads one of those may load a part of src before it.
  const late = files.filter((file) => {
    const order = runs(file);
    const set = Math.min(...HOMES_FILES.map((f) => order.indexOf(f)).filter((at) => at >= 0));
    return order.some((f) => held.includes(f)) && order.includes(CONFIG_FILE) && order.indexOf(CONFIG_FILE) < set;
  });
  assert.deepEqual(late, [], "it loads src/config.ts before the homes are set: import test/team/homes.ts or test/empty-homes.ts first");
});

test("homes a test made itself stay as it set them, and only those in the folder it named", async () => {
  const elsewhere = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-team-elsewhere-")));
  try {
    const { config, decoy } = await probe("loads", "homes.ts", (decoy) => ({ AC_TEST_HOMES: decoy, GROK_HOME: elsewhere }));
    const { grokHome, ...homes } = Object.fromEntries(Object.entries(config as Record<string, string>).filter(([name]) => name.endsWith("Home")));
    assert.ok(grokHome.includes("ac-team-homes-"), "one outside that folder is no test's own");
    assert.ok(Object.keys(homes).length >= 3);
    for (const [name, place] of Object.entries(homes)) assert.ok(place.startsWith(decoy + sep), `config.${name} is the test's own`);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("whichever file here is run, the engine takes its homes from the rehearsal's own folder", async () => {
  // One that needs a part of src before the harness, the demo, and one that needs neither.
  for (const file of ["wakes.test.ts", "demo.ts", "restarts.test.ts"]) {
    const { config, asked, decoy } = await probe("loads", file);
    const homes = Object.entries(config as Record<string, string>).filter(([name]) => name.endsWith("Home"));
    assert.ok(homes.length >= 4);
    assert.deepEqual(
      homes.filter(([, place]) => place.startsWith(decoy) || !place.includes("ac-team-homes-")),
      [],
      file,
    );
    assert.deepEqual(asked, [], file);
  }
});

test("every variable src reads a place from is one a rehearsal sets, so a new provider's can't be forgotten", () => {
  // Not places of the user's or a provider's: Windows' own, or this app's own switches. A harness names its data folder and port.
  const KNOWN = [
    "SystemRoot",
    "WINDIR",
    "PATH",
    "AGENT_CONNECTOR_DATA",
    "AGENT_CONNECTOR_PORT",
    "AGENT_CONNECTOR_RELAY_PORT",
    "AGENT_CONNECTOR_LOG",
    "AGENT_CONNECTOR_NO_CODEX_TRUST",
  ];
  const src = join(import.meta.dirname, "..", "..", "src");
  const unknown = new Set<string>();
  for (const file of readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")))
    for (const [, dotted, quoted] of readFileSync(join(src, file), "utf8").matchAll(/process\.env(?:\.(\w+)|\[["'](\w+)["']\])/g)) {
      const name = dotted ?? quoted;
      if (!(name in HOMES) && !UNSET.includes(name) && !KNOWN.includes(name)) unknown.add(`${name} (src/${file})`);
    }
  assert.deepEqual([...unknown], [], "add it to HOMES or UNSET in test/team/homes.ts");
});

test("a rehearsal is no website: nothing in its data folder can be fetched, and without a built page --serve refuses", async () => {
  await rehearse(async (h) => {
    for (const path of ["/", "/ledger.db", "/workbench.key", "/server.json", "/data/ledger.db", "/../ledger.db", "/%2e%2e/data/ledger.db"]) {
      const res = await fetch(h.url + path);
      assert.deepEqual([res.status, (await res.text()).slice(0, 26)], [503, "The page is not built yet."], path);
    }
  });
  const empty = mkdtempSync(join(tmpdir(), "ac-team-page-"));
  try {
    assert.equal(pageBuilt(empty), false);
    await assert.rejects(Harness.open({ webDir: empty }), { message: NO_PAGE });
    assert.match(NO_PAGE, /Run npm run build:web first/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
