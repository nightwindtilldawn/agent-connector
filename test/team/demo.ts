// npm run team:demo [-- --waiting | --baseline] [--serve]
//
// Fills a data folder of its own with a Team rehearsal run by test agents (test/team/), so the page can be looked at
// with nothing live: no agent is started, no provider is asked anything, and nothing is sent. It never writes to
// Agent Connector's own data folder: AGENT_CONNECTOR_DATA must name another folder, and one that this command made
// or that is empty.
//
// It runs the Team rehearsal's own steps (test/team/team.ts): the owner's goal, the leader's plan, the approval, and
// whatever the engine then does by itself, and says what of the finished feature is still missing. With --waiting it
// stops where the plan waits for the owner. With --baseline it fills three dependent tasks done with Team off. With
// --serve it then keeps its engine running on AGENT_CONNECTOR_PORT, test agents included, until stopped (Ctrl+C). A
// folder it filled before is never filled again: --serve opens it as it is.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { alive, readServerFile } from "../../app/engine.mjs";
import { openBaselineSessions, runBaseline } from "./baseline.ts";
import { Harness } from "./harness.ts";
import { Nudges } from "./nudges.ts";
import { approvePlan, finish, goalToPlan, openTeamSessions, problems, setUpTeam } from "./team.ts";

const MARKER = "team-demo.json";

/** What a folder was filled with: the Team rehearsal, the same up to the plan waiting for the owner, or Team off. */
type Kind = "team" | "waiting" | "baseline";

/** Fills an empty folder and says in lines what is in it. */
async function fill(h: Harness, kind: Kind): Promise<string[]> {
  if (kind === "baseline") {
    const b = await runBaseline(h);
    return [
      `project   ${b.project}`,
      `worker    ${b.worker}`,
      `reviewer  ${b.reviewer}`,
      `tasks     ${b.done.join(", ")} done, with Team off`,
      `the owner acted ${b.ownerActions.length} times: ${b.ownerActions.join(", ")}`,
    ];
  }
  const team = await setUpTeam(h);
  // Until wake-ups are built (milestone M6) the demo starts the turns they would, and says how many.
  const nudges = new Nudges(h, team.project);
  const { run, card } = await goalToPlan(h, team, { nudges });
  if (kind === "team") await approvePlan(h, card, nudges);
  const end = await finish(h, team.project);
  return [
    `project   ${team.project}`,
    `leader    ${team.leader}`,
    `worker    ${team.worker}`,
    `reviewer  ${team.reviewer}`,
    `goal      ${run.goal}`,
    kind === "team" ? `tasks     ${end.tasks.map((t) => `${t.id} (${t.status})`).join(", ")}` : `plan      revision ${card.plan.revision} waits for the owner`,
    `the owner acted ${end.ownerActions.length} times: ${end.ownerActions.join(", ")}`,
    ...(kind === "team" ? problems(end).map((p) => `not as Team promises yet: ${p}`) : []),
  ];
}

/** The folder the demo may fill, or why it may not run. Nothing is created or changed by asking. */
export function demoFolder(env: NodeJS.ProcessEnv, serve = false): { ok: true; dir: string; filled: boolean } | { ok: false; reason: string } {
  const named = env.AGENT_CONNECTOR_DATA?.trim();
  if (!named) return { ok: false, reason: "Set AGENT_CONNECTOR_DATA to a folder for the demo. It never uses Agent Connector's own data folder." };
  const dir = resolve(named);
  const own = resolve(join(env.LOCALAPPDATA ?? homedir(), "agent-connector"));
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const within = (a: string, b: string) => a.toLowerCase().startsWith(b.toLowerCase() + sep);
  if (same(dir, own) || within(dir, own) || within(own, dir))
    return { ok: false, reason: `${dir} is, holds or is inside Agent Connector's own data folder. Name another folder.` };
  if (existsSync(dir)) {
    const running = readServerFile(dir);
    if (running && running.pid !== process.pid && alive(running.pid))
      return { ok: false, reason: `An engine is running from ${dir} (pid ${running.pid}). Stop it first, or name another folder.` };
    if (readdirSync(dir).length && !existsSync(join(dir, MARKER)))
      return { ok: false, reason: `${dir} holds something this command didn't make. Name an empty or new folder.` };
    if (existsSync(join(dir, "ledger.db")))
      return serve
        ? { ok: true, dir, filled: true }
        : { ok: false, reason: `${dir} already holds a demo. Add -- --serve to open it, remove the folder yourself to make a new one, or name another.` };
  }
  return { ok: true, dir, filled: false };
}

async function main() {
  const serve = process.argv.includes("--serve");
  const folder = demoFolder(process.env, serve);
  if (!folder.ok) {
    console.error(folder.reason);
    process.exit(2);
  }
  const port = Number(process.env.AGENT_CONNECTOR_PORT);
  if (serve && !(Number.isInteger(port) && port > 0)) {
    console.error("With --serve, set AGENT_CONNECTOR_PORT to a free port that isn't Agent Connector's own.");
    process.exit(2);
  }
  const webDir = resolve(import.meta.dirname, "..", "..", "dist", "web");
  const marker = join(folder.dir, MARKER);
  // A folder filled before says with what. One filled before that was written down holds the baseline.
  const kind: Kind = folder.filled
    ? (JSON.parse(readFileSync(marker, "utf8")).kind ?? "baseline")
    : process.argv.includes("--baseline")
      ? "baseline"
      : process.argv.includes("--waiting")
        ? "waiting"
        : "team";
  const madeAt = new Date().toISOString();
  // The run is written as if it happened over the last two hours.
  const h = await Harness.open({ dataDir: folder.dir, start: Date.now() - 2 * 60 * 60_000, ownKey: true, port: serve ? port : undefined, webDir });
  const quiet = console.log;
  console.log = () => {};
  let result: string[] | undefined;
  try {
    if (folder.filled) await (kind === "baseline" ? openBaselineSessions(h) : openTeamSessions(h));
    else {
      writeFileSync(marker, JSON.stringify({ schema: "team-demo/1", madeAt, kind }));
      result = await fill(h, kind);
    }
  } finally {
    console.log = quiet;
  }
  if (result) {
    console.log(`Team demo data written to ${h.dataDir}`);
    for (const line of result) console.log(`  ${line}`);
    console.log(`  turns run by test agents: ${h.agents.trace.length}. No live agent was started and nothing was sent to a provider.`);
  } else console.log(`Opening the demo already in ${h.dataDir}. Nothing in it was written again.`);
  if (!serve) {
    await h.close();
    console.log("Run it again with -- --serve to keep this engine running and open the page.");
    return;
  }
  // From here time is the computer's own. The engine starts again with it: a part keeps the clock it was built with.
  await h.stop();
  h.releaseClock();
  await h.start();
  const stop = h.serve();
  console.log(`Serving at ${h.url} with the test agents. To sign a browser in, in another terminal with the same AGENT_CONNECTOR_DATA: npm run open`);
  if (!existsSync(webDir)) console.log("The page isn't built yet: run npm run build:web first.");
  console.log(`Demo made ${JSON.parse(readFileSync(marker, "utf8")).madeAt}. Press Ctrl+C to stop.`);
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const)
    process.once(signal, () => {
      stop();
      void h.close().finally(() => process.exit(0));
    });
}

if (import.meta.main) await main();
