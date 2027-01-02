// Screenshots and checks of the Team page (docs/ui-components.md, "Review checklist"; docs/team.md).
//
// Private engines on synthetic data (test/team-page-world.ts): an in-memory ledger, a temporary folder, one made-up
// project and four made-up sessions. No agent runs, nothing is sent, and the owner's data folder is never read. The
// page is the build in --web (default dist/web), shown in a hidden window of its own.
//
//   node experiments/team-page/capture.mjs --out <folder> [--web <dist>] [--against <dist>] [--electron <electron.exe>]
//                                          [--only off,real,work,moves,files,sample,keys] [--states run,limit]
//
// off     Team off: no Team control anywhere. With --against (a build of the page from another commit), the same
//         pages are taken from both builds and must be the same pixel for pixel.
// real    real-<state>-<theme>-<width>.png: the page on the engine's own routes. The owner's part is pressed in the
//         page; the sessions' part is played through the agent tools.
// work    The same, for what the engine does with a run's tasks by itself: offers, completions, wake-ups, and each
//         thing it leaves to the owner, pressed in the page.
// moves   The same, for what changes between the owner's choice or press and the engine's answer: a chosen session that
//         closes, a task settled in another window meanwhile, and what still waits in a run once the next has started.
// files   The same, for a change of more files than a sentence names: their number, and the list that shows each.
// sample  team-<state>-<theme>-<width>.png: the page's made-up data (`?team-sample=<state>`), many states at once.
// keys    The keyboard, on the engine's own data.
// The modes above drive the page as it was before the Team room (window.cjs: the project page's "Project view" control
// and the sections' old places). They have not been moved over to the room, and stop where they open the Team view.
//
// setup   Setting Team up from the Team destination (setup.cjs, by itself): Team in the top bar with Team off
//         everywhere, the setup of a project, each step confirmed or kept, two projects with one of them off, and Team
//         turned off again. setup-<what>-<theme>-<width>x<height>.png. With --against, before-….png of that build first.
// room    The Team room as the app's own destination (room.cjs, in a window of its own, so it is asked for by itself):
//         room-<state>-<theme>-<width>x<height>.png on made-up data and real-<state>-… on the engine's routes, at
//         1920x1080, 1440x900, 1280x720 and two narrow sizes, with what the owner presses there. --room real leaves
//         the made-up data out. --room feedback follows one message instead (feedback.cjs): sent, queued, and taken as
//         the goal of a run. feedback-<what>-<theme>-<width>x<height>.png. --room threads goes between workstreams (threads.cjs), --room short into short and zoomed windows (short.cjs), and --room writing writes in those (writing.cjs). --room conversation shows a run's turns, background tasks and long messages (conversation.cjs), one part of it with --states turns, background or messages; --pictures takes its pictures of any build and checks nothing, and --message <file> writes that text as the long message. --themes light takes one theme, so two walks can go on side by side.
//         --room workstreams checks concurrent runs, handover, scoped messages, worker consent and rollback (workstreams.cjs).
//         --room coordinator follows the project coordinator, and what workstream leaders ask it (coordinator.cjs). --room large is a project of forty
//         workstreams and six hundred sessions: the column, its search, and one recipient among many (large.cjs).
//         --room autonomy follows what a run may do without asking (autonomy.cjs): the policy form with review rounds, succession and
//         the terms for handing on a workstream's run, set with the keyboard and the pointer, a refused save, a handoff that
//         waits, and who can lead. With --pictures, coordinator and autonomy take their pictures of an earlier build and stop there.
//         --room adoption follows adoption by a run's leader (adoption.cjs): the term in the form, off and on, a task adopted, tasks
//         left for the owner with why, and more of them than the panel lists. --room rounds follows a task's review rounds in its
//         row (rounds.cjs): rounds with and without progress, the hold, the arbiter asked, the ruling, and a reviewer session taken
//         up again or replaced. --room overnight follows "Before you leave" (overnight.cjs): each answer of the check, a check that
//         fails, one still being read, and one never read. --room standing shows how a run stands in each of its states, and
//         a Workbench whose tasks couldn't be read again, at 1440x900 and 480x800 (standing.cjs). --room unattended shows what the owner allows a run left alone and what it
//         says back (unattended.cjs). The other three's pictures are <room>-<state>-<theme>-<width>x<height>.png, at
//         1440x900, 390x800 and the usual window at 150% and 200% (pictured.cjs). With --pictures they take them of an earlier build.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    out: { type: "string" },
    web: { type: "string", default: "dist/web" },
    against: { type: "string" },
    electron: { type: "string" },
    only: { type: "string", default: "off,real,work,moves,files,sample,keys" },
    states: { type: "string" },
    room: { type: "string", default: "" },
    themes: { type: "string", default: "" },
    message: { type: "string" },
    pictures: { type: "boolean", default: false },
  },
});
// The demo (demo.mjs) loads this file for its private engines and their steps: it takes no picture and opens no window.
const DEMO = process.env.TEAM_PAGE_DEMO === "1";
if (!DEMO) {
  if (!args.out) throw Error("--out <folder> is required");
  mkdirSync(args.out, { recursive: true });
}

const home = homedir(); // The owner's own, before the homes below are set: nothing shown may name it.
const dir = mkdtempSync(join(tmpdir(), "ac-team-preview-"));
for (const variable of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGENT_CONNECTOR_DATA", "GROK_HOME", "DSH_HOME", "GROK_BOT_DIR", "ANTIGRAVITY_HOME"]) {
  process.env[variable] = join(dir, variable);
  mkdirSync(process.env[variable]);
}
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1";
// These stay as they are set here. test/team/homes.ts, which the next import loads, gives every other home a folder too.
process.env.AC_TEST_HOMES = dir;

const { planTask, ROLE, teamWorld } = await import("../../test/team-page-world.ts");
const samples = await import("../../test/team-talk-samples.ts");
const { Projects } = await import("../../src/messaging/projects.ts");
const { appBearer } = await import("../../app/engine.mjs");
const { freePort } = await import("../../test/workbench-client.ts");
const electron = DEMO ? null : (args.electron ?? (await import("electron")).default);

const worlds = [];
let world;

/** A new private engine in a folder of the same name as every other's, with Team off and agents on, and the one task that puts its project on the board. */
async function openWorld({ web = "this", team = true, replies = false, bare = false } = {}) {
  const instance = randomBytes(16).toString("hex");
  const workbenchKey = randomBytes(32).toString("hex");
  const port = await freePort();
  world = teamWorld(join(dir, String(worlds.length + 1), "Example"), { port, webDir: resolve(web === "this" ? args.web : args.against), workbenchKey, instance, team, replies });
  worlds.push(world);
  await world.ready();
  // Its sessions do in seconds what takes agents hours. At the usual 10 task writes a minute, a fast walk would see
  // wake-ups held for that and a slow one wouldn't.
  // `bare`: as on a first launch. No project's settings were ever saved, and there is no task.
  if (!bare) {
    world.claims.setSettings(world.project, { mode: "allow", limits: { writesPerMinute: 600 } });
    world.task("help-pages", "Move the help pages");
  }
  const origin = `http://127.0.0.1:${port}`;
  const bearer = appBearer(workbenchKey, { pid: process.pid, instance });
  const paired = await fetch(`${origin}/api/v1/workbench/pair-codes`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, origin } });
  if (!paired.ok) throw Error("Isolated pairing failed");
  return { origin, bearer, pair: (await paired.json()).code };
}

// ---- the sessions' part ----

/** The second project of the setup walk: a folder beside the first. */
const second = () => join(world.project, "..", "Second shop");
/** The third: registered, and never given a setting. */
const fresh = () => join(world.project, "..", "Fresh shop");
const runId = () => world.runs.list(world.project)[0].id;
const taskId = (key) => world.runs.tasks(runId()).find((t) => t.key === key).task;
const revision = (key) => world.state.task(taskId(key)).revision;
const report = (key, summary) => ({
  revision: revision(key),
  criteria: [0, 1].map((index) => ({ index, status: "met", evidence: [0] })),
  summary,
  limitations: "I tried it with the newest mail client only.",
});
const review = async (key, verdict, summary, findings) => {
  // The role that reaches the task, where it holds one for the project and one for a workstream.
  const { designations } = await world.call("docs", "list_tasks");
  const designation = (designations.find((d) => d.applicableTasks?.includes(taskId(key))) ?? designations[0]).id;
  const proposal = world.claims.board().tasks.find((t) => t.id === taskId(key)).proposal.id;
  const taken = await world.call("docs", "review_task", { designation, proposal });
  await world.call("docs", "review_task", { review: taken.review, verdict, findings, summary });
};

/** The named session takes the offer the engine made it, and proposes its work as done. */
const accept = async (player, key) => {
  const { offer } = (await world.call(player, "list_tasks")).tasks.find((t) => t.id === taskId(key));
  return (await world.call(player, "claim_task", { task: taskId(key), offer: offer.id })).claim;
};
const proposeDone = (player, key, claim, summary) =>
  world.call(player, "report_progress", {
    claim,
    proposal: { revision: revision(key), evidence: [{ label: "Tests", ref: `${key}.test.ts` }], report: report(key, summary) },
  });

