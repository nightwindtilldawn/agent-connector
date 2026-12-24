// What test/team/homes.test.ts runs in a process of its own, with every home of this computer's agents pointed at a
// decoy: it notes each path that is asked of the file system. `rehearsal` opens a rehearsal and asks what the page
// asks. `agents` has each agent the engine knows look for its sessions with nothing redirected, which shows that the
// decoys are where they look. `loads` loads one file of this folder, as Node would to run it, and says where the engine
// then takes the homes to be. It prints one line of JSON.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const decoy = process.env.TEAM_DECOY!;
let asked = new Set<string>();
const note = (path: unknown) => {
  const named = path instanceof URL ? fileURLToPath(path) : Buffer.isBuffer(path) ? path.toString() : path;
  if (typeof named === "string") asked.add(resolve(named));
};
const watched = (target: any) => {
  for (const name of Object.keys(target)) {
    const f = target[name];
    if (typeof f !== "function" || !/^[a-z]/.test(name)) continue;
    const wrap = (g: any) =>
      function (this: unknown, ...args: unknown[]) {
        note(args[0]);
        return g.apply(this, args);
      };
    target[name] = Object.assign(wrap(f), f, f.native && { native: wrap(f.native) });
  }
};
watched(fs);
watched(fs.promises);
syncBuiltinESMExports();

const inDecoy = () => [...asked].filter((p) => p === decoy || p.startsWith(decoy + sep));
const out = process.stdout.write.bind(process.stdout);
console.log = () => {};

if (process.argv[2] === "rehearsal") {
  const { Harness } = await import("./harness.ts");
  const { setUpTeam } = await import("./team.ts");
  const h = await Harness.open();
  await setUpTeam(h);
  // The server looks at the running sessions and the providers' caches every two and three seconds.
  await new Promise((r) => setTimeout(r, 3500));
  const pages: unknown[] = [];
  for (const path of ["/api/sessions", "/api/usage", "/api/quotas", "/api/hooks", "/api/projects", "/api/v1/messaging/overview"])
    pages.push((await h.workbench("GET", path)).body);
  const { config } = await import("../../src/config.ts");
  const { HOMES_ROOT } = await import("./homes.ts");
  await h.close();
  out(`${JSON.stringify({ pages: JSON.stringify(pages), asked: inDecoy(), config, root: HOMES_ROOT })}\n`);
} else if (process.argv[2] === "loads") {
  await import(`./${process.argv[3]}`);
  const { config } = await import("../../src/config.ts");
  out(`${JSON.stringify({ config, asked: inDecoy() })}\n`);
} else {
  const { TRANSCRIPT_AGENTS } = await import("../../src/agents/index.ts");
  const { claudeProcesses, openGrokSessions } = await import("../../src/live.ts");
  const { antigravityDb } = await import("../../src/agents/antigravity.ts");
  const { grokBotDir } = await import("../../src/agents/grok-bot.ts");
  const { claudeJsonPath } = await import("../../src/agents/claude-quota.ts");
  const { antigravityConfigDir } = await import("../../src/agents/native-locations.ts");
  const agents = TRANSCRIPT_AGENTS.map((agent) => {
    asked = new Set();
    agent.discover();
    return { id: agent.id, inside: inDecoy().length, outside: [...asked].filter((p) => !inDecoy().includes(p)) };
  });
  const places = [antigravityDb(), grokBotDir(), claudeJsonPath(), antigravityConfigDir()];
  out(`${JSON.stringify({ agents, places, running: [...claudeProcesses().keys(), ...openGrokSessions()] })}\n`);
}
process.exit(0);
