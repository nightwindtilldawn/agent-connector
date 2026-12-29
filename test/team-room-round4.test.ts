// What the fourth independent review of the Team room found (docs/team.md, "The Team room"), and the two places it is
// put right in.
//
// The finding: how current the room is was kept by the drawn page. The owner chose another leader, looked at another
// project while that change was on its way, and came back: the page that was drawn then began as current, read who led
// before, and Enter and "Send again" wrote to the session that led before.
//
// 1. The page. What outlasts a drawing of the room is the window's (web/src/team-window.ts): the changes on their way,
//    what was read since, the one change under way and why one wasn't made, a workstream being created. The tests play
//    the room as web/src/TeamPage.tsx keeps it, with the page's own modules against a real engine on a private
//    in-memory ledger: a drawing is `room.open()`, its reads are `loadTeam` told to it, what it shows is `composeTeam`,
//    Enter is `outgoing(recipient(...))` into the store of what was sent, and "Send again" is `sendAgain`.
// 2. The engine. Every message the room sends says as what its session is written to, and the engine refuses it when
//    that isn't so (test/team-reply-leading.test.ts has the route by itself). Here a room that is behind without
//    knowing it (another window changed the leader) writes, and the refusal is what the owner sees.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { api } from "../web/src/api.ts";
import { composeTeam, type TeamContext } from "../web/src/team-compose.ts";
import type { TeamAction, TeamPageData } from "../web/src/team-contract.ts";
import {
  CURRENT,
  currencyStep,
  freshOf,
  leaderOptions,
  NOT_CURRENT,
  NOT_MAKING,
  NOTHING_READ,
  outgoing,
  READING_WHY,
  recipient,
  type SentMessage,
  sendAgain,
  sentNote,
} from "../web/src/team-room.ts";
import { IDLE, STILL_SENDING } from "../web/src/team-sending.ts";
import { sentStore } from "../web/src/team-sent.ts";
import { act, loadTeam, type TeamResult } from "../web/src/team-source.ts";
import { roomWindow } from "../web/src/team-window.ts";
import { type Player, ROLE, teamWorld } from "./team-page-world.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-round4-"));
const real = globalThis.fetch;
// The page keeps its sign-in in the browser's storage: these tests sign in with the app's bearer, and it stays empty.
const kept = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
after(() => {
  globalThis.fetch = real;
  if (kept) Object.defineProperty(globalThis, "localStorage", kept);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const DESIGNATIONS = "/api/v1/working-state/designations";
const replyTo = (session: string) => `/api/sessions/${encodeURIComponent(session)}/reply`;
const memory = () => {
  const held = new Map<string, string>();
  return { getItem: (key: string) => held.get(key) ?? null, setItem: (key: string, value: string) => void held.set(key, value) };
};

/**
 * A project with Team on whose sessions take what the owner writes, and this window's room on it: the window's own
 * record of how current it is and of what was sent, and the room drawn as often as the owner comes to it. Every
 * request is recorded, and a designation can be kept from reaching the engine for a while.
 */
async function windowOn(name: string) {
  const dir = mkdtempSync(join(root, `${name}-`));
  const port = await freePort();
  const world = teamWorld(dir, { port, webDir: join(root, "no-web"), workbenchKey: WORKBENCH_KEY, instance: WORKBENCH_INSTANCE, replies: true });
  await world.ready();
  const base = `http://127.0.0.1:${port}`;
  const posted: Array<{ path: string; body: unknown }> = [];
  /** While set, a designation waits here before it is sent on. */
  let held: Promise<void> | null = null;
  globalThis.fetch = async (input, init = {}) => {
    const path = String(input);
    assert.ok(path.startsWith("/api/"), `the page asks only its own engine: ${path}`);
    const method = init.method ?? "GET";
    if (method === "POST") posted.push({ path, body: JSON.parse(String(init.body)) });
    if (held && method === "POST" && path === DESIGNATIONS) await held;
    return real(base + path, wb({ ...init, headers: { ...(init.headers as Record<string, string>), ...(method === "POST" && { origin: base }) } }));
  };
  world.claims.setSettings(world.project, { mode: "allow", team: "ask" });

  /** What the workbench gives the room beside its own read. The room's sessions can all be written to. */
  const workbench = async (project: string): Promise<TeamContext> => ({
    project,
    sessions: (await api.sessions()).map((s) => ({ key: s.key, agent: s.agent, title: s.title, state: s.state, working: false, replies: true })),
    placed: new Map(),
    requests: [],
    agentName: (id) => ({ claude: "Claude Code", codex: "Codex" })[id] ?? id,
  });

  // The window's: they are made once, and outlast every drawing of the room.
  const room = roomWindow((action: TeamAction) => act(action, ""));
  // One storage, as a browser has one: the record is read from it again at every step (the fifth review, B3).
  const browser = memory();
  const sent = sentStore({ storage: () => browser, reply: api.reply, status: api.replyStatus, outdated: room.outdated });
  let readAgain = 0;

  /** One drawing of the room for a project, from when it is put on the page until `leave`. */
  const draw = (project = world.project) => {
    const reads = room.open();
    const heard = room.onOutdated(() => readAgain++);
    let shown: TeamPageData | null = null;
    /** One read, begun now. What it returns waits for the answer, tells the window of it, and gives what is then shown. */
    const begin = () => {
      const told = reads.begin();
      const loading = loadTeam(project, undefined, "");
      return async (): Promise<TeamPageData | null> => {
        const load = await loading;
        told(load.state === "ready");
        if (load.state === "ready") shown = composeTeam(load.answers, await workbench(project));
        return shown;
      };
    };
    return {
      begin,
      read: () => begin()(),
      shown: () => shown,
      /** The owner types and presses Enter. */
      async enter(draft = "Go ahead") {
        const go = shown && outgoing(recipient(shown, room.fresh()), draft);
        if (go) await sent.send(project, go);
        return go !== null;
      },
      /** The owner presses "Send again" on a message that didn't go through. */
      async again(m: SentMessage) {
        const go = shown ? sendAgain(shown, m, room.fresh()) : null;
        if (!go || go.session === null) return go;
        sent.dismiss(project, m.id);
        await sent.send(project, { session: go.session, text: m.text, leading: go.leading });
        return go;
      },
      press: (id: string, action: TeamAction) => room.press(project, id, action),
      leave() {
        heard();
        reads.close();
      },
    };
  };
  /** What the owner wrote that reached this session's conversation, oldest first. */
  const reached = (p: Player): string[] =>
    readFileSync(join(dir, "logs", `${p}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; message: { content: unknown } })
      .filter((line) => line.type === "user")
      .map((line) => String(line.message.content));
  return {
    world,
    room,
    sent,
    posted,
    draw,
    reached,
    replies: () => posted.filter((r) => r.path.endsWith("/reply")).map((r) => [r.path, r.body]),
    readAgain: () => readAgain,
    hold() {
      let release!: () => void;
      held = new Promise<void>((done) => {
        release = done;
      });
      return () => {
        held = null;
        release();
      };
    },
  };
}

/** The choice of this session in the header's menu, as the page would send it. */
const choice = (data: TeamPageData | null, session: string): TeamAction => {
  const action = data && leaderOptions(data).find((o) => o.session === session)?.action;
  assert.ok(action, `${session} can be chosen to lead`);
  return action;
};

test("the review's sequence: another project is looked at while a change of leader is on its way, and on coming back neither Enter nor “Send again” writes to the session that led before", async () => {
  const w = await windowOn("switch");
  const [lead, docs] = [w.world.keyOf("lead"), w.world.keyOf("docs")];
  // As the project's leader outside a run, under the designation the page shows it leads by.
  const outside = (shown: TeamPageData | null) => ({ project: w.world.project, run: null, designation: shown!.leader!.designation });
  try {
    // The room of project P, with its first leader chosen from the header like any other.
    let page = w.draw();
    assert.equal(await page.press("choose-leader", choice(await page.read(), lead)), true);
    assert.equal((await page.read())?.leader?.session, lead);
    assert.equal(w.room.fresh(), "current");
    // A message to it that didn't go through: its session was closed just then. It stays in the room, to be sent again.
    w.world.close("lead");
    assert.equal(await page.enter("Sent before."), true);
    w.world.open("lead");
    const [failed] = w.sent.read(w.world.project);
    assert.deepEqual([failed.session, failed.state], [lead, "failed"]);
    await page.read();
    assert.equal(sendAgain(page.shown()!, failed, w.room.fresh()).session, lead, "it can be sent again to who leads");
    w.posted.length = 0;

    // The owner chooses another leader. The request is on its way and hasn't been answered.
    const release = w.hold();
    const pressing = page.press("choose-leader", choice(page.shown(), docs));
    await new Promise((done) => setTimeout(done, 20));
    assert.deepEqual(
      w.posted.map((p) => p.path),
      [DESIGNATIONS],
      "the designation was sent, and nothing else",
    );
    // The owner looks at another project, and the room is drawn for that one. Then back: it is drawn again for P.
    page.leave();
    const other = w.draw("another-project");
    await other.read();
    other.leave();
    page = w.draw();
    // Its first read is answered in full, with the state from before the designation.
    assert.equal((await page.read())?.leader?.session, lead, "the read was answered from before the change");
    assert.notEqual(w.room.fresh(), "current", "a room drawn while a change is on its way isn't current, whatever it has read");
    assert.deepEqual(recipient(page.shown()!, w.room.fresh()).held, { why: READING_WHY, retry: false });
    // "Go ahead", and Enter; and "Send again" on the message that was written to the leader that is shown.
    assert.equal(await page.enter(), false);
    assert.equal((await page.again(failed))?.session, null);
    assert.deepEqual(w.replies(), [], "nothing is sent while the change of leader is on its way");

    // The change is answered. The read that follows it is slow: one that began before the answer comes back first.
    const before = page.begin();
    const told = w.readAgain();
    release();
    assert.equal(await pressing, true, "the engine made the change");
    assert.equal(w.readAgain(), told + 1, "the drawing that is on the page now is told to read again, though another one sent the change");
    await before();
    assert.notEqual(w.room.fresh(), "current", "a read that began before the change was answered is never told as current");
    assert.equal(await page.enter(), false);
    assert.equal((await page.again(failed))?.session, null);
    assert.deepEqual(w.replies(), [], "nor is anything sent by what such a read shows");

    // The read that began after the answer. Now the room is current, and writes to who leads.
    assert.equal((await page.read())?.leader?.session, docs);
    assert.equal(w.room.fresh(), "current");
    const again = await page.again(failed);
    assert.ok(again && again.session === null, "a message written to the leader from before is never sent again from here");
    assert.match(again.why, /which doesn't lead now\. Edit it to send it to Claude Code · Docs and reviews\.$/);
    assert.equal(await page.enter(), true);
    assert.deepEqual(
      w.replies(),
      [[replyTo(docs), { text: "Go ahead", leading: outside(page.shown()) }]],
      "the message goes to the new leader, once, and says as what",
    );
    assert.deepEqual([w.reached("lead"), w.reached("docs")], [[], ["Go ahead"]]);
  } finally {
    await w.world.stop();
  }
});

test("the same when the owner only looked at another view: a room that is drawn again begins with nothing read, whatever the drawing before it had read", async () => {
  const w = await windowOn("view");
  const [lead, docs] = [w.world.keyOf("lead"), w.world.keyOf("docs")];
  try {
    let page = w.draw();
    assert.equal(await page.press("choose-leader", choice(await page.read(), lead)), true);
    await page.read();
    assert.equal(w.room.fresh(), "current");
    w.posted.length = 0;
    // The owner chooses another leader and goes to the tasks at once. The change is answered while the room is away.
    const release = w.hold();
    const pressing = page.press("choose-leader", choice(page.shown(), docs));
    await new Promise((done) => setTimeout(done, 20));
    // A read of the drawing that is about to go is still out. Its answer, from before the change, comes to nobody.
    const gone = page.begin();
    page.leave();
    release();
    assert.equal(await pressing, true);
    await gone();
    assert.equal(w.room.currency().writing, 0, "the answer was recorded, though no page was there to hear it");
    // Back to Team. The room is drawn, and shows nothing yet.
    page = w.draw();
    assert.deepEqual([w.room.currency().read, w.room.fresh()], [NOTHING_READ, "reading"]);
    assert.equal(await page.enter(), false, "nothing is shown yet, so nothing is sent");
    assert.equal((await page.read())?.leader?.session, docs);
    assert.equal(w.room.fresh(), "current");
    assert.equal(await page.enter(), true);
    assert.deepEqual(
      w.replies().map((r) => r[0]),
      [replyTo(docs)],
    );
  } finally {
    await w.world.stop();
  }
});

test("a room that is behind without knowing it: another window changed the leader, the engine refuses the message, and the refusal is what the owner sees", async () => {
  const w = await windowOn("behind");
  const [lead, docs] = [w.world.keyOf("lead"), w.world.keyOf("docs")];
  const outside = (shown: TeamPageData | null) => ({ project: w.world.project, run: null, designation: shown!.leader!.designation });
  try {
    const page = w.draw();
    assert.equal(await page.press("choose-leader", choice(await page.read(), lead)), true);
    assert.equal((await page.read())?.leader?.session, lead);
    // In another window the owner makes another session the leader. This window sent nothing and was told nothing:
    // by all it knows it is current, and it shows the leader from before.
    await w.world.claims.designate(w.world.project, docs, ROLE.lead);
    assert.equal(w.room.fresh(), "current");
    w.posted.length = 0;
    const told = w.readAgain();
    assert.equal(await page.enter("Merge it when the checks pass."), true, "the page sends: it knows no better");
    assert.deepEqual(w.replies(), [[replyTo(lead), { text: "Merge it when the checks pass.", leading: outside(page.shown()) }]]);
    // The engine didn't deliver it, and said why.
    assert.deepEqual([w.reached("lead"), w.reached("docs")], [[], []], "the message reached neither session");
    const [refused] = w.sent.read(w.world.project);
    assert.deepEqual([refused.session, refused.state, refused.text], [lead, "failed", "Merge it when the checks pass."]);
    assert.equal(sentNote(refused), "Not sent: That session no longer leads this project's team. Nothing was sent.");
    // The room knows now that it is behind: it reads again, and sends nothing more by what it shows until it has.
    assert.deepEqual([w.room.fresh(), w.readAgain()], ["reading", told + 1]);
    assert.equal(await page.enter("And tell me when."), false);
    assert.equal((await page.again(refused))?.session, null);
    assert.equal(w.replies().length, 1, "nothing else was sent");
    // Read again, it shows who leads. The message isn't sent again to the session it was written to; the owner edits
    // it, and it goes to the leader.
    assert.equal((await page.read())?.leader?.session, docs);
    assert.equal(w.room.fresh(), "current");
    const again = await page.again(refused);
    assert.ok(again && again.session === null);
    assert.equal(
      again.why,
      "It was written to Claude Code · Lead the login work, which doesn't lead now. Edit it to send it to Claude Code · Docs and reviews.",
    );
    w.sent.dismiss(w.world.project, refused.id);
    assert.equal(await page.enter(refused.text), true);
    assert.deepEqual(w.replies().at(-1), [replyTo(docs), { text: "Merge it when the checks pass.", leading: outside(page.shown()) }]);
    assert.deepEqual([w.reached("lead"), w.reached("docs")], [[], ["Merge it when the checks pass."]]);
  } finally {
    await w.world.stop();
  }
});

test("a message says as what its session is written to: the leader of the open run, or of the project outside one, and a run that began or ended since is refused too", async () => {
  const w = await windowOn("run");
  const lead = w.world.keyOf("lead");
  try {
    const page = w.draw();
    assert.equal(await page.press("choose-leader", choice(await page.read(), lead)), true);
    let data = (await page.read())!;
    // Under the designation it leads by, which stays the same through the run that begins and ends below.
    const designation = data.leader!.designation;
    assert.deepEqual(recipient(data).leading, { project: w.world.project, run: null, designation });
    const start: TeamAction = {
      to: "runs",
      change: { action: "start", project: w.world.project, goal: "Get login stable.", leader: data.leader!.designation, turnLimit: 12 },
    };
    assert.equal(await page.press("start", start), true);
    data = (await page.read())!;
    const inRun = { project: w.world.project, run: data.run!.id, designation };
    assert.deepEqual([recipient(data).leading, outgoing(recipient(data), " Go ahead ")], [inRun, { session: lead, text: "Go ahead", leading: inRun }]);
    // One that didn't go through goes again as it was written: in this run, to the session as it leads now.
    assert.deepEqual(sendAgain(data, { session: lead, leading: inRun }), {
      session: lead,
      label: "Send again to Claude Code · Lead the login work",
      confirm: null,
      leading: inRun,
    });
    w.posted.length = 0;
    assert.equal(await page.enter("Go ahead"), true);
    assert.deepEqual(w.replies(), [[replyTo(lead), { text: "Go ahead", leading: inRun }]]);
    assert.deepEqual(w.reached("lead"), ["Go ahead"]);
    // In another window the owner stops the run. This one still shows it open, and writes into it.
    w.world.runs.stop(inRun.run);
    assert.equal(await page.enter("And the tests?"), true);
    const refused = w.sent.read(w.world.project).at(-1)!;
    assert.deepEqual([refused.state, sentNote(refused)], ["failed", "Not sent: The run this was written in is no longer open. Nothing was sent."]);
    assert.deepEqual(w.reached("lead"), ["Go ahead"]);
    assert.equal(w.room.fresh(), "reading");
    // Read again, the run has ended and the same session leads the project. The record has what the message was
    // written with, the run that was open then: it is not sent again from here as something else. "Send again"
    // offers nothing, says why, and makes no request.
    data = (await page.read())!;
    assert.deepEqual([data.run?.state, recipient(data).leading], ["ended", { project: w.world.project, run: null, designation }]);
    assert.deepEqual(refused.leading, inRun);
    const asked = w.replies().length;
    const again = await page.again(refused);
    assert.ok(again && again.session === null && /^The run changed since you wrote this\. Edit the message and confirm the recipient/.test(again.why));
    assert.equal(w.replies().length, asked, "nothing was asked of the engine");
    assert.deepEqual(w.reached("lead"), ["Go ahead"]);
    assert.equal(w.sent.read(w.world.project).at(-1)?.id, refused.id, "and the message stays, with its words");
    // The owner writes it to the leader as it stands now: that is a new message, outside a run.
    assert.equal(await page.enter("And the tests?"), true);
    assert.deepEqual(w.replies().at(-1), [replyTo(lead), { text: "And the tests?", leading: { project: w.world.project, run: null, designation } }]);
    assert.deepEqual(w.reached("lead"), ["Go ahead", "And the tests?"]);
  } finally {
    await w.world.stop();
  }
});

// ---- the window's record by itself ----

/** A window whose changes are answered when the test says. */
function quiet() {
  const waiting: Array<(result: TeamResult) => void> = [];
  const sent: TeamAction[] = [];
  const room = roomWindow((action) => {
    sent.push(action);
    return new Promise<TeamResult>((done) => waiting.push(done));
  });
  return { room, sent, answer: (result: TeamResult = { ok: true }) => waiting.shift()!(result) };
}
const change = (run: string): TeamAction => ({ to: "runs", change: { action: "pause", run } });

test("how current the room is, is the window's: a change sent by one drawing holds every later one until a read that began after its answer", async () => {
  const { room, sent, answer } = quiet();
  const first = room.open();
  first.begin()(true);
  assert.equal(room.fresh(), "current");
  const pressing = room.press("p", "pause", change("r1"));
  assert.deepEqual([room.fresh(), room.sending("p").busy, sent.length], ["reading", "pause", 1]);
  first.close();

  // Drawn again, for the same project or another: not current while the change is on its way, whatever it reads.
  const second = room.open();
  const early = second.begin();
  early(true);
  assert.deepEqual([room.fresh(), room.currency().writing], ["reading", 1]);
  // Nothing is changed from it either, in any project, and it is said why.
  assert.equal(await room.press("q", "start", change("r2")), false);
  assert.deepEqual([sent.length, room.sending("q").refused.map((r) => r.message)], [1, [NOT_CURRENT]]);
  assert.equal(await room.press("p", "stop", change("r1")), false);
  assert.deepEqual(
    room.sending("p").refused.map((r) => [r.id, r.message]),
    [["stop", STILL_SENDING]],
  );
  // A read of the drawing that is gone counts for nothing: nothing shows its answer.
  first.begin()(true);
  assert.equal(room.fresh(), "reading");

  const before = second.begin();
  let heard = 0;
  room.onOutdated(() => heard++);
  answer();
  assert.equal(await pressing, true);
  assert.deepEqual([room.sending("p").busy, heard], [null, 1]);
  before(true);
  assert.equal(room.fresh(), "reading", "a read that began before the answer may not have the change");
  const afterwards = second.begin();
  afterwards(true);
  assert.equal(room.fresh(), "current");
  // An answer is told once, and a read that failed makes the room stale until one is answered.
  afterwards(false);
  assert.equal(room.fresh(), "current");
  second.begin()(false);
  assert.equal(room.fresh(), "stale");
  second.begin()(true);
  assert.equal(room.fresh(), "current");
  // What the engine said was out of date is read again before anything else is sent.
  room.outdated();
  assert.deepEqual([room.fresh(), heard], ["reading", 2]);
  second.begin()(true);
  assert.equal(room.fresh(), "current");
});

test("what the engine answered a change with is kept for the room that is drawn next: which control is busy, and why a change wasn't made", async () => {
  const { room, answer } = quiet();
  let drawn = 0;
  room.subscribe(() => drawn++);
  room.open().begin()(true);
  assert.equal(room.sending("p"), IDLE);
  const pressing = room.press("p", "choose-leader", change("r1"));
  const during = room.sending("p");
  assert.deepEqual(during, { busy: "choose-leader", refused: [] });
  assert.equal(room.sending("p"), during, "the same record until it changes: a drawing reads it as often as it likes");
  // The room goes off the page and is drawn again. The engine then refuses the change.
  room.open();
  const before = drawn;
  answer({ ok: false, message: "That session's folder couldn't be read." });
  assert.equal(await pressing, false);
  assert.ok(drawn > before, "whoever is drawn now is told");
  assert.deepEqual(room.sending("p"), {
    busy: null,
    refused: [{ id: "choose-leader", action: change("r1"), message: "That session's folder couldn't be read." }],
  });
  assert.deepEqual(room.sending("q"), IDLE, "another project's room says nothing of it");
  room.dismiss("p", "choose-leader");
  assert.deepEqual(room.sending("p").refused, []);
});

test("a workstream being created is the window's too: a second one isn't begun from a room drawn meanwhile, and how the first ended is said there", async () => {
  const { room } = quiet();
  const made: string[] = [];
  let finish!: (error?: Error) => void;
  const create = (name: string) =>
    new Promise<void>((done, fail) => {
      made.push(name);
      finish = (error) => (error ? fail(error) : done());
    });
  assert.equal(room.making("p"), NOT_MAKING);
  const first = room.make("p", " Login fixes ", create);
  assert.deepEqual(room.making("p"), { busy: true, why: null, name: "Login fixes" });
  // Drawn again, the form still holds what was typed, and Create is pressed once more.
  room.open();
  assert.equal(await room.make("p", "Login fixes", create), false);
  assert.deepEqual(made, ["Login fixes"], "one request, not two");
  finish(new Error("A workstream with that name exists."));
  assert.equal(await first, false);
  assert.deepEqual(room.making("p"), { busy: false, why: "A workstream with that name exists.", name: "Login fixes" });
  assert.equal(room.making("q"), NOT_MAKING);
  room.madeKnown("p");
  assert.equal(room.making("p").why, null);
  const again = room.make("p", "Login fixes 2", create);
  finish();
  assert.equal(await again, true);
  assert.deepEqual([made, room.making("p")], [["Login fixes", "Login fixes 2"], { busy: false, why: null, name: "Login fixes 2" }]);
});

test("the rule's steps: a room that was just drawn has read nothing, and what the engine called out of date counts as a change", () => {
  const drawn = currencyStep({ writing: 0, wrote: 4, read: 4, failed: true }, { type: "opened" });
  assert.deepEqual(drawn, { writing: 0, wrote: 4, read: NOTHING_READ, failed: false });
  assert.equal(freshOf(drawn), "reading");
  assert.equal(freshOf(currencyStep(CURRENT, { type: "opened" })), "reading", "also in a window that never changed anything");
  assert.equal(freshOf(currencyStep(drawn, { type: "read", from: 4 })), "current");
  assert.equal(freshOf(currencyStep(drawn, { type: "read", from: 3 })), "reading");
  const behind = currencyStep({ ...CURRENT, read: 0 }, { type: "outdated" });
  assert.deepEqual([behind, freshOf(behind)], [{ writing: 0, wrote: 1, read: 0, failed: false }, "reading"]);
});

test("the record of what was sent tells the room it is behind only for the engine's word that the session doesn't lead as the room said", async () => {
  let told = 0;
  const refusing = (answer: object) =>
    sentStore({
      storage: memory,
      reply: () => Promise.reject(Object.assign(new Error("Refused."), answer)),
      status: async () => ({ state: "waiting" }),
      outdated: () => told++,
    });
  const message = { session: "claude:lead", text: "Hello", leading: { project: "p1", run: null } };
  for (const code of ["not-leading", "run-changed", "team-off"]) {
    const before = told;
    assert.equal(await refusing({ status: 409, code }).send("p1", message), false);
    assert.equal(told, before + 1, code);
  }
  for (const answer of [{ status: 409 }, { status: 409, code: "another" }, { status: 400, code: "invalid" }, { status: 403 }, {}]) {
    assert.equal(await refusing(answer).send("p1", message), false);
    assert.equal(told, 3, JSON.stringify(answer));
  }
});

test("the drawn page keeps none of it: it reads the window's record, opens its reads there, and reads again when the window says so", () => {
  const source = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  const page = source("TeamPage.tsx");
  // Nothing of how current the room is, of the change under way or of a workstream being created is a component's.
  assert.doesNotMatch(page, /useState<(Currency|Sending|Making)>|currencyStep|oneAtATime|whenCurrent|makeStream\(|useRef<Currency>/);
  assert.match(page, /const currency = useSyncExternalStore\(room\.subscribe, room\.currency, room\.currency\);/);
  assert.match(page, /const reads = room\.open\(\);\s+const heard = room\.onOutdated\(again\);/);
  assert.match(page, /const told = reads\.begin\(\);/);
  assert.match(page, /heard\(\);\s+reads\.close\(\);\s+stop\(\);/);
  assert.match(page, /const done = await room\.press\(here, id, action\);/);
  assert.match(page, /await room\.make\(here, typed, create\)/);
  // One room for the window, and the record of what was sent tells it when the engine said it was behind.
  assert.match(source("team-window.ts"), /^export const room: RoomWindow = roomWindow\(/m);
  assert.match(source("TeamComposer.tsx"), /sentStore\(\{ storage: kept, reply: api\.reply, status: api\.replyStatus, outdated: room\.outdated \}\)/);
  // The room is still drawn anew for each project: that is why none of it may be a component's.
  assert.match(source("TeamRoom.tsx"), /key=\{sampleState\(\) === null \? project\.id : "sample"\}/);
  // The session composer still sends to its own session without a Team leadership condition.
  assert.match(source("ReplyBox.tsx"), /await drafts\.send\(session\.key, draft\);/);
  assert.match(source("reply-drafts.ts"), /await api\.reply\(key, draft\.text\)/);
});