let more = 0;
const steps = {
  // Real request projection, entirely within the private preview engine. No provider is contacted.
  "interface-diagram": () => {
    world.say("lead", "agent", "```mermaid\nflowchart TD\nA[Review] --> B{Ready?}\nB -->|Yes| C[Accept]\nB -->|No| D[Revise]\n```");
    world.changed();
  },
  // Populate the private message journal without invoking a provider or delivering anything.
  "interface-message": () => {
    const now = Date.now();
    const sender = JSON.stringify({ kind: "agent-session", agent: "claude", sessionId: "lead", trust: "routing", evidence: [] });
    const insert = world.db.prepare(
      `INSERT INTO agent_messages(id,schema,exchange_id,idempotency_key,grant_session,from_principal,
        from_agent,from_session,to_agent,to_session,text,state,created_at,updated_at)
        VALUES (?,'agent-message/1',?,?,'preview',?,'claude','lead','codex','auth',?,'observed',?,?)`,
    );
    insert.run("m-preview", "x-preview", "i-preview", sender, "Please check the **reset flow** on mobile.\n\n- Try the link twice\n- Wait one hour", now, now);
    for (let i = 1; i <= 16; i++) {
      const time = now - i * 1000;
      insert.run("m-preview" + i, "x-preview" + i, "i-preview" + i, sender, "Check " + i, time, time);
    }
    const letter = Array.from({ length: 35 }, (_, i) => `Paragraph ${i} about the mobile reset flow and this deadline.`).join("\n\n");
    insert.run("m-letter", "x-letter", "i-letter", sender, letter, now - 17000, now - 17000);
    world.changed();
  },
  "interface-progress": async () => {
    const claim = await world.claim("auth", "help-pages");
    await world.call("auth", "report_progress", {
      claim,
      report: {
        revision: world.state.task("help-pages").revision,
        summary: "Moved the account and settings pages. " + "Reviewed the old addresses and checked their redirects. ".repeat(7),
        criteria: [{ index: 0, status: "in-progress" }],
        next: "Check links from the home page.",
      },
    });
    world.changed();
  },
  "interface-requests": async () => {
    const { parseClaudeRequest } = await import("../../src/agents/claude-requests.ts");
    const request = (session_id, tool_name, tool_input) => {
      world.requests.add("claude", parseClaudeRequest({ session_id, tool_name, tool_input }), () => {});
    };
    request("lead", "Read", { file_path: "C:\\Example\\my-app\\docs\\help.md" });
    request("docs", "AskUserQuestion", {
      questions: [{
        header: "Order",
        question: "Which help pages should open first?",
        multiSelect: false,
        options: [
          { label: "New users", description: "Open the getting started page." },
          { label: "Existing users", description: "Show troubleshooting and account recovery first." },
        ],
      }],
    });
    world.say("docs", "agent", "**First** review the [release notes](https://example.invalid/notes).\n\n| Part | State |\n|---|---|\n| Help | Ready |");
    world.changed();
  },
  // ---- one message and what follows it (feedback.cjs) ----
  /** Team on, a leader between two turns, and two sessions that work by themselves. */
  "feedback-begin": async () => {
    world.claims.setSettings(world.project, { team: "ask" });
    await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    world.say("lead", "owner", "Is the help text up to date?", Date.now() - 600_000);
    world.say("lead", "agent", "Yes. I compared it with the page this morning.", Date.now() - 540_000);
    for (const player of ["auth", "mobile"]) world.does(player, "running");
    for (const player of ["lead", "docs"]) world.does(player, "idle", Date.now() - 540_000);
  },
  /** The leader is in the turn of the message, and runs tests. */
  "feedback-tests": () => {
    world.step("lead", "Read", { file_path: join(world.folder, "TeamPage.tsx") }, Date.now(), "text");
    world.step("lead", "Bash", { command: "npm test" });
    for (const player of ["lead", "auth", "mobile"]) world.does(player, "running");
  },
  /** The same turn goes on: its agents say so again, as they do every few seconds. */
  "feedback-working": () => {
    world.step("lead", "Bash", { command: "npm test" });
    for (const player of ["lead", "auth", "mobile"]) world.does(player, "running");
  },
  "feedback-hold": () => world.holdsReplies("lead", true),
  "feedback-let-in": () => world.holdsReplies("lead", false),
  // ---- the conversation's turns, background tasks and long messages (conversation.cjs) ----
  /** A run of 30 turns whose leader and owner have said a few things. */
  "conversation-begin": async () => {
    await steps["feedback-begin"]();
    for (const name of ["Checkout", "Mobile app"]) world.stream(name);
    const { designations } = await world.call("lead", "list_tasks");
    world.runs.start(world.project, { goal: "Make signing up simpler.", leader: designations[0].id, turnLimit: 30 });
    world.useTurns(1);
  },
  "conversation-turns": ({ used }) => world.useTurns(used),
  "conversation-end": () => {
    world.runs.stop(world.runs.list(world.project)[0].id);
    world.changed();
  },
  "conversation-run": () => {
    const { id, state, turnLimit, turnsUsed } = world.runs.list(world.project)[0];
    return { id, state, turnLimit, turnsUsed, runs: world.runs.list(world.project).length, plans: world.plans.waitingFor(id)?.state ?? null };
  },
  "conversation-notices": ({ which }) => {
    const { COMPLETED, FAILED, STOPPED, WAITING, MALFORMED } = samples;
    if (which === "first") {
      world.say("lead", "owner", "Did the sign-up fixes pass on main?");
      world.say("lead", "agent", "The changes are merged. I'll wait for the tests to finish and check the result.");
      world.notify("lead", COMPLETED);
      world.say("lead", "agent", "**All tests passed** on `main`. The sign-up fixes work with the rest of the build.");
    } else {
      for (const text of [FAILED, STOPPED, WAITING, MALFORMED]) world.notify("lead", text);
      world.say("lead", "agent", "The mobile build failed on a missing package. I am looking at it.");
    }
    world.changed();
  },
  /** Somebody writes the same text into the leader's conversation themselves, as it is and inside a fence. */
  "conversation-pasted": () => {
    world.say("lead", "owner", samples.COMPLETED);
    world.say("lead", "agent", "That is the text of a notification. Was there something you wanted me to do with it?");
    world.changed();
  },
  "conversation-says": ({ text }) => {
    world.say("lead", "agent", text);
    world.changed();
  },
  "conversation-texts": () => ({ long: samples.LONG_MESSAGE, plain: samples.PLAIN_LINES, completed: samples.COMPLETED }),
  // Without the blank ends a file has: the composer sends none, as it always did (`outgoing` in web/src/team-room.ts).
  "conversation-long-elsewhere": () => (args.message ? readFileSync(args.message, "utf8").trim() : null),
  // ---- short windows (short.cjs) ----
  /** A run whose leader has said a few things and proposed a plan, which waits for the owner. */
  "short-plan": async () => {
    await steps["threads-begin"]();
    const { designations } = await world.call("lead", "list_tasks");
    world.runs.start(world.project, { goal: "Make signing up simpler as well.", leader: designations[0].id });
    for (let i = 1; i <= 6; i++) {
      world.say("lead", "owner", `Question ${i}: what about step ${i} of signing up?`);
      world.say("lead", "agent", `Answer ${i}: step ${i} asks for something we already know, so it can go.`);
    }
    await steps.propose();
    world.changed();
  },
  /** The approved plan's first task is worked on and then blocked, for a reason that takes several lines. */
  "short-blocked": async () => {
    await steps["feedback-claims"]();
    const claim = world.claims.board().tasks.find((t) => t.id === taskId("reset")).claim.id;
    const blocker = "I need a mailbox in another time zone to test it. The one the tests use is in the server's own zone, so a link that is already old when it arrives looks right there, and I can't tell the two apart.";
    await world.call("auth", "report_progress", { claim, progress: "blocked", blocker });
    world.step("lead", "Edit", { file_path: join(world.folder, "a-very-long-file-name-that-somebody-chose-for-the-page-that-signs-people-up.tsx") });
    world.does("lead", "running");
  },
  // The independent mode walk provisions only private fixture sessions, one per live role.
  "workstreams-begin": async () => {
    world.claims.setSettings(world.project, { team: "ask" });
    world.trust("mobile", "corroborated");
    await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    const streams = ["Checkout", "Mobile app", "Help pages"].map((name) => world.stream(name));
    for (const [i, session] of ["docs", "lead", "auth"].entries()) await world.scoped(session, ROLE.lead, streams[i]);
    world.changed();
    return streams;
  },
  "workstreams-plans": async ({ streams }) => {
    const address = (scope) => world.runs.execution(world.project).targets.find((t) => t.scope === scope);
    const [a,b,c] = streams;
    for (const [scope, session] of [[null, "lead"], [a, "mobile"], [b, "lead"], [c, "auth"]])
      if (address(scope)?.session !== world.keyOf(session)) throw Error("Wrong leader after handover");
    const propose = async (scope, session, title, agent) => {
      const {run, designation} = address(scope);
      const plan = { schema:"plan/1", workstream:{existing:scope}, tasks:[planTask("check",title,{agent})] };
      await world.call(session,"propose_plan",{run, designation,plan});
      if (world.plans.waitingFor(run)?.revision !== 1) throw Error("Each plan starts at revision one");
    };
    await propose(a, "mobile", "Check tax at checkout", world.keyOf("docs"));
    const first=world.plans.waitingFor(address(a).run);
    await world.claims.readWaiting(world.plans.named(first.id));
    world.plans.approve(first.id, first.revision);
    await world.settled();
    const claim=await accept("docs", "check");
    await world.call("docs","report_progress",{claim,progress:"blocked",blocker:"Waiting for the tax fixture."});
    for(const [scope, session, goal, turnLimit, title] of [[b,"lead","Verify mobile sign in.",20,"Check sign-in on mobile"],[c,"auth","Check links in the help pages.",32,"Check help links"]]) {
      const {designation:leader,epoch}=address(scope);
      world.runs.start(world.project,{scope,leader,goal,turnLimit,epoch});
      await propose(scope,session,title,null);
      world.say(session,"agent",`I drafted the plan to ${title.toLowerCase()}. Ready for your review.`);
    }
    world.changed();
    return streams.map(address);
  },
  "workstreams-states": ({streams}) => streams.map((scope) => world.runs.list(world.project).find((r)=>world.runs.record(r.id).leaderScope===scope)?.state),
  // Represent a launch whose receipt was lost. No native session is ever started in the walk.
  "workstreams-quarantine": ({ run }) => {
    const stopped = world.runs.run(run);
    if (stopped?.state !== "ended") throw Error("Expected an ended run");
    world.db.prepare(`INSERT INTO team_worker_requests(id,caller,request,transport,payload,run,task,revision,leader,action,state,created,updated)
      VALUES ('synthetic-request','test:lead','request','synthetic','{}',?,'check',1,'ended-leader','create','quarantined',?,?)`).run(run, Date.now(), Date.now());
    world.changed();
  },
  "workstreams-end": async () => {
    for (const r of world.runs.list(world.project)) if (r.state !== "ended") world.runs.stop(r.id);
    await world.settled();
    world.changed();
    return world.runs.execution(world.project).unresolved?.length ?? 0;
  },
  "workstreams-rolled-back": () => {
    const { mode, revision } = world.runs.execution(world.project);
    if (mode !== "single" || revision !== 2) throw Error("Rollback was not committed");
  },
  // ---- the project coordinator (coordinator.cjs; ADR 0012) ----
  /** Team is on, and the project runs one run at a time, as every project does until the owner changes it. */
  "coordinator-one-run": () => {
    world.claims.setSettings(world.project, { team: "ask" });
    world.changed();
  },
  "coordinator-mode": () => world.runs.execution(world.project).mode,
  /** Three workstreams, each with its own leader, open run and turn limit. Nobody coordinates, and one session is free. */
  "coordinator-begin": async () => {
    world.claims.setSettings(world.project, { team: "ask" });
    world.trust("mobile", "corroborated");
    // The owner may have switched it in the page already.
    const { mode, revision } = world.runs.execution(world.project);
    if (mode !== "workstreams") world.runs.setExecution(world.project, "workstreams", revision);
    const streams = ["Checkout", "Mobile app", "Help pages"].map((name) => world.stream(name));
    // "docs" leads nothing: it is the session the owner appoints. Its conversation is one this world can read.
    for (const [i, session] of ["auth", "mobile", "lead"].entries()) await world.scoped(session, ROLE.lead, streams[i]);
    const address = (scope) => world.runs.execution(world.project).targets.find((t) => t.scope === scope);
    const goals = [["Verify checkout taxes.", 24], ["Verify mobile sign in.", 20], ["Check links in the help pages.", 16]];
    for (const [i, [goal, turnLimit]] of goals.entries()) {
      const { designation: leader, epoch } = address(streams[i]);
      world.runs.start(world.project, { scope: streams[i], leader, goal, turnLimit, epoch });
    }
    world.changed();
    return streams;
  },
  /** How the runs stand, as the engine holds them: state, leader and limit of each workstream's run, and the total. */
  "coordinator-runs": ({ streams }) => {
    const runs = streams.map((scope) => {
      const run = world.runs.list(world.project).find((r) => world.runs.record(r.id).leaderScope === scope);
      return run && { id: run.id, state: run.state, leader: world.runs.execution(world.project).targets.find((t) => t.scope === scope)?.session, turnLimit: run.turnLimit };
    });
    return { runs, total: world.runs.turnsAuthorized(world.project), revision: world.runs.turnsRevision(world.project) };
  },
  "coordinator-view": () => world.coordination.view(world.project),
  // ---- a large project (large.cjs): many workstreams, hundreds of sessions, names that repeat ----
  /** `streams` workstreams with `each` sessions in each, beside the four the world begins with. Three of them have a leader and a run. */
  "large-begin": async ({ streams: count, each }) => {
    world.claims.setSettings(world.project, { team: "ask" });
    world.runs.setExecution(world.project, "workstreams", world.runs.execution(world.project).revision);
    const streams = Array.from({ length: count }, (_, i) => world.stream(`Stream ${String(i + 1).padStart(2, "0")}`));
    for (const [i, session] of ["auth", "mobile", "lead"].entries()) await world.scoped(session, ROLE.lead, streams[i]);
    for (const [i, goal] of ["Verify checkout taxes.", "Verify mobile sign in.", "Check links in the help pages."].entries()) {
      const { designation: leader, epoch } = world.runs.execution(world.project).targets.find((t) => t.scope === streams[i]);
      world.runs.start(world.project, { scope: streams[i], leader, goal, turnLimit: 20, epoch });
    }
    const began = Date.now();
    const sessions = await world.crowd(streams, each, ROLE.review);
    return { streams, sessions, ms: Date.now() - began };
  },
  /** The sessions the owner's messages reached, as the synthetic agents took them. */
  "large-reached": () => world.reached(),
  /** The coordinator's own acts, through its tool: it reads, moves turns, sets an order, and asks the owner for two things. */
  "coordinator-acts": async ({ streams }) => {
    const [a, b, c] = streams.map((scope) => world.runs.list(world.project).find((r) => world.runs.record(r.id).leaderScope === scope).id);
    let n = 0;
    const act = async (kind, fields, seen = {}) => {
      const reading = await world.call("docs", "team_coordinate");
      return world.call("docs", "team_coordinate", {
        act: kind,
        request: `walk-${++n}`,
        seen: { authority: reading.authority.revision, ...seen(reading) },
        ...fields,
      });
    };
    await act("move-turns", { from: a, to: b, turns: 6, reason: "Checkout is waiting on a fixture, and mobile has a review round left." }, (r) => ({ turns: r.turns.revision }));
    await act("set-order", { workstreams: [streams[1], streams[0]], reason: "Mobile sign-in blocks the release notes." }, (r) => ({ order: r.order.revision }));
    await act("escalate", { run: c, limit: 24, words: "Help pages needs eight more turns to check the links in the new billing section.", reason: "No other run can spare them." }, () => ({}));
    await act("escalate", { words: "Should the release notes wait for the tax fixture, or ship without the checkout section?", reason: "It changes the goal, which is yours." }, () => ({}));
    world.say("docs", "agent", "I moved 6 unused turns from Checkout to Mobile app and put Mobile app first. Two things need you: more turns for Help pages, and whether the release notes wait for the tax fixture.");
    world.changed();
  },
  /** Another window of the owner's moves turns meanwhile: what this page showed is now stale. */
  "coordinator-moved-elsewhere": ({ streams }) => {
    const [a, , c] = streams.map((scope) => world.runs.list(world.project).find((r) => world.runs.record(r.id).leaderScope === scope).id);
    world.runs.moveTurns({ project: world.project, from: a, to: c, amount: 1, revision: world.runs.turnsRevision(world.project) });
    world.changed();
  },
  /**
   * Another window of the owner's removes the coordinator and appoints one again, before this page is read: it goes
   * from one to the next with nobody between them, and no authority tells the two apart.
   */
  "coordinator-replaced-elsewhere": async () => {
    const { coordinator, version } = world.coordination.view(world.project);
    world.claims.removeDesignation(coordinator.designation);
    await world.claims.designate(world.project, coordinator.session, ROLE.directs);
    const now = world.coordination.view(world.project);
    if (now.version !== version || now.coordinator.designation === coordinator.designation) throw Error("It isn't another coordinator at the same version");
    world.changed();
  },
  /**
   * A workstream's leader asks the coordinator through its own tool (`team_run`), in its own words. It answers what
   * the engine answered: the request's id, or the refusal with its code where nobody may be asked.
   */
  "coordinator-asks": async ({ by, stream, kind, words, request }) => {
    const { run, designation } = world.runs.execution(world.project).targets.find((t) => t.scope === stream);
    try {
      return await world.call(by, "team_run", { action: "ask-coordinator", run, designation, kind, words, request });
    } catch (error) {
      // The world stops a script at a refusal, with what the tool answered after the caller's name.
      const said = String(error?.message ?? error);
      return JSON.parse(said.slice(said.indexOf("{")));
    }
  },
  /** The leader takes one of its own requests back, through the same tool. */
  "coordinator-takes-back": ({ by, stream, asked }) => {
    const { run, designation } = world.runs.execution(world.project).targets.find((t) => t.scope === stream);
    return world.call(by, "team_run", { action: "withdraw-request", run, designation, asked });
  },
  /** What the leader's own tool tells it of its requests: whether it can ask, and each with its state and answer. */
  "coordinator-asked": async ({ by, stream }) => {
    const { run, designation } = world.runs.execution(world.project).targets.find((t) => t.scope === stream);
    return (await world.call(by, "team_run", { action: "status", run, designation })).asking;
  },
  /**
   * The coordinator reads what it is asked, moves unused turns to the run that asked, and answers the request with its
   * own words and the number of that act. The answer itself changes nothing.
   */
  "coordinator-answers": async ({ streams, asked, from, turns, words }) => {
    const reading = await world.call("docs", "team_coordinate");
    const listed = reading.requests.find((r) => r.asked === asked);
    if (!listed) throw Error(`The coordinator isn't told of the request ${asked}.`);
    const giving = world.runs.list(world.project).find((r) => world.runs.record(r.id).leaderScope === streams[from]).id;
    const seen = { authority: reading.authority.revision };
    const moved = await world.call("docs", "team_coordinate", {
      act: "move-turns",
      request: `walk-answer-${asked}-move`,
      seen: { ...seen, turns: reading.turns.revision },
      from: giving,
      to: listed.run,
      turns,
      reason: "A leader asked for them, and the run they come from has turns it won't use.",
    });
    await world.call("docs", "team_coordinate", { act: "answer", request: `walk-answer-${asked}`, seen, asked, words, did: moved.act, reason: "The leader asked." });
    world.changed();
    return { act: moved.act };
  },
  /** What waking the coordinator came to by now, for the page's report of it: two runs that pay, and one wait. */
  "coordinator-woken": ({ streams }) => {
    const [a, b] = streams.map((scope) => world.runs.list(world.project).find((r) => world.runs.record(r.id).leaderScope === scope).id);
    const at = Date.now();
    world.wakeupsAre({
      runs: [
        { run: a, workstream: streams[0], allowed: 5, used: 2, waiting: 1, hold: "busy" },
        { run: b, workstream: streams[1], allowed: 0, used: 1, waiting: 0, hold: null },
      ],
      hours: 24,
      coordinator: 3,
      leaders: 1,
      tokens: { input: 5_230, cached: 148_000, output: 2_940 },
      unmeasured: 1,
      withoutWake: 2,
      recent: [
        { id: "w-3", run: a, answer: false, reasons: ["coordination-asked", "coordination-plan"], state: "sent", at: at - 60_000, tokens: null },
        { id: "w-2", run: a, answer: true, reasons: ["coordination-answered"], state: "answered", at: at - 1_500_000, tokens: { input: 1_120, cached: 61_000, output: 840 } },
        { id: "w-1", run: b, answer: false, reasons: ["coordination-turns"], state: "answered", at: at - 5_400_000, tokens: { input: 4_110, cached: 87_000, output: 2_100 } },
      ],
    });
    world.changed();
  },
  // ---- what a run may do without asking (autonomy.cjs): the engine's side of what the page shows ----
  /** What the engine holds for a run: the policy that stands, what was done under it, and a handoff that waits. */
  "autonomy-view": ({ run }) => world.autonomy.view(run),
  /** The sessions' keys, as the policy names them. */
  "autonomy-keys": () => Object.fromEntries(["lead", "auth", "mobile", "docs"].map((p) => [p, world.keyOf(p)])),
  /**
   * The same write the form makes, with one thing changed, from somewhere else than the page: another window of the
   * owner's. `change` is laid over the policy that stands. Answers the engine's refusal where it refuses.
   */
  "autonomy-writes": ({ run, change }) => {
    const { policy } = world.autonomy.view(run);
    try {
      world.autonomy.owner({
        action: "set",
        run,
        revision: policy.revision,
        standing: true,
        minutes: null,
        workers: policy.workers,
        reviewers: policy.reviewers,
        standby: policy.standby,
        succession: policy.succession,
        workstreamHandoff: policy.workstreamHandoff && { role: policy.workstreamHandoff.role, endOpen: policy.workstreamHandoff.endOpen },
        endGoneClaims: policy.endGoneClaims,
        graceMinutes: Math.round(policy.graceMs / 60_000),
        actsMax: policy.actsMax,
        reviewRounds: policy.reviewRounds,
        coordinatorWakes: policy.coordinatorWakes,
        ...change,
      });
    } catch (error) {
      return { refused: error.code ?? "error", says: error.message };
    }
    world.changed();
    return { revision: world.autonomy.view(run).policy.revision };
  },
  /**
   * Something was heard of these sessions just now, as of ones that are open and at work: a walk that takes longer than
   * a quiet session is taken to be open (src/queries.ts, RECENT_MS) would otherwise show every one of them as closed.
   */
  "sessions-heard": ({ of }) => {
    for (const p of of) world.open(p);
  },
  /** A session's client reports the tool list as it is now, and the session calls the engine once: its identity is observed. */
  "autonomy-reports": async ({ by }) => {
    world.reports(by);
    await world.call(by, "list_tasks");
    world.changed();
  },
  /** The session closes, the engine's wake-ups find it gone, and the engine passes over what the owner allowed. */
  "autonomy-gone": async ({ by, run }) => {
    world.close(by);
    await world.wake();
    await world.pass();
    return { handoff: world.autonomy.view(run).handoff ?? null, wakes: world.wakes.list({ run }).map((w) => ({ state: w.state, hold: w.hold, reasons: w.causes.map((c) => c.reason) })) };
  },
  /** Time goes by for what the owner allowed, and the engine passes over it again. */
  "autonomy-later": async ({ ms, run }) => {
    world.later(ms);
    const acts = await world.pass();
    return { acts, handoff: world.autonomy.view(run).handoff ?? null };
  },
  /** The session is open again, and the engine passes over what the owner allowed. */
  "autonomy-back": async ({ by, run }) => {
    world.open(by);
    await world.wake();
    await world.pass();
    return { handoff: world.autonomy.view(run).handoff ?? null };
  },
  // ---- adoption by the leader, review rounds and the unattended check (adoption.cjs, rounds.cjs, overnight.cjs) ----
  /**
   * The owner's write of a run's policy from another window: `change` laid over the policy that stands, or over one
   * that allows nothing where none stands. Every term is sent, the newer ones too. Answers the engine's refusal where
   * it refuses.
   */
  "policy-writes": ({ run, change }) => {
    const view = world.autonomy.view(run);
    const policy = view.stands ? view.policy : null;
    try {
      world.autonomy.owner({
        action: "set",
        run,
        revision: view.policy?.revision ?? 0,
        standing: Boolean(policy),
        minutes: policy ? null : 480,
        workers: policy?.workers ?? [],
        reviewers: policy?.reviewers ?? "off",
        standby: policy?.standby ?? [],
        succession: policy?.succession ?? "listed",
        workstreamHandoff: policy?.workstreamHandoff ? { role: policy.workstreamHandoff.role, endOpen: policy.workstreamHandoff.endOpen } : null,
        endGoneClaims: policy?.endGoneClaims ?? false,
        graceMinutes: policy ? Math.round(policy.graceMs / 60_000) : 10,
        actsMax: policy?.actsMax ?? 40,
        reviewRounds: policy?.reviewRounds ?? 0,
        adoption: policy?.adoption ?? false,
        ...change,
      });
    } catch (error) {
      return { refused: error.code ?? "error", says: error.message };
    }
    world.changed();
    return { revision: world.autonomy.view(run).policy.revision };
  },
  /** The owner withdraws what they allowed a run, from another window. */
  "policy-withdrawn": ({ run }) => {
    world.autonomy.owner({ action: "withdraw", run, revision: world.autonomy.view(run).policy.revision });
    world.changed();
  },
  /** One more session of the project, with a role for the whole project or for one workstream. Answers its key. */
  "session-joins": async ({ player, agent, title, role, stream }) => {
    const key = world.joins(player, agent, title);
    const as = role === "arbiter" ? ROLE.arbitrates : ROLE.review;
    if (stream) await world.scoped(player, as, stream);
    else await world.claims.designate(world.project, key, as);
    return key;
  },
  /**
   * A workstream's run gets its plan, approved: each task with a worker and a reviewer (`tasks`; with none, the run
   * is left as it is). Beside the run, in the same workstream, tasks are under way that no run has: each is the
   * owner's own task, delegated to the workstream and taken by the session named. `reviewed`: its holder proposed
   * it, and a review asked for changes.
   */
  "workstream-work": async ({ stream, reviewer, tasks = [], outside = [], claimsEach }) => {
    const { run, designation, session } = world.runs.execution(world.project).targets.find((t) => t.scope === stream);
    // The owner lets one session hold more tasks at once than the project's three, in its settings.
    if (claimsEach) world.claims.setSettings(world.project, { limits: { ...world.claims.settings(world.project).limits, claimsPerSession: claimsEach } });
    if (tasks.length) {
      await world.call(session.slice(session.indexOf(":") + 1), "propose_plan", {
        run,
        designation,
        plan: { schema: "plan/1", workstream: { existing: stream }, tasks: tasks.map(([key, title, agent, more]) => planTask(key, title, { agent: world.keyOf(agent), reviewer, ...more })) },
      });
      const plan = world.plans.waitingFor(run);
      await world.claims.readWaiting(world.plans.named(plan.id));
      world.plans.approve(plan.id, plan.revision);
      await world.settled();
    }
    const claims = {};
    for (const [id, title, holder, reviewed] of outside) {
      world.task(id, title);
      await world.claims.applyScope(world.claims.previewScope({ kind: "delegate", project: world.project, scope: stream, task: id }).token);
      claims[id] = await world.claim(holder, id);
      await world.call(holder, "report_progress", { claim: claims[id], progress: "in_progress", note: "Started." });
      if (!reviewed) continue;
      const at = world.state.task(id).revision;
      const proposal = { revision: at, evidence: [{ label: "Tests", ref: `${id}.test.ts` }], report: { revision: at, criteria: [{ index: 0, status: "met", evidence: [0] }], summary: "Done." } };
      await world.call(holder, "report_progress", { claim: claims[id], proposal });
      const by = reviewed.by;
      const { designations } = await world.call(by, "list_tasks");
      const taken = await world.call(by, "review_task", { designation: designations.find((d) => d.applicableTasks?.includes(id)).id, proposal: world.claims.board().tasks.find((t) => t.id === id).proposal.id });
      await world.call(by, "review_task", { review: taken.review, verdict: "changes-requested", findings: [{ blocking: true, criterion: 0, text: reviewed.finding }], summary: "Not yet." });
    }
    world.changed();
    return { run, designation, claims };
  },
  /**
   * The run's leader asks through its own tool (`team_run`) to bring one task into its run, as it read it. It answers
   * what the engine answered: adopted, left for the owner with the reasons, or the refusal with its code.
   */
  "leader-adopts": async ({ by, run, designation, task, claim, request }) => {
    try {
      return await world.call(by, "team_run", { action: "adopt", run, designation, task, revision: world.state.task(task).revision, claim, request });
    } catch (error) {
      const said = String(error?.message ?? error);
      return JSON.parse(said.slice(said.indexOf("{")));
    } finally {
      world.changed();
    }
  },
  /**
   * A run of the whole project whose leader manages review rounds: a leader, a reviewer, and a plan of two tasks,
   * approved, each taken by its worker. The policy holds a task after `rounds` rounds in a row without progress.
   */
  "rounds-begin": async ({ rounds }) => {
    world.claims.setSettings(world.project, { team: "ask" });
    world.trust("mobile", "corroborated");
    const { designation: leader } = await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    await world.claims.designate(world.project, world.keyOf("docs"), ROLE.review);
    world.runs.start(world.project, { goal: "Make signing in simpler.", leader });
    const run = runId();
    await steps["policy-writes"]({ run, change: { reviewRounds: rounds } });
    await world.propose("lead", {
      workstream: { create: { name: "Login fixes", purpose: "Sign-in, sign-up and password reset" } },
      tasks: [
        planTask("form", "Shorten the sign-in form", { acceptance: ["The form asks for the email address and the password, and nothing else.", "Tests cover it."], agent: world.keyOf("auth"), reviewer: world.keyOf("docs") }),
        planTask("reset", "Fix the reset email bug", { acceptance: ["A reset link works for the full 60 minutes in any time zone.", "New tests cover a fresh link and an expired one."], agent: world.keyOf("mobile"), reviewer: world.keyOf("docs") }),
      ],
    });
    const plan = world.plans.waitingFor(run);
    await world.claims.readWaiting(world.plans.named(plan.id));
    world.plans.approve(plan.id, plan.revision);
    await world.settled();
    return { run, leader, claims: { form: await accept("auth", "form"), reset: await accept("mobile", "reset") } };
  },
  /**
   * One review round of a task: its worker proposes with this evidence, and the reviewer gives its verdict. `noted`:
   * what the engine records of the reviewer between two rounds (world.reviewerRound), for the proposal just made.
   * Answers the task as the engine shows it to the page.
   */
  "rounds-round": async ({ key, worker, claim, says, evidence, by, verdict, summary, finding, noted }) => {
    const at = revision(key);
    await world.call(worker, "report_progress", {
      claim,
      proposal: { revision: at, evidence, report: { revision: at, criteria: [0, 1].map((index) => ({ index, status: "met", evidence: evidence.map((_, i) => i) })), summary: says } },
    });
    const task = taskId(key);
    const proposal = world.claims.board().tasks.find((t) => t.id === task).proposal.id;
    if (noted) world.reviewerRound(runId(), { task, proposal, ...noted });
    const { designations } = await world.call(by, "list_tasks");
    const taken = await world.call(by, "review_task", { designation: (designations.find((d) => d.applicableTasks?.includes(task)) ?? designations[0]).id, proposal });
    await world.call(by, "review_task", { review: taken.review, verdict, findings: finding ? [{ blocking: true, criterion: finding.criterion, text: finding.text }] : [], summary });
    world.changed();
    return steps["rounds-task"]({ key });
  },
  /** One of the open run's tasks as the engine shows it to the page: what it is listed for, its marks and its rounds. */
  "rounds-task": ({ key }) => {
    const { listed, needsOwner, reviewRounds, status } = world.claims.runTasks(runId()).find((t) => t.key === key);
    return { task: taskId(key), listed: listed && { reason: listed.reason, last: listed.last }, needsOwner, status, rounds: (reviewRounds ?? []).map((r) => `${r.verdict} ${r.continuity}${r.reason ? ` ${r.reason}` : ""}`) };
  },
  /** The run's leader reads its holds, and asks the arbiter to rule on the first. Answers the hold and the arbitration. */
  "rounds-arbitrate": async ({ leader, arbiter, reason }) => {
    const run = runId();
    const { holds } = await world.call("lead", "team_run", { action: "rounds", run, designation: leader });
    const asked = await world.call("lead", "team_run", { action: "arbitrate", run, designation: leader, task: holds[0].task, hold: holds[0].hold, arbiter, reason });
    world.changed();
    return { hold: holds[0], arbitration: asked.arbitration };
  },
  /** The arbiter reads what it is asked, and rules on each blocking finding of the disputed verdict. */
  "rounds-rule": async ({ by, ruling, evidence, summary }) => {
    const { arbitrations } = await world.call(by, "team_run", { action: "arbitrations" });
    const ruled = await world.call(by, "team_run", {
      action: "rule",
      arbitration: arbitrations[0].arbitration,
      findings: arbitrations[0].disputed.findings.filter((f) => f.blocking).map((f) => ({ finding: f.finding, ruling, ...(ruling === "dismissed" && { evidence }) })),
      summary,
    });
    world.changed();
    return ruled;
  },
  /** The owner names another session to review one of the run's tasks, from another window. */
  "rounds-reviewer": ({ key, reviewer }) => {
    world.runs.setReviewer(taskId(key), reviewer);
    world.changed();
  },
  /** The unattended check as the engine answers the desktop app's owner: what the page's own read is compared with. */
  "overnight-check": async ({ run }) => {
    const check = await world.overnight(run);
    return check && { goesOn: check.goesOn, lines: check.lines.map(({ id, when, part, says, can, keys, session }) => ({ id, when, part, says, can, keys: keys ?? [], session: session ?? null })) };
  },
  /** The owner changes one of a run's tasks after approving it, in Plan: it waits for them until they approve it as it stands. */
  "task-edited": ({ run, key, title }) => {
    const { task } = world.runs.tasks(run).find((t) => t.key === key);
    const { schema: _s, revision: was, createdAt: _c, updatedAt: _u, ...stored } = world.state.task(task);
    world.state.update({ ...stored, title }, was);
    world.changed();
  },
  /** Something changes for a run or its sessions, from elsewhere than the page: what the next check finds. */
  "overnight-change": async ({ run, pause, resume, untold, told, close, open, develops, turns, ends }) => {
    if (pause) world.runs.pause(run);
    if (resume) world.runs.resume(run);
    for (const p of untold ?? []) world.untold(p);
    for (const p of told ?? []) world.untold(p, false);
    for (const p of close ?? []) world.close(p);
    for (const p of open ?? []) world.open(p);
    if (develops !== undefined) world.develops(develops);
    if (turns) {
      const turn = world.db.prepare("INSERT INTO team_turns(message, run, folder, state, reserved_at, handed_at) VALUES (?, ?, ?, 'reserved', ?, ?)");
      for (let n = world.runs.run(run).turnsUsed + 1; n <= turns; n++) turn.run(`turn-${run}-${n}`, run, world.folder, Date.now(), Date.now());
    }
    if (ends) world.runs.stop(run);
    world.changed();
  },
  // ---- one leader, and a conversation for each workstream (threads.cjs) ----
  /** Team on, a leader between two turns, and two workstreams nothing was said in. */
  "threads-begin": async () => {
    await steps["feedback-begin"]();
    for (const name of ["Checkout", "Mobile app"]) world.stream(name);
    world.changed();
  },
  "threads-answer": ({ text }) => {
    world.say("lead", "agent", text);
    world.changed();
  },
  "threads-refuse": ({ on }) => world.refusesReplies("lead", on),
  /** Another window archives a workstream, or restores it. */
  "threads-archive": ({ name, action }) => {
    const { revision, workstreams } = world.streams.snapshot();
    const { id } = workstreams.find((w) => w.name === name);
    world.streams.apply({ action, expectedRevision: revision, workstream: id });
    world.changed();
  },
  /** A run for one workstream that another session leads, while the project keeps its leader ("run-ends" ends it). */
  "threads-other-run": async ({ goal, name }) => {
    const lane = world.streams.snapshot().workstreams.find((w) => w.name === name).id;
    world.runs.start(world.project, { goal, leader: await world.scoped("docs", ROLE.lead, lane) });
    world.changed();
  },
  /** Another window starts a run with the session that leads the project ("run-ends" ends it). */
  "threads-run": async ({ goal }) => {
    const { designations } = await world.call("lead", "list_tasks");
    world.runs.start(world.project, { goal, leader: designations[0].id });
    world.changed();
  },
  "feedback-runs": () => world.runs.list(world.project).length,
  "feedback-claims": async () => {
    const claim = await accept("auth", "reset");
    await world.call("auth", "report_progress", { claim, note: "I can see the wrong expiry in the log." });
    world.changed();
  },
  "feedback-blocks": async () => {
    const claim = world.claims.board().tasks.find((t) => t.id === taskId("reset")).claim.id;
    await world.call("auth", "report_progress", { claim, progress: "blocked", blocker: "I need a mailbox in another time zone to test it." });
    world.changed();
  },
  "feedback-other-leader": async () => {
    await world.claims.designate(world.project, world.keyOf("docs"), ROLE.lead);
    world.changed();
  },
  /** A leader whose agent says it is in a turn, with nothing written for more than three minutes. */
  "feedback-silence": async () => {
    const at = Date.now() - 200_000;
    world.claims.setSettings(world.project, { team: "ask" });
    await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    world.say("lead", "owner", "Please assess the page.", at - 60_000);
    world.step("lead", "Read", { file_path: join(world.folder, "TeamPage.tsx") }, at - 30_000, "text");
    world.step("lead", "Bash", { command: "npm test" }, at);
    world.does("lead", "running", at);
  },
  "team-on": () => world.claims.setSettings(world.project, { team: "ask" }),
  /** The leader's offers go to the sessions it names, which a worker delegation needs (unattended.cjs). */
  "offers-designated": () => world.claims.setSettings(world.project, { offers: "designated" }),
  /** Another task on the board, as from another window (standing.cjs). */
  "task-added": ({ key, title }) => void world.task(key, title),
  // ---- setting Team up from the Team destination (setup.cjs) ----
  /** A second project, with agent claims on Ask, no session and Team off. */
  "second-project": () => {
    world.claims.setSettings(second(), { mode: "ask" });
    world.changed();
  },
  "claims-off": () => {
    world.claims.setSettings(world.project, { mode: "off" });
    world.changed();
  },
  /**
   * Another window sets the first project's agent claims to Allow and a corroborated session claims a task under it,
   * and the page isn't told: it goes on showing what it read before. Answers with the claim.
   */
  "allow-and-claim-unseen": async () => {
    world.claims.setSettings(world.project, { mode: "allow" });
    world.task("stale-room", "Check the stale room");
    return { claim: await world.claim("lead", "stale-room") };
  },
  /** How a claim stands in the ledger. */
  claim: ({ claim }) => ({ ...world.db.prepare("SELECT state, basis FROM work_claims WHERE id = ?").get(claim) }),
  /** A third project as a first launch has it: a registered folder whose settings were never saved, so the board has no row for it. */
  "fresh-project": () => {
    mkdirSync(fresh(), { recursive: true });
    new Projects(world.db).register(fresh());
    world.changed();
  },
  /** Team off in every project, as from Project details in another window. */
  "team-off-everywhere": () => {
    for (const project of [world.project, second(), fresh()]) world.claims.setSettings(project, { team: "off" });
    world.changed();
  },
  /** What the engine has saved for the two projects: the page's own words are never the proof of it. */
  saved: () => ({
    // How many projects have settings saved at all: none on a first launch.
    rows: world.claims.board().projects.length,
    ...Object.fromEntries(
      [
        ["first", world.project],
        ["second", second()],
        ["fresh", fresh()],
      ].map(([name, project]) => {
        const { mode, team, organize, offers, acceptance } = world.claims.settings(project);
        return [name, { project, mode, team, organize, offers, acceptance }];
      }),
    ),
  }),
  /** The leader's own conversation since the run began. */
  talk: () => {
    world.say("lead", "owner", "Please start with the reset bug: it is what people write to us about.");
    world.say("lead", "agent", "Login comes first. The mobile build can go on beside it, because it touches other files.");
    world.changed();
  },
  propose: () =>
    world.propose("lead", {
      workstream: { create: { name: "Login fixes", purpose: "Sign-in, sign-up and password reset" } },
      tasks: [
        planTask("reset", "Fix the reset email bug", {
          objective: "The reset link expires at once for people far from the server's time zone. Find out why, and fix it.",
          acceptance: ["A reset link works for the full 60 minutes in any time zone.", "New tests cover a fresh link and an expired one."],
          agent: world.keyOf("auth"),
          reviewer: world.keyOf("docs"),
        }),
        planTask("stay", "Keep people signed in after an update", {
          acceptance: ["Updating the app signs nobody out.", "Signing out still ends the session at once."],
          dependencies: ["reset"],
          agent: world.keyOf("mobile"),
          reviewer: world.keyOf("docs"),
        }),
        planTask("switch", "Switch the sign-in page over", { dependencies: ["stay"], ownerOnly: true }),
      ],
    }),
  "take-name": () => {
    world.stream("Login fixes");
    world.changed();
  },
  work: async () => {
    await world.claims.designate(world.project, world.keyOf("docs"), ROLE.review);
    const claim = await accept("auth", "reset");
    await world.call("auth", "report_progress", {
      claim,
      note: "The server compares local time with UTC, so a link made west of it is already old.\nI will compare both in UTC, and add a test for each side of the date line.",
      report: { revision: revision("reset"), summary: "Found the cause: local time compared with UTC.", criteria: [{ index: 0, status: "in-progress" }] },
    });
    const evidence = [{ label: "Tests", ref: "reset.test.ts" }];
    await world.call("auth", "report_progress", { claim, proposal: { revision: revision("reset"), evidence, report: report("reset", "Reset email bug fixed. Ready for review.") } });
    await review("reset", "changes-requested", "The fix holds. One test is missing.", [
      { blocking: true, criterion: 1, text: "Nothing tests an expired link. The criterion asks for both." },
    ]);
    // A task the owner changes after approving it, and two sessions that wait on each other.
    const { schema: _s, revision: was, createdAt: _c, updatedAt: _u, ...stored } = world.state.task(taskId("switch"));
    world.state.update({ ...stored, title: "Switch the sign-in page over, in two steps" }, was);
    world.task("camera", "Add the camera package");
    const [a, b] = [await world.claim("mobile", "camera"), await world.claim("docs", "help-pages")];
    await world.call("mobile", "report_progress", {
      claim: a,
      progress: "blocked",
      blocker: "The help pages say which package to use, and they are being moved.",
      blockedOn: "help-pages",
    });
    await world.call("docs", "report_progress", { claim: b, progress: "blocked", blocker: "I need the camera screen to describe it.", blockedOn: "camera" });
    await world.wake();
  },
  fixed: async () => {
    const claim = world.claims.board().tasks.find((t) => t.id === taskId("reset")).claim.id;
    const evidence = [{ label: "Tests", ref: "reset.test.ts" }];
    await world.call("auth", "report_progress", { claim, proposal: { revision: revision("reset"), evidence, report: report("reset", "Added a test for an expired link.") } });
    await review("reset", "approved", "Both criteria hold.", []);
  },
  /** The owner edits the waiting plan in another window. */
  "other-window": () => {
    const { id, revision, proposal } = world.plans.waitingFor(runId());
    world.plans.edit(id, revision, { ...proposal, tasks: proposal.tasks.map((t, i) => (i ? t : { ...t, objective: `${t.objective} Start with the time zones.` })) });
    world.changed();
  },
  "still-waits": () => {
    if (world.plans.waitingFor(runId())?.state !== "proposed") throw Error("The plan of another revision was decided.");
  },
  /** A turn that the worker's session never finished, and a good one after it. */
  interrupted: async () => {
    const at = Date.now();
    await world.turn("auth", at, "interrupted");
    await world.turn("auth", at + 1, "finished", []);
  },
  away: () => world.away(),
  back: () => world.back(),
  /** Everything is paused from another window, while the owner holds a key down in this one. */
  "pause-elsewhere": () => {
    world.runs.pauseAll();
    world.changed();
  },
  "still-paused": () => {
    if (!world.runs.pausedAll().paused) throw Error("A press that began on Pause all resumed everything.");
  },
  /** Pause all, and then Team off in the only project: nothing of Team is left to lift it from. */
  "paused-team-off": () => {
    world.runs.pauseAll();
    world.claims.setSettings(world.project, { team: "off" });
    world.changed();
  },
  resumed: () => {
    if (world.runs.pausedAll().paused) throw Error("Resume all was pressed, and everything is still paused.");
  },
  /** A run led for one workstream, whose leader is gone. The project has a leader of its own. */
  "lane-run": async () => {
    for (const r of world.runs.list(world.project)) if (r.state !== "ended") world.runs.stop(r.id);
    const lane = world.streams.snapshot().workstreams.find((w) => w.name === "Login fixes").id;
    const leader = await world.scoped("lead", ROLE.lead, lane);
    world.runs.start(world.project, { goal: "Tidy the sign-in code.", leader });
    await world.unscoped(leader, lane);
    world.changed();
  },
  /** A plan that waits, in a project where each claim waits for the owner. */
  "rules-plan": async () => {
    world.claims.setSettings(world.project, { mode: "ask", team: "ask" });
    const { designation: leader } = await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    await world.claims.designate(world.project, world.keyOf("docs"), ROLE.review);
    world.runs.start(world.project, { goal: "Make signing in simpler.", leader });
    const task = (key, title, agent, more) => planTask(key, title, { agent: agent && world.keyOf(agent), reviewer: world.keyOf("docs"), ...more });
    await world.propose("lead", {
      workstream: { create: { name: "Login fixes", purpose: "Sign-in, sign-up and password reset" } },
      tasks: [
        task("sessions", "Keep people signed in after an update", "mobile"),
        task("form", "Shorten the sign-in form", "auth"),
        task("reset", "Fix the reset email bug", "auth"),
        task("hint", "Say what makes a strong password", "auth"),
        task("tablet", "Check the tablet layout", "mobile", { dependencies: ["reset"] }),
        task("texts", "Translate the new texts", null),
        task("mail", "Send the reset email in the person's language", "auth", { dependencies: ["reset"] }),
      ],
    });
  },
  /** Approved, its tasks are each somewhere else with the engine, so that every kind of thing it leaves to the owner shows. */
  "rules-run": async () => {
    const plan = world.plans.waitingFor(runId());
    await world.claims.readWaiting(world.plans.named(plan.id));
    world.plans.approve(plan.id, plan.revision);
    await world.settled();
    let at = Date.now();
    // Approved, and it changed a migration: the review doesn't complete it.
    await proposeDone("mobile", "sessions", await accept("mobile", "sessions"), "Sessions are kept in their own table now.");
    await world.turn("mobile", at, "finished", [{ path: "src/session.ts", status: "M" }, { path: "db/migrations/0007_sessions.sql", status: "A" }]);
    await review("sessions", "approved", "Both criteria hold.", []);
    // Sent back twice.
    const form = await accept("auth", "form");
    for (const text of ["The form still asks for the name.", "It asks for the name again after an error."]) {
      await proposeDone("auth", "form", form, "The form asks for two things now.");
      await review("form", "changes-requested", "Not yet.", [{ blocking: true, criterion: 0, text }]);
    }
    // Its session is closed when its turn comes.
    world.close("mobile");
    // Completed by the rule, which starts the two that wait for it. A turn that began before that is recorded later.
    at = Date.now();
    await proposeDone("auth", "reset", await accept("auth", "reset"), "Reset links hold in every time zone.");
    await world.turn("auth", at, "finished", [{ path: "src/reset.ts", status: "M" }]);
    await review("reset", "approved", "Both criteria hold.", []);
    await world.turn("auth", at + 1, "finished", [{ path: "src/mail/links.ts", status: "M" }]);
    const offered = (await world.call("auth", "list_tasks")).tasks.find((t) => t.id === taskId("mail")).offer;
    await world.call("auth", "release_task", { offer: offered.id });
    // Work ready for review, whose wake-up nobody can say arrived.
    await proposeDone("auth", "hint", await accept("auth", "hint"), "The hint is under the field.");
    world.takes("docs", "uncertain");
    await world.housekeeping();
    await world.wake();
  },
  /** Approved, and its worker changed more files that need the owner than a sentence can name. */
  "many-files": async () => {
    const billing = Array.from({ length: 20 }, (_, i) => ({ path: `src/billing/statements/monthly/part-${String(i + 1).padStart(2, "0")}-of-the-statement.ts`, status: "M" }));
    await world.turn("auth", Date.now(), "finished", [...billing, { path: "db/migrations.sql", status: "A" }, { path: "src/billing/old-price.ts", status: "D" }]);
    await review("hint", "approved", "Both criteria hold.", []);
    world.changed();
  },
  "auth-closed": () => world.close("auth"),
  "auth-open": () => world.open("auth"),
  "named-auth": () => {
    const { agent } = world.runs.tasks(runId()).find((t) => t.key === "texts");
    if (agent !== world.keyOf("auth")) throw Error(`The task names ${agent}, not the session the page showed.`);
  },
  /** The run ends with work that waits for the owner, and its leader's next one starts. */
  "next-run": () => {
    const { id, leader } = world.runs.list(world.project).find((r) => r.state !== "ended");
    world.runs.stop(id);
    world.runs.start(world.project, { goal: "Make signing up simpler as well.", leader });
    world.changed();
  },
  /** The change found late in the run before is accepted in another window. */
  "accepted-elsewhere": () => {
    const [, before] = world.runs.list(world.project);
    const { task } = world.runs.tasks(before.id).find((t) => t.key === "reset");
    world.claims.clearMark(task, world.claims.runTasks(before.id).find((t) => t.task === task).mark, "late-change");
    world.changed();
  },
  "held-by-billing": async () => {
    world.refuses("codex", "Subscription Only is on, and nothing says that Codex's plan has room left.");
    await world.wake();
  },
  /** A run led for one workstream, which the owner then hides from agents. */
  "hidden-run": async () => {
    world.refuses("codex", null);
    world.runs.stop(runId());
    const lane = world.streams.snapshot().workstreams.find((w) => w.name === "Login fixes").id;
    world.runs.start(world.project, { goal: "Tidy the sign-in code.", leader: await world.scoped("lead", ROLE.lead, lane) });
    world.plans.describeWorkstream(lane, { hideFromAgents: true });
    world.changed();
  },
  /** Its leader is asked for a plan twice, and ends both turns without one. */
  "no-plan": async () => {
    await world.idle("lead");
    await world.idle("lead");
    world.changed();
  },
  /** It writes one after all. Then one session never answers its offer, one stops in the middle, and one never reviews. */
  stopped: async () => {
    world.open("mobile");
    // The run is led for this workstream, and its reviewer's role is for the whole project: that doesn't reach its tasks.
    const lane = world.streams.snapshot().workstreams.find((w) => w.name === "Login fixes").id;
    const task = (key, title, agent) => planTask(key, title, { agent: world.keyOf(agent), reviewer: world.keyOf("docs") });
    await world.propose("lead", {
      workstream: { existing: lane },
      tasks: [
        task("errors", "Say what went wrong when signing in fails", "auth"),
        task("strings", "Move the sign-in texts to one file", "mobile"),
        task("buttons", "Use one button on every sign-in page", "mobile"),
      ],
    });
    const plan = world.plans.waitingFor(runId());
    await world.claims.readWaiting(world.plans.named(plan.id));
    world.plans.approve(plan.id, plan.revision);
    await world.settled();
    await proposeDone("auth", "errors", await accept("auth", "errors"), "Each way it can fail has its own sentence.");
    await accept("mobile", "strings");
    for (let i = 0; i < 2; i++) {
      await world.wake();
      await world.idle("mobile");
    }
    world.changed();
  },
  /** The reviewer's wake-up goes out, and it ends two turns without a verdict. */
  unreviewed: async () => {
    world.takes("docs", "queued");
    for (let i = 0; i < 2; i++) {
      await world.wake();
      await world.idle("docs");
    }
    world.changed();
  },
  /** The review comes and asks for a change, while another session is in a turn in the worker's folder. */
  "folder-busy": async () => {
    await world.turn("mobile", Date.now(), null);
    await review("errors", "changes-requested", "One case is missing.", [{ blocking: true, criterion: 0, text: "Nothing is said when the server can't be reached." }]);
    await world.wake();
  },
  /** A worker reports what it is blocked on. Then nobody leads the run any more, so only the owner can answer it. */
  blocked: async () => {
    const claim = world.claims.board().tasks.find((t) => t.id === taskId("strings")).claim.id;
    await world.call("mobile", "report_progress", { claim, progress: "blocked", blocker: "Two texts say the opposite of each other. Which one is right?" });
    world.changed();
  },
  "blocked-alone": async () => {
    const lane = world.streams.snapshot().workstreams.find((w) => w.name === "Login fixes").id;
    await world.unscoped(world.runs.list(world.project).find((r) => r.state !== "ended").leader, lane);
    await world.settled();
    world.changed();
  },
  /** The owner suspends the workstream's roles, in its details: every task delegated to it stops there. */
  suspended: async () => {
    const lane = world.streams.snapshot().workstreams.find((w) => w.name === "Login fixes").id;
    await world.claims.applyScope(world.claims.previewScope({ kind: "suspend", project: world.project, scope: lane }).token);
    await world.settled();
    world.changed();
  },
  /** The owner cancels one task and moves another out of the project, in Plan. Each keeps the run open. */
  aside: () => {
    for (const [key, change] of [
      ["tablet", { status: "cancelled" }],
      ["texts", { project: null }],
    ]) {
      const { schema: _s, revision: was, createdAt: _c, updatedAt: _u, ...stored } = world.state.task(taskId(key));
      world.state.update({ ...stored, ...change }, was);
    }
    world.changed();
  },
  /** The leader's agent has no session listed now, and billing would refuse its deliveries. */
  "billing-first": () => {
    world.close("lead");
    world.close("docs");
    world.refuses("claude", "Subscription Only is on, and nothing says that Claude Code's plan has room left.");
  },
  "messaging-off": async () => {
    world.messaging(false);
    await world.wake();
  },
  "leader-gone": () => world.claims.removeDesignation(world.runs.list(world.project)[0].leader),
  // ---- the Team room (room.cjs) ----
  /** With no run open, the leader answers what the owner wrote to it. */
  "leader-answers": () => {
    world.say("lead", "agent", "The reset link, because people write to us about it. I would start there.");
    world.changed();
  },
  /** A long conversation: what a leader and the owner say over a morning. */
  "long-talk": () => {
    for (let i = 1; i <= 24; i++) {
      world.say("lead", "owner", `Question ${i}: how far is the reset work, and is anything waiting for me?`);
      world.say("lead", "agent", `Answer ${i}: the reset fix is in review, and the sign-in task waits for it. Nothing is waiting for you.`);
    }
    world.changed();
  },
  "more-talk": () => {
    world.say("lead", "agent", `Line ${++more} since then: still nothing waits for you.`);
    world.changed();
  },
  /** Two reports in a row from one session about one task: the feed folds the first under the second. */
  "progress-twice": async () => {
    const claim = world.claims.board().tasks.find((t) => t.id === taskId("reset")).claim.id;
    await world.call("auth", "report_progress", {
      claim,
      note: "The reviewer is right: nothing tests an expired link.\nI wrote that test, and it passes.\nThe third thing: nothing tests a link that is used twice.",
      report: {
        revision: revision("reset"),
        summary: "Added the test for an expired link.",
        criteria: [{ index: 1, status: "in-progress" }],
        next: "Add the test for a link used twice.",
      },
    });
    await world.call("auth", "report_progress", {
      claim,
      note: "Both tests are in. I am running the whole suite once more.",
      report: { revision: revision("reset"), summary: "Both tests are in.", criteria: [{ index: 1, status: "in-progress" }] },
    });
    world.changed();
  },
  /** Somebody else writes into the leader's conversation the words the owner is about to write from the room. */
  "said-before": () => {
    world.say("docs", "owner", "Please go ahead");
    world.changed();
  },
  /** The leader's client refuses what the owner writes to it from the app, and takes it again. */
  "refuse-replies": () => world.refusesReplies("docs", true),
  "take-replies": () => world.refusesReplies("docs", false),
  /** The owner appoints the first leader again, from another window. */
  "lead-again": async () => {
    await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
    world.changed();
  },
  /** Another run becomes the project's run, under the session that leads now, while the owner holds a key down in the room. */
  "run-under-press": async () => {
    const { designations } = await world.call("lead", "list_tasks");
    for (const { id } of designations) {
      try {
        world.runs.start(world.project, { goal: "Make signing up simpler as well.", leader: id });
        world.changed();
        return;
      } catch {}
    }
    throw Error("No designation of the leading session can lead a run.");
  },
  /** A run begins in another window, under the session that leads the project now, while the owner holds a key down in the room. */
  "run-begins": async () => {
    const { designations } = await world.call("docs", "list_tasks");
    for (const { id } of designations) {
      try {
        world.runs.start(world.project, { goal: "Tidy the help pages.", leader: id });
        world.changed();
        return;
      } catch {}
    }
    throw Error("No designation of the leading session can lead a run.");
  },
  /** The open run ends in another window. Its leader goes on leading the project. */
  "run-ends": () => {
    world.runs.stop(world.runs.list(world.project).find((r) => r.state !== "ended").id);
    world.changed();
  },
  "messaging-on": () => world.messaging(true),
  "close-leader": () => world.close("docs"),
  "short-closed": () => world.close("lead"),
  "open-leader": () => world.open("docs"),
  "after-run": () => {
    world.say("docs", "agent", "Nothing more is running. Tell me when you want the next run.");
    world.changed();
  },
  /** A run that was open when its ledger was upgraded: its leader has the role from before Team. */
  "earlier-run": async () => {
    const { designation } = await world.claims.designate(world.project, world.keyOf("auth"), ROLE.earlierLead);
    world.earlierRun(designation, "Bring the old records in without losing any.");
  },
};

