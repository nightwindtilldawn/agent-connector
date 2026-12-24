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
async function probe(what: "rehearsal" | "agents" | "loads", file = ""): Promise<any> {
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
        env: { ...process.env, ...homes, TEAM_DECOY: decoy },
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

test("every file here has the homes set before it loads anything else", () => {
  const files = readdirSync(import.meta.dirname).filter((f) => f.endsWith(".ts"));
  assert.ok(files.includes("demo.ts") && files.includes("wakes.test.ts"));
  for (const file of files) {
    // What a file loads as it starts, in order: its import and export-from statements, whatever lines they are on.
    const loads = [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(/^(?:import|export)\b(?:[^;"'(]*?\bfrom)?\s*["']([^"']+)["']/gm)].map(
      (m) => m[1],
    );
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
