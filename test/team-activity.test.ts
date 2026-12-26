// What the Team room says after the owner writes to the leader (web/src/team-activity.ts; docs/team.md, "What the
// leader is doing and who has work"): how the message stands, what was last seen of the leader, and who has work. The
// rules by themselves, and then against the engine's own routes with made-up sessions (test/team-page-world.ts): a
// leader in a long turn, a message its client holds until that turn ends, and a run from its goal to its tasks.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { api, type ConversationItem } from "../web/src/api.ts";
import {
  activityLine,
  alreadyAsked,
  assignments,
  deliveryOf,
  elapsed,
  goalFrom,
  lastSeen,
  QUIET_AFTER_MS,
  type SeenActivity,
} from "../web/src/team-activity.ts";
import { composeTeam } from "../web/src/team-compose.ts";
import type { TeamAction, TeamPageData } from "../web/src/team-contract.ts";
import { feed, NO_FILTER, roster, type SentMessage } from "../web/src/team-room.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { act, loadTeam } from "../web/src/team-source.ts";
import { clock, sessionName, taskState } from "../web/src/team-view.ts";
import { type Player, planTask, ROLE, teamWorld, type TeamWorld } from "./team-page-world.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const LEAD = "claude:sample-lead";
const DOCS = "claude:sample-docs";
const T = Date.UTC(2026, 11, 23, 15, 0, 0);

const call = (id: string, name: string, input: object, at: number | undefined = T): ConversationItem =>
  ({ id, role: "assistant", at, tool: { name, input: JSON.stringify(input) } }) as ConversationItem;
const result = (id: string, text: string, at: number | undefined = T): ConversationItem => ({ id, role: "tool", at, text }) as ConversationItem;
const line = (id: string, role: "user" | "assistant", text: string, at: number | undefined = T): ConversationItem =>
  ({ id, role, at, text }) as ConversationItem;

/** The sample with no run, its leader as given, and what was last seen of it. */
const quiet = (state: "running" | "idle" | "waiting", working: boolean, seen: Partial<SeenActivity> | null = null): TeamPageData => {
  const base = teamSample("no-run");
  return {
    ...base,
    conversation: [],
    sessions: base.sessions.map((s) => (s.session === LEAD ? { ...s, state, working } : s)),
    seen: seen && { session: LEAD, at: T, now: null, was: "Wrote a message", after: null, ...seen },
  };
};
const message = (state: SentMessage["state"], more: Partial<SentMessage> = {}): SentMessage => ({
  id: "m1",
  session: LEAD,
  text: "Please assess the page.",
  at: T,
  state,
  ...more,
});

// ---- what was last seen ----

test("the last activity is the newest line with a time, in the page's words: never a command, its output or the agent's own text", () => {
  const secret = "npm test -- --token=not-for-the-page";
  const items = [
    line("u1", "user", "Assess the page."),
    call("a1", "Read", { file_path: "C:/Example/my-app/web/TeamPage.tsx" }, T + 1000),
    result("r1", "file text", T + 2000),
    call("a2", "Bash", { command: secret }, T + 3000),
  ];
  const seen = lastSeen(items, LEAD)!;
  assert.deepEqual(seen, { session: LEAD, at: T + 3000, now: "Running tests", was: "Started running tests", after: `talk:${LEAD}:u1` });
  assert.doesNotMatch(JSON.stringify(seen), /token|npm/);
  // Its result is there: it ran, and is no longer what the session is on.
  const ended = lastSeen([...items, result("r2", "4 passed, output of the run", T + 9000)], LEAD)!;
  assert.deepEqual([ended.at, ended.now, ended.was], [T + 9000, null, "Ran tests"]);
  assert.doesNotMatch(JSON.stringify(ended), /passed|output/);
  // What the agent wrote is told as that it wrote. "I am going to run the tests" is no test run.
  const said = lastSeen([...items.slice(0, 1), line("a3", "assistant", "I am going to run the tests now.", T + 4000)], LEAD)!;
  assert.deepEqual([said.now, said.was], [null, "Wrote a message"]);
});