/**
 * For the demo alone (demo.mjs): the private engines and the steps above, with the engine a step acts on chosen by
 * the demo, which keeps one for each of its scenes. Null in every other use of this file.
 */
export const demo = DEMO
  ? {
      dir,
      steps,
      openWorld,
      ROLE,
      planTask,
      /** The engine the steps act on now. */
      world: () => world,
      /** The steps act on this engine from here on. */
      use: (one) => void (world = one),
      /** An engine that was stopped is no longer one to stop at the end. */
      forget: (one) => void worlds.splice(worlds.indexOf(one), 1),
      /** Every engine stops, and the temporary folder goes. */
      async stop() {
        for (const each of worlds.splice(0)) await each.stop();
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      },
    }
  : null;

let code = 0;
if (!DEMO)
try {
  const child = spawn(electron, [resolve(import.meta.dirname, args.only === "room" ? "room.cjs" : args.only === "setup" ? "setup.cjs" : "window.cjs")], {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    // The desktop rehearsal shows its window: it is pressed with the real pointer.
    windowsHide: args.room !== "desktop",
    env: {
      ...process.env,
      TEAM_PREVIEW_PROFILE: join(dir, "profile"),
      TEAM_PREVIEW_OUT: resolve(args.out),
      TEAM_PREVIEW_HOME: home,
      TEAM_PREVIEW_TEMP: dir,
      TEAM_PREVIEW_ONLY: args.only,
      TEAM_PREVIEW_AGAINST: args.against ? "1" : "",
      TEAM_PREVIEW_STATES: args.states ?? "",
      TEAM_PREVIEW_ROOM: args.room,
      TEAM_PREVIEW_THEMES: args.themes,
      TEAM_PREVIEW_PICTURES: args.pictures ? "1" : "",
    },
  });
  child.on("message", async ({ id, world: open, step, ...more }) => {
    try {
      // A step is given whatever else was sent with its name (the claim to look up, say).
      const answer = open ? await openWorld(open) : await steps[step](more);
      child.send({ id, answer: answer ?? null });
    } catch (error) {
      child.send({ id, error: String(error?.stack ?? error) });
    }
  });
  // The desktop rehearsal presses at a person's pace through several window sizes.
  const killed = setTimeout(() => child.kill(), args.room === "desktop" ? 1_800_000 : 540_000);
  code = await new Promise((r) => child.on("close", r));
  clearTimeout(killed);
  if (code !== 0) throw Error(`The preview window failed (${code}).`);
} finally {
  for (const each of worlds) await each.stop();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
if (!DEMO) process.exit(code ? 1 : 0);
