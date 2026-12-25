// What the third independent review of the Team room found (docs/team.md, "The Team room"): two orders of events in
// which a message still went to the session that led before. Each is played here as it was reproduced, with the page's
// own modules against a real server on a private in-memory ledger: the read (`loadTeam`), what is shown of it
// (`composeTeam`), the one sender (`oneAtATime` over `whenCurrent`), who a message goes to (`recipient`, `outgoing`,
// `sendAgain`) and the reply route itself (`api.reply`). What is asserted is the request that was made, or that none
// was. Everything used here was there when the review was made, so each test fails on those sources by what it
// asserts.
//
// A. Outside an open run who leads is on the board. The page's read didn't ask for the board: it took the copy the
//    workbench held, which is read at another moment. After a designation and a complete read the page was current,
//    and showed the leader from before.
// B. While a designation was on its way, a read of the state from before it was answered, and the page was current
//    again before the change was.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { Board } from "../src/api-types.ts";
import { api } from "../web/src/api.ts";
import { composeTeam, type TeamContext } from "../web/src/team-compose.ts";
import type { TeamAction, TeamPageData } from "../web/src/team-contract.ts";
import { CURRENT, type CurrencyEvent, currencyStep, freshOf, leaderOptions, NOT_CURRENT, outgoing, recipient, sendAgain } from "../web/src/team-room.ts";
import { oneAtATime, whenCurrent } from "../web/src/team-sending.ts";
import { act, loadTeam } from "../web/src/team-source.ts";
import { teamWorld } from "./team-page-world.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-round3-"));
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

/**
 * A project with Team on whose sessions take what the owner writes, and a room on it as the page keeps one: its
 * currency, its one sender, and what it would send. Every request is recorded, and a designation can be kept from
 * reaching the engine for a while.
 */