test("a log that never records results shows no step as going on, and one without times shows nothing", () => {
  const seen = lastSeen([line("u1", "user", "Go."), call("a1", "Bash", { command: "npm test" }, T + 1000)], LEAD)!;
  assert.deepEqual([seen.now, seen.was], [null, "Started running tests"]);
  assert.equal(lastSeen([], LEAD), null);
  const untimed = { ...line("u1", "user", "Go."), at: undefined };
  assert.equal(lastSeen([untimed], LEAD), null);
});

test("an age is one whole unit, and is never below nothing", () => {
  assert.deepEqual([-5000, 0, 18_400, 60_000, 185_000, 7_200_000, 4 * 86_400_000].map(elapsed), ["0s", "0s", "18s", "1m", "3m", "2h", "4d"]);
});

test("the leader's line says only what its evidence allows: the step while it is fresh, the time of the last line once it isn't", () => {
  const onTests = { at: T, now: "Running tests", was: "Started running tests" };
  const at = (data: TeamPageData, now: number, current = true) => {
    const a = activityLine(data, [], now, current)!;
    return [a.state, ...a.seen];
  };
  assert.deepEqual(at(quiet("running", true, onTests), T + 18_000), ["Working", "Last activity 18s ago", "Running tests"]);
  // Three minutes of silence: when it was last seen, that nothing followed, and no word of a failure or of an end.
  const silent = at(quiet("running", false, onTests), T + 180_000);
  assert.deepEqual(silent, ["Not known whether it is still working", `Last activity 3m ago, at ${clock(T)}`, "Started running tests", "Nothing seen since"]);
  assert.doesNotMatch(silent.join(" "), /fail|stuck|stop|done|finish/i);
  // One that its agent still says works, with an old log.
  assert.deepEqual(at(quiet("running", true, onTests), T + QUIET_AFTER_MS).slice(-2), ["Started running tests", "Nothing seen since"]);
  // Only its presence is known.
  assert.deepEqual(at(quiet("running", true), T), ["Working", "No activity details available"]);
  assert.deepEqual(at(quiet("idle", false, { was: "Wrote a message" }), T + 5000), ["Not in a turn", "Last activity 5s ago", "Wrote a message"]);
  assert.equal(at(quiet("waiting", false), T)[0], "Waits for your answer in its own conversation");
  // The page's data isn't current: nothing is said of now.
  assert.deepEqual(at(quiet("running", true, onTests), T + 18_000, false), ["Not updated", "Last activity 18s ago", "Started running tests"]);
  assert.equal(activityLine({ ...quiet("idle", false), leader: null }, [], T), null);
});

test("what was seen of one leader is never shown as another's", () => {
  const data = quiet("running", true, { was: "Ran tests" });
  const other = { ...data, leader: { ...data.leader!, session: DOCS } };
  const a = activityLine(other, [], T)!;
  assert.deepEqual([a.session, a.seen], [DOCS, ["No activity details available"]]);
});

test("an activity is tied to a message only where the session's log shows it after that message", () => {
  const own = "Session activity, not tied to a message of yours";
  const seen = { after: `talk:${LEAD}:u1` };
  assert.equal(activityLine(quiet("running", true, seen), [], T)!.about, own);
  // Held by its client: what is seen is the work it was on before.
  for (const state of ["sending", "waiting", "taken"] as const)
    assert.equal(
      activityLine(quiet("running", true, seen), [message(state)], T)!.about,
      `Not about your message from ${clock(T)}: that one hasn't reached it yet`,
    );
  // In the log, and the newest thing said to it.
  const arrived = {
    ...quiet("running", true, seen),
    conversation: [{ id: `talk:${LEAD}:u1`, at: T + 1, kind: "to-leader" as const, session: LEAD, text: "Please assess the page." }],
  };
  assert.equal(activityLine(arrived as TeamPageData, [message("started")], T)!.about, `Since your message from ${clock(T)} reached it`);
  // Somebody else wrote to it afterwards: no longer that message's.
  assert.equal(activityLine({ ...arrived, seen: { ...arrived.seen!, after: `talk:${LEAD}:u2` } } as TeamPageData, [message("started")], T)!.about, own);
});

