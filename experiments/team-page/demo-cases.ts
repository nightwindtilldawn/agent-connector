// The demo's cases for the parts of Team autonomy that draw nothing on the page (demo.mjs, demo-scenes.mjs): each is
// run in a process of its own and prints text for the hub to show.
//
//   node experiments/team-page/demo-cases.ts <case>
//
// Two kinds. A scripted case asks the rehearsal engine (test/team/harness.ts: a real engine on a temporary ledger,
// with test agents in place of live ones and a clock of its own) and prints what the tool answered. A held case runs
// the named tests of the repository that hold a behaviour whose rehearsal lives inside its test file, and prints
// which passed: it shows that the behaviour is held on this head, not an answer. No real agent, client or provider
// is started by either, and nothing leaves this computer.
import "../../test/team/homes.ts";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const text = (value: unknown) => JSON.stringify(value, null, 2);

/** Tests that hold a behaviour, by file and by the start of their names. */
const HELD: Record<string, { says: string; file: string; names: string[] }> = {
  "workers-restart": {
    says: "Worker delegations through a restart are held by these tests (test/team-workers.test.ts), run now on this head with stand-in adapters:",
    file: "test/team-workers.test.ts",
    names: [
      "a grant that stands is taken up after a restart only once its choices were compared again",
      "after a restart a choice that is no longer what the owner reviewed is retired",
      "a leader is told which approved choices can start now, and a refused one takes nothing from either bound",
      "a restart revives nothing",
      "going back to a checkpoint is no restart",
    ],
  },
  "waits-ci": {
    says: "A wait that ends at its CI result is held by these rehearsals (test/team/background.test.ts), run now on this head with a repository in a temporary folder and a GitHub in memory:",
    file: "test/team/background.test.ts",
    names: [
      "Team background: a worker that waits on its branch's CI is woken once when the checks pass",
      "Team background: a result that comes after the task changed hands wakes nobody for it and completes nothing",
      "Team background: where the owner doesn't let findings wake sessions, a wait on CI is the time its holder gave",
    ],
  },
  "headless-start": {
    says: "A leader's headless sessions are held by these tests (test/team/headless-review.test.ts, test/team-workers.test.ts), run now on this head with a test agent whose client runs sessions with nobody at them:",
    file: "test/team/headless-review.test.ts",
    names: [
      "Headless review: a review goes two rounds with the same reviewer session",
      "Headless review: a reviewer session that can't be taken up again is replaced",
      "Headless review: a leader's request for a headless session goes through team_run to the worker delegation",
    ],
  },
};

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function held(id: string): string {
  const { says, file, names } = HELD[id];
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", `--test-name-pattern=^(${names.map(escaped).join("|")})`, file], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 330_000 });
  const lines = `${run.stdout}`.split(/\r?\n/);
  const results = lines.filter((line) => /^(not )?ok \d+ - /.test(line) && !line.includes("# SKIP")).map((line) => `${line.startsWith("ok") ? "passed" : "FAILED"}  ${line.replace(/^(not )?ok \d+ - /, "")}`);
  const failed = run.status !== 0 || results.some((r) => r.startsWith("FAILED")) || results.length < names.length;
  return [says, "", ...results, "", failed ? `Not all of them ran and passed (${run.status === null ? "stopped after five and a half minutes" : `exit ${run.status}`}). ${`${run.stderr}`.trim().split("\n").slice(-4).join(" ")}` : `${results.length} of ${names.length} passed.`, "", `Run them yourself: node --test ${file}`].join("\n");
}