async function room(name: string) {
  const port = await freePort();
  const world = teamWorld(mkdtempSync(join(root, `${name}-`)), {
    port,
    webDir: join(root, "no-web"),
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
    replies: true,
  });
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

  /** The board as the engine answers it now, read by itself: what the workbench holds of it at that moment. */
  const board = async () => (await (await real(`${base}/api/v1/working-state/board?context=workbench`, wb())).json()) as Board;
  /** What the workbench gives the room, with the board it holds just now. The room's sessions can all be written to. */
  const workbench = async (): Promise<TeamContext & { board: Board }> => ({
    project: world.project,
    board: await board(),
    sessions: (await api.sessions()).map((s) => ({ key: s.key, agent: s.agent, title: s.title, state: s.state, working: false, replies: true })),
    placed: new Map(),
    requests: [],
    agentName: (id) => ({ claude: "Claude Code", codex: "Codex" })[id] ?? id,
  });

  // How current the room is, kept as the page keeps it.
  let currency = CURRENT;
  const tell = (event: CurrencyEvent) => {
    currency = currencyStep(currency, event);
  };
  const fresh = () => freshOf(currency);
  const sender = oneAtATime(
    whenCurrent(
      (action: TeamAction) => act(action, ""),
      () => fresh() === "current",
      (phase) => tell({ type: "write", phase }),
      NOT_CURRENT,
    ),
    () => {},
  );
  /**
   * One read of the page's, begun now. What it returns waits for the answer, tells the currency of it as the page
   * does, and gives what the room then shows. `context`: what the workbench gives beside it, where that isn't what it
   * holds when the answer comes.
   */
  const begin = (context?: TeamContext) => {
    const from = currency.wrote;
    const loading = loadTeam(world.project, undefined, "");
    return async (): Promise<TeamPageData> => {
      const load = await loading;
      assert.ok(load.state === "ready", JSON.stringify(load));
      tell({ type: "read", from });
      return composeTeam(load.answers, context ?? (await workbench()));
    };
  };
  const read = (context?: TeamContext) => begin(context)();
  /** The owner types "Go ahead" and presses Enter, and presses "Send again" on an undelivered message to `former`: what goes out, if anything does. */
  const write = async (data: TeamPageData, former: string) => {
    const go = outgoing(recipient(data, fresh()), "Go ahead");
    if (go) await api.reply(go.session, go.text);
    const again = sendAgain(data, { session: former }, fresh());
    if (again.session !== null) await api.reply(again.session, "Sent before, and again.");
  };
  // To whom, and the words: this file is about who a message goes to. What else it says is test/team-room-round4.test.ts's.
  const replies = () => posted.filter((r) => r.path.endsWith("/reply")).map((r) => [r.path, r.body]);
  return {
    world,
    posted,
    sender,
    begin,
    read,
    write,
    replies,
    workbench,
    fresh,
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
const choice = (data: TeamPageData, session: string): TeamAction => {
  const action = leaderOptions(data).find((o) => o.session === session)?.action;
  assert.ok(action, `${session} can be chosen to lead`);
  return action;
};

/** Reproduction A, from the state `prepare` leaves with `lead` leading the project and no run open. */
async function afterTheBoard(name: string, prepare: (r: Awaited<ReturnType<typeof room>>, lead: string) => Promise<TeamPageData>) {
  const r = await room(name);
  const [lead, docs] = [r.world.keyOf("lead"), r.world.keyOf("docs")];
  try {
    let data = await prepare(r, lead);
    assert.deepEqual([data.leader?.session, r.fresh()], [lead, "current"], "the room begins with the first leader, on current data");
    // The workbench's own read of the board was answered before the change. Its next one hasn't been yet.
    const before = await r.workbench();
    // The owner chooses another leader from the header, and the engine makes it so.
    assert.equal(await r.sender.press("choose-leader", choice(data, docs)), true);
    const designated = r.posted.filter((p) => p.path === DESIGNATIONS).map((p) => (p.body as { session?: string }).session);
    assert.equal(designated.at(-1), docs, "the designation was sent");
    // The room reads again, as it does after every change, and that read is answered in full.
    r.posted.length = 0;
    data = await r.read(before);
    assert.equal(r.fresh(), "current", "a read that began after the change was answered makes the room current");
    // "Go ahead", and Enter; and "Send again" on a message written to the leader from before.
    await r.write(data, lead);
    assert.deepEqual(
      r.replies(),
      [[replyTo(docs), { text: "Go ahead" }]],
      "the message goes to the session that leads now, and nothing to the one from before",
    );
    assert.equal(data.leader?.session, docs, "the room shows who leads by its own read, whatever the workbench still holds");
    // Once the workbench has read its board again, nothing is different.
    r.posted.length = 0;
    await r.write(await r.read(), lead);
    assert.deepEqual(r.replies(), [[replyTo(docs), { text: "Go ahead" }]]);
  } finally {
    await r.world.stop();
  }
}

/** The first leader, chosen from the header like any other. */
const appoint = async (r: Awaited<ReturnType<typeof room>>, lead: string) => {
  assert.equal(await r.sender.press("choose-leader", choice(await r.read(), lead)), true);
  return r.read();
};

test("A, with no run: after the owner chose another leader and the room read again, a message goes to the new leader, whatever board the workbench still holds", () =>
  afterTheBoard("no-run", appoint));

test("A, after a run ended: the same, where the room shows the last run and who leads is the board's again", () =>
  afterTheBoard("ended", async (r, lead) => {
    let data = await appoint(r, lead);
    const start: TeamAction = {
      to: "runs",
      change: { action: "start", project: r.world.project, goal: "Get login stable.", leader: data.leader!.designation, turnLimit: 12 },
    };
    assert.equal(await r.sender.press("start", start), true);
    data = await r.read();
    assert.equal(data.run?.state, "running");
    assert.equal(await r.sender.press("stop", { to: "runs", change: { action: "stop", run: data.run!.id } }), true);
    data = await r.read();
    assert.equal(data.run?.state, "ended", "the last run is shown, ended");
    return data;
  }));

test("B: while a change of leader is on its way, a read that is answered meanwhile doesn't make the room current, and nothing is sent until one that began after the answer", async () => {
  const r = await room("outstanding");
  const [lead, docs] = [r.world.keyOf("lead"), r.world.keyOf("docs")];
  try {
    let data = await appoint(r, lead);
    assert.deepEqual([data.leader?.session, r.fresh()], [lead, "current"]);
    r.posted.length = 0;
    // The owner chooses another leader. The request is on its way and hasn't been answered.
    const release = r.hold();
    const pressing = r.sender.press("choose-leader", choice(data, docs));
    await new Promise((done) => setTimeout(done, 20));
    assert.deepEqual(
      r.posted.map((p) => p.path),
      [DESIGNATIONS],
      "the designation was sent, and nothing else",
    );
    // Something else changes in the engine, and the room reads, as it does on every change. That read is answered, in
    // full, with the state from before the designation.
    data = await r.read();
    assert.equal(data.leader?.session, lead, "the read was answered from before the change");
    // "Go ahead", and Enter; and "Send again" on an undelivered message to the leader that is shown.
    await r.write(data, lead);
    assert.deepEqual(r.replies(), [], "nothing is sent while the change of leader is on its way");
    // Another read begins before the answer, and is answered after it: it may or may not have the change.
    const late = r.begin();
    release();
    assert.equal(await pressing, true, "the engine made the change");
    await r.write(await late(), lead);
    assert.deepEqual(r.replies(), [], "nor by a read that began before the change was answered, which is never told as current");
    // The read that follows the change: begun after its answer. Now the room is current, and writes to who leads.
    data = await r.read();
    assert.deepEqual([data.leader?.session, r.fresh()], [docs, "current"]);
    await r.write(data, lead);
    assert.deepEqual(r.replies(), [[replyTo(docs), { text: "Go ahead" }]], "the message goes to the new leader, once, and nothing to the one from before");
  } finally {
    await r.world.stop();
  }
});