// ---- how a message stands ----

test("queued isn't delivered, delivered isn't answered, and a message that wasn't delivered has its own words", () => {
  const data = quiet("running", true);
  assert.deepEqual(deliveryOf(data, message("taken"), true), { text: "Queued. It goes in when Claude Code's current turn ends.", tone: "info", since: T });
  assert.equal(deliveryOf(data, message("waiting"), true)!.since, T);
  // An older one that is still queued says so as well.
  assert.match(deliveryOf(data, message("taken"), false)!.text, /^Queued\./);
  assert.deepEqual(deliveryOf(data, message("started"), true), { text: "Delivered. Claude Code hasn't written anything since.", tone: "info", since: null });
  assert.equal(deliveryOf(data, message("started"), false), null);
  const answered = { ...data, conversation: [{ id: "a", at: T + 5, kind: "leader-said" as const, session: LEAD, text: "I will." }] } as unknown as TeamPageData;
  assert.equal(deliveryOf(answered, message("started"), true), null);
  for (const state of ["failed", "refused", "unknown"] as const) assert.equal(deliveryOf(data, message(state), true), null, state);
});

// ---- who has work ----

test("with no run open nobody has work from the team, however many work in the project", () => {
  const data = quiet("running", true);
  const busy = { ...data, sessions: data.sessions.map((s) => ({ ...s, state: "running" as const, working: true })) };
  assert.deepEqual(
    [assignments(busy, [message("started")]).run, assignments(busy, [message("started")]).says, assignments(busy, [message("started")]).open],
    ["No Team run", "No Team assignments for this message", []],
  );
  // Nothing was written, or nothing since a run ended: nothing is said of a message. One that never went out is none.
  const ended = { ...busy, run: { ...teamSample("ended").run!, endedAt: T + 60_000 } };
  assert.equal(assignments(ended, [message("started")]).says, "No Team assignments");
  assert.equal(assignments(ended, [message("started", { at: T + 61_000 })]).says, "No Team assignments for this message");
  assert.equal(assignments(busy, [message("failed")]).says, "No Team assignments");
  assert.equal(assignments(busy, []).says, "No Team assignments");
});

test("a waiting plan assigns nobody, and an approved one shows who has what, with those that need somebody first", () => {
  const plan = assignments({ ...teamSample("run"), tasks: [] }, []);
  assert.deepEqual([plan.says, plan.open, plan.decision?.plan], ["Awaiting your approval of the plan. Nobody is assigned before it", [], true]);
  const running = { ...teamSample("run"), card: null };
  const work = assignments(running, []);
  const mine = running.tasks.filter((t) => !t.moved && t.column !== "cancelled");
  assert.equal(work.open.length, mine.filter((t) => t.column !== "done").length);
  assert.match(work.says, /1 complete$/);
  const [first] = work.open;
  assert.equal(running.tasks.find((t) => t.id === first.task)?.column, "blocked");
  assert.ok(first.said, "a blocked task gives its session's own reason");
  // A plan that waits beside tasks people have already (the engine approves one plan a run, so only made-up data has
  // this now): their work is still said, and the plan beside it.
  const later = assignments(teamSample("run"), []);
  assert.deepEqual([later.says, later.open], [work.says, work.open]);
  assert.match(later.why ?? "", /^Another plan waits for your approval\./);
  assert.doesNotMatch(`${later.says} ${later.why}`, /Nobody is assigned/);
});

test("a claimed task is worked on only once its session reported on it", () => {
  const data = { ...teamSample("run"), card: null, moreUpdates: 0 };
  const task = data.tasks.find((t) => t.column === "in_progress" && t.holder)!;
  const without = {
    ...data,
    conversation: data.conversation.filter((e) => !(e.kind === "update" && e.task === task.id)),
    tasks: data.tasks.map((t) => (t.id === task.id ? { ...t, proposal: null, criteria: t.criteria.map((c) => ({ ...c, worker: null })) } : t)),
  };
  const claimed = without.tasks.find((t) => t.id === task.id)!;
  assert.equal(taskState(without, claimed).label, "Claimed");
  const says = (d: TeamPageData) => JSON.stringify(roster(d));
  assert.ok(says(without).includes(`Claimed “${task.title}”`) && !says(without).includes(`Working on “${task.title}”`));
  // Not every update of the run was read: one may be among the others.
  assert.notEqual(taskState({ ...without, moreUpdates: 3 }, claimed).label, "Claimed");
});