/** The engine as Agent Connector starts it: nothing says that proactive reassignment is qualified. */
async function reassignmentOff(): Promise<string> {
  const { rehearse } = await import("../../test/team/harness.ts");
  const { asks, came, directly, handed, request } = await import("../../test/team/reassignment.ts");
  return rehearse(async (h) => {
    const team = await handed(h, { policy: { reassignments: 0 } });
    const run = team.run.id;
    const policy = await h.workbench("POST", "/api/v1/working-state/autonomy", { action: "set", run, standing: true, revision: 1, minutes: 60, workers: [team.spare], reassignments: 1 });
    const base = await request(h, team, "x", team.spare);
    const [status, tried] = await asks(h, team.leader, [
      ["team_run", { action: "status", run, designation: team.leads }],
      ["team_run", base],
    ]);
    const straight = await directly(h, team.leader, base);
    const tool = h.parts.tools.list().find((t) => t.name === "team_run");
    return [
      "1. You write a policy that says the term (reassignments: 1), by the page's own route:",
      `   HTTP ${policy.status}  ${text(policy.body)}`,
      "",
      "2. The leader's tool, as its client is shown it, names the action:",
      `   ${JSON.stringify(tool).includes("reassign") ? "yes" : "no: nothing in the tool's description or schema says “reassign”"}`,
      "",
      "3. The leader reads its status. What it is told it may do says nothing of handing tasks on:",
      `   allowance.reassignments = ${text(status.result?.allowance?.reassignments ?? null)}`,
      "",
      "4. The leader asks all the same (team_run, action reassign):",
      `   ${came(tried)}  ${text(tried.result)}`,
      "",
      "5. The engine's part itself, asked straight, with the leader's identity:",
      `   ${straight.how}  ${text(straight.result)}`,
    ].join("\n");
  });
}

/** The rehearsal engine alone is told that the behaviour is qualified (test/team/reassignment.ts). No engine an owner starts is. */
async function reassignmentOn(): Promise<string> {
  const { rehearse } = await import("../../test/team/harness.ts");
  const { asks, handed, handoffs, qualified, reassign, request, taskOf } = await import("../../test/team/reassignment.ts");
  return rehearse(async (h) => {
    const team = await handed(h);
    const before = await taskOf(h, team, "x");
    const [status] = await asks(h, team.leader, [["team_run", { action: "status", run: team.run.id, designation: team.leads }]]);
    const made = await reassign(h, team, await request(h, team, "x", team.spare, { reason: "It has made no progress for a while." }));
    const listed = await handoffs(h, team);
    const after = await taskOf(h, team, "x");
    const names = (value: unknown) =>
      text(value)
        .replaceAll(team.worker, "<the worker that held it>")
        .replaceAll(team.spare, "<the spare worker of your list>")
        .replaceAll(team.other, "<the other worker of your list>")
        .replaceAll(team.leader, "<the leader>");
    return [
      "ON THE REHEARSAL ENGINE ONLY. It is told that the behaviour is qualified, which no engine you start is.",
      "",
      "1. Your policy for the run says: at most 2 handoffs, to the two sessions of your list. The leader's status:",
      `   allowance.reassignments = ${names(status.result?.allowance?.reassignments)}`,
      "",
      `2. The task is held by its worker, which is there (claim ${before.claim?.state}). The leader asks to hand it to the spare worker:`,
      `   ${made.how}  ${names(made.result)}`,
      "",
      "3. The handoffs of the run, as the leader's tool lists them:",
      `   ${names(listed)}`,
      "",
      "4. The task afterwards, as the page reads it:",
      `   named for ${names(after.reservedFor)}; status ${after.status}; its claim now: ${names(after.claim ? { state: after.claim.state, session: after.claim.session } : null)}`,
    ].join("\n");
  }, qualified());
}

const id = process.argv[2] ?? "";
const out = id in HELD ? held(id) : id === "reassignment-off" ? await reassignmentOff() : id === "reassignment-on" ? await reassignmentOn() : null;
if (out === null) {
  console.error(`No such case: ${id}. One of ${[...Object.keys(HELD), "reassignment-off", "reassignment-on"].join(", ")}.`);
  process.exit(2);
}
process.stdout.write(`${out}\n`, () => process.exit(0));