// ---- from a message to a run ----

test("a goal taken from a message keeps what was typed there, and a second press doesn't take that for the owner's", () => {
  const first = goalFrom("message", "Assess the page.", "Ship the importer.", undefined);
  assert.deepEqual(first, { kind: "message", text: "Assess the page.", before: "Ship the importer." });
  assert.equal(goalFrom("message", "Another one.", first.text, first).before, "Ship the importer.");
  assert.equal(goalFrom("draft", "Assess the page.", "", undefined).before, null);
  assert.equal(goalFrom("draft", "Assess the page.", "Assess the page.", undefined).before, null);
});

test("a goal the leader was already asked for is found by its words or by where it came from, unless it never went out", () => {
  const sent = [message("started")];
  assert.equal(alreadyAsked("Please assess the page.", undefined, sent)?.id, "m1");
  assert.equal(alreadyAsked("Assess it in depth.", undefined, sent), null);
  assert.equal(alreadyAsked("Assess it in depth.", { kind: "message", text: "Please assess the page.", before: null }, sent)?.id, "m1");
  assert.equal(alreadyAsked("", { kind: "message", text: "Please assess the page.", before: null }, sent), null);
  for (const state of ["failed", "refused"] as const) assert.equal(alreadyAsked("Please assess the page.", undefined, [message(state)]), null, state);
});

// ---- against the engine ----

const root = mkdtempSync(join(tmpdir(), "ac-team-activity-"));
const real = globalThis.fetch;
const kept = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
/** Every world that was opened. They are stopped here, so one whose test failed keeps nothing waiting. */
const worlds: TeamWorld[] = [];
after(async () => {
  for (const world of worlds) await world.stop();
  globalThis.fetch = real;
  if (kept) Object.defineProperty(globalThis, "localStorage", kept);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** A private world whose sessions take what the owner writes, with the page's own requests going to it. */
async function opened(name: string) {
  const port = await freePort();
  const world = teamWorld(mkdtempSync(join(root, `${name}-`)), {
    port,
    webDir: join(root, "no-web"),
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
    replies: true,
  });
  worlds.push(world);
  await world.ready();
  const base = `http://127.0.0.1:${port}`;
  const posts: string[] = [];
  globalThis.fetch = (input, init = {}) => {
    assert.ok(String(input).startsWith("/api/"), `the page asks only its own engine: ${input}`);
    const method = init.method ?? "GET";
    if (method !== "GET") posts.push(`${method} ${input}`);
    return real(base + String(input), wb({ ...init, headers: { ...(init.headers as Record<string, string>), ...(method === "POST" && { origin: base }) } }));
  };
  const page = async (): Promise<TeamPageData> => {
    const load = await loadTeam(world.project, undefined, "");
    assert.equal(load.state, "ready");
    return composeTeam((load as Extract<typeof load, { state: "ready" }>).answers, {
      project: world.project,
      // As the workbench tells it (web/src/Workbench.tsx): working is running with a sign of it no older than two minutes.
      sessions: (await api.sessions()).map((s) => ({
        key: s.key,
        agent: s.agent,
        title: s.title,
        state: s.state,
        working: s.state === "running" && (s.executionUntil ?? 0) > Date.now(),
      })),
      placed: new Map(world.streams.snapshot().tasks.map((t) => [t.task, t.workstream])),
      requests: [],
      agentName: (id) => ({ claude: "Claude Code", codex: "Codex" })[id] ?? id,
    });
  };
  const press = async (action: TeamAction) => assert.deepEqual(await act(action, ""), { ok: true });
  /** The owner writes to a session from the page, and the page keeps how it stands, as the engine answers it. */
  const write = async (p: Player, text: string): Promise<SentMessage> => {
    const at = Date.now();
    const { id } = await api.reply(world.keyOf(p), text);
    return stands({ id, session: world.keyOf(p), text, at, state: "waiting" });
  };
  const stands = async (m: SentMessage): Promise<SentMessage> => {
    const { state, reason } = await api.replyStatus(m.session, m.id);
    return { ...m, state, ...(reason && { reason }) };
  };
  world.claims.setSettings(world.project, { mode: "ask", team: "ask" });
  await world.claims.designate(world.project, world.keyOf("lead"), ROLE.lead);
  posts.length = 0;
  return { world, posts, page, press, write, stands };
}

test("two sessions that work by themselves with no run are never shown with work from the owner's message, before or after it arrives", async () => {
  const { world, posts, page, write } = await opened("independent");
  world.does("auth", "running");
  world.does("mobile", "running");
  const m = await write("lead", "Please write a detailed assessment of the page.");
  assert.equal(m.state, "started");
  world.say("lead", "agent", "I will open the page and test each part.");
  world.changed();
  const data = await page();
  assert.equal(data.sessions.filter((s) => s.working && s.session !== world.keyOf("lead")).length, 2);
  const work = assignments(data, [m]);
  assert.deepEqual([work.run, work.says, work.open, data.tasks], ["No Team run", "No Team assignments for this message", [], []]);
  // The leader wrote, so the message is delivered and that is all: writing about a test is no test seen.
  assert.deepEqual([data.seen?.was, data.seen?.now], ["Wrote a message", null]);
  assert.equal(posts.length, 1, "one message is one request");
});

test("a message behind an earlier turn stays queued beside what the leader was doing already, and arrives once, with no task made", async () => {
  const { world, posts, page, write, stands } = await opened("queued");
  world.does("lead", "running");
  world.say("lead", "owner", "Tidy the help pages.", Date.now() - 60_000);
  world.step("lead", "Bash", { command: "npm run lint" }, Date.now() - 40_000, "clean");
  world.step("lead", "Bash", { command: "npm test" }, Date.now() - 18_000);
  world.holdsReplies("lead", true);
  let m = await write("lead", "Please assess the page.");
  for (let i = 0; i < 3; i++) m = await stands(m);
  assert.equal(m.state, "taken");
  let data = await page();
  const queued = feed(data, NO_FILTER, [m]).find((i) => i.kind === "owner" && i.sent?.id === m.id);
  assert.ok(queued?.kind === "owner" && queued.to === world.keyOf("lead"), "it is in the feed, with whom it was written to");
  assert.match(deliveryOf(data, m, true)!.text, /^Queued\./);
  const doing = activityLine(data, [m], Date.now())!;
  assert.deepEqual([doing.state, doing.seen.at(-1)], ["Working", "Running tests"]);
  assert.match(doing.about, /hasn't reached it yet$/);
  assert.deepEqual([data.run, data.tasks, assignments(data, [m]).open], [null, [], []]);

  // The turn ends, and the client lets it in: the same message, once.
  world.holdsReplies("lead", false);
  m = await stands(m);
  data = await page();
  assert.equal(m.state, "started");
  assert.match(deliveryOf(data, m, true)!.text, /^Delivered\. .* hasn't written anything since\.$/);
  assert.match(activityLine(data, [m], Date.now())!.about, /^Since your message from /);
  assert.equal(feed(data, NO_FILTER, [m]).filter((i) => i.kind === "owner" && i.text === m.text).length, 1);
  assert.deepEqual(assignments(data, [m]).says, "No Team assignments for this message");
  assert.equal(posts.length, 1, "nothing was sent again");
});

test("a long turn's line changes in place, and three minutes of silence are told as the time since the last line", async () => {
  const { world, page } = await opened("silence");
  const now = Date.now();
  world.say("lead", "owner", "Assess the page.", now - 400_000);
  world.step("lead", "Read", { file_path: join(world.folder, "TeamPage.tsx") }, now - 390_000, "text");
  world.does("lead", "running", now - 390_000);
  const before = feed(await page()).length;
  assert.equal((await page()).seen?.was, "Read TeamPage.tsx");
  world.step("lead", "Bash", { command: "npm test" }, now - 185_000);
  world.does("lead", "running", now - 185_000);
  const data = await page();
  assert.equal(feed(data).length, before, "a step adds nothing to the conversation");
  const doing = activityLine(data, [], now)!;
  assert.equal(doing.state, "Not known whether it is still working");
  assert.deepEqual(doing.seen, [`Last activity 3m ago, at ${clock(now - 185_000)}`, "Started running tests", "Nothing seen since"]);
});

test("another leader takes the first one's activity off the line, and leaves the earlier message with whom it was written to", async () => {
  const { world, page, write } = await opened("switch");
  const m = await write("lead", "Please assess the page.");
  world.step("lead", "Bash", { command: "npm test" });
  world.changed();
  assert.equal((await page()).seen?.session, world.keyOf("lead"));
  await world.claims.designate(world.project, world.keyOf("docs"), ROLE.lead);
  const data = await page();
  assert.equal(data.leader?.session, world.keyOf("docs"));
  assert.deepEqual(activityLine(data, [m], Date.now())!.seen, ["No activity details available"]);
  const line = feed(data, NO_FILTER, [m]).find((i) => i.kind === "owner" && i.text === m.text);
  assert.ok(line?.kind === "owner" && line.to === world.keyOf("lead"));
  assert.equal(sessionName(data, line.to!), "Claude Code · Lead the login work");
});

test("a run started from the goal gives nobody work until its plan is approved, and then each task says how it stands and why it doesn't move", async () => {
  const { world, page, press } = await opened("run");
  let data = await page();
  await press({
    to: "runs",
    change: { action: "start", project: world.project, goal: "Assess the page.", leader: data.leader!.designation, turnLimit: 12 },
  } as TeamAction);
  data = await page();
  assert.equal(assignments(data, []).says, "Planning. Nobody is assigned until you approve a plan");

  await world.propose("lead", {
    workstream: { create: { name: "Assessment", purpose: "What the page does well and doesn't" } },
    tasks: [
      planTask("read", "Read the page", { agent: world.keyOf("auth"), reviewer: world.keyOf("docs") }),
      planTask("test", "Test the page", { agent: world.keyOf("mobile"), reviewer: world.keyOf("docs"), dependencies: ["read"] }),
    ],
  });
  data = await page();
  const waits = assignments(data, []);
  assert.deepEqual([waits.says, waits.open, waits.decision?.plan], ["Awaiting your approval of the plan. Nobody is assigned before it", [], true]);

  await press({ to: "plans", change: { action: "approve", plan: data.card!.plan.id, revision: data.card!.plan.revision } } as TeamAction);
  data = await page();
  const by = (d: TeamPageData, title: string) => assignments(d, []).open.find((a) => a.title === title)!;
  assert.equal(assignments(data, []).open.length, 2);
  assert.ok(["Offered", "Ready"].includes(by(data, "Read the page").state), by(data, "Read the page").state);
  const id = by(data, "Read the page").task;

  const { offer } = (await world.call("auth", "list_tasks")).tasks.find((t: { id: string }) => t.id === id);
  const taken = await world.call("auth", "claim_task", { task: id, offer: offer.id });
  data = await page();
  assert.equal(by(data, "Read the page").state, "Claimed");
  assert.equal(by(data, "Read the page").session, world.keyOf("auth"));

  await world.call("auth", "report_progress", { claim: taken.claim, note: "Halfway through the page." });
  data = await page();
  assert.equal(by(data, "Read the page").state, "Working");

  await world.call("auth", "report_progress", { claim: taken.claim, progress: "blocked", blocker: "I need the sample data to go on." });
  data = await page();
  const stuck = assignments(data, []).open[0];
  assert.deepEqual([stuck.title, stuck.said], ["Read the page", "I need the sample data to go on."]);
});
