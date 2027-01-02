// The page while one of the engine's answers fails or never comes: the sessions, the approvals and the Team page go on
// being updated, what couldn't be read says so, and it is read again without waiting for another change. Time is the
// test's own: nothing here waits.
import { after, beforeEach, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { sample } from "../experiments/notification-native/fixture.mjs";
import { api } from "../web/src/api.ts";
import { contactSignals } from "../web/src/heldContacts.ts";
import { watchDashboard } from "../web/src/dashboard.ts";
import { notifications, sessionLabels } from "../web/src/notification-model.ts";
import { NOT_READ, readAfter } from "../web/src/strip-reads.ts";
import { STRIP_DEFAULTS } from "../web/src/stripPrefs.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { loadTeam, OPTIONAL_PATIENCE } from "../web/src/team-source.ts";
import { bounded, NO_ANSWER, READ_PATIENCE, STALE_RETRY, watchKept } from "../web/src/watchQuery.ts";
import { boardShown } from "../web/src/workspace.ts";

// Before any test, and without its watcher (`watch: null` alone leaves that on): both would set timers on a test's own
// clock, and one of theirs that is cleared during the next test takes a timer of that test with it.
const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
await vite.watcher.close();
after(() => vite.close());

const real = globalThis.fetch;
const kept = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
after(() => {
  globalThis.fetch = real;
  if (kept) Object.defineProperty(globalThis, "localStorage", kept);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

/** What the engine answers at each address: a value, `"hangs"` (not even an abort ends it) or `"fails"`. */
const answers = new Map<string, unknown>();
const asked: string[] = [];
/** A response whose text is there at once. A real one's is read as a stream, which takes a slow machine as long as it takes. */
const said = (value: unknown, status = 200) =>
  Object.defineProperties(Response.json(value, { status }), {
    json: { value: async () => structuredClone(value) },
    text: { value: async () => JSON.stringify(value) },
  });
beforeEach(() => {
  answers.clear();
  asked.length = 0;
  globalThis.fetch = async (input) => {
    const path = String(input).split("?")[0];
    asked.push(path);
    const answer = answers.get(path);
    if (answer === "hangs") return new Promise<Response>(() => {});
    if (answer === "fails") throw new TypeError("Failed to fetch");
    return answer === undefined ? said({}, 404) : said(answer);
  };
});
/** Everything that can be answered without time passing has been. Reading an answer takes several rounds of the event loop, more of them on a busy machine. */
const settled = async () => {
  for (let i = 0; i < 100; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const clock = (t: TestContext) => t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

const SESSIONS = "/api/sessions";
const REQUESTS = "/api/requests";
const SUMMARY = "/api/summary";
const HOOKS = "/api/hooks";
const HELD = "/api/v1/messages/held";
/** What a dashboard showed last, by part. */
function dashboard(signals = contactSignals()) {
  for (const [path, answer] of Object.entries({ [SESSIONS]: ["s1"], [REQUESTS]: ["r1"], [SUMMARY]: "t1", [HOOKS]: "h1", [HELD]: ["m1"] }))
    if (!answers.has(path)) answers.set(path, answer);
  const changes = new EventTarget();
  const shown: Record<string, unknown> = {};
  const stop = watchDashboard(changes, signals, () => 0, {
    sessions: (v) => (shown.sessions = v),
    requests: (v) => (shown.requests = v),
    today: (v) => (shown.today = v),
    hooks: (v) => (shown.hooks = v),
    held: (v, arrivals) => {
      shown.held = v;
      shown.arrivals = arrivals;
    },
    reached: (v) => (shown.reached = v),
    heldRead: (v) => (shown.heldRead = v),
  });
  return { shown, changed: () => changes.dispatchEvent(new Event("change")), stop };
}

test("a read beside the sessions that fails keeps neither the sessions nor the approvals back, and isn't a lost engine", async (t) => {
  clock(t);
  for (const [path, part, was] of [
    [SUMMARY, "today", "t1"],
    [HOOKS, "hooks", "h1"],
    [HELD, "held", ["m1"]],
  ] as const) {
    answers.clear();
    const page = dashboard();
    await settled();
    assert.equal(page.shown.reached, true);
    answers.set(path, "fails");
    answers.set(SESSIONS, ["s1", "s2"]);
    answers.set(REQUESTS, ["r2"]);
    page.changed();
    await settled();
    assert.deepEqual(page.shown.sessions, ["s1", "s2"], `${path} failed`);
    assert.deepEqual(page.shown.requests, ["r2"], `${path} failed`);
    assert.equal(page.shown.reached, true, "the engine answers");
    assert.deepEqual(page.shown[part], was, "what was last read stays");
    assert.equal(page.shown.heldRead, path !== HELD, "messages that may wait for the owner aren't taken for none");
    // It is read again by itself, and nothing else is for its sake.
    asked.length = 0;
    answers.set(path, "answered");
    t.mock.timers.tick(STALE_RETRY);
    await settled();
    assert.deepEqual(asked, [path]);
    assert.equal(page.shown[part], "answered");
    assert.equal(page.shown.heldRead, true);
    t.mock.timers.tick(STALE_RETRY);
    await settled();
    assert.deepEqual(asked, [path], "and no more once it was");
    page.stop();
  }
});

test("a read beside the sessions that never ends keeps neither the sessions nor the approvals back, and the next change reads it again", async (t) => {
  clock(t);
  for (const path of [SUMMARY, HOOKS, HELD]) {
    answers.clear();
    asked.length = 0;
    answers.set(path, "hangs");
    const page = dashboard();
    await settled();
    assert.deepEqual([page.shown.sessions, page.shown.requests, page.shown.reached], [["s1"], ["r1"], true], `${path} hangs`);
    answers.set(SESSIONS, ["s1", "s2"]);
    answers.set(REQUESTS, []);
    page.changed();
    await settled();
    assert.deepEqual([page.shown.sessions, page.shown.requests], [["s1", "s2"], []], `${path} still hangs`);
    assert.equal(asked.filter((p) => p === path).length, 1, "one read of it at a time");
    // Its time is up: it counts as failed, and the change that waited behind it is read.
    answers.set(path, "answered");
    t.mock.timers.tick(READ_PATIENCE);
    await settled();
    assert.equal(page.shown[path === SUMMARY ? "today" : path === HOOKS ? "hooks" : "held"], "answered");
    assert.equal(page.shown.reached, true);
    page.stop();
  }
});

test("sessions or approvals that can't be read are an engine that can't be reached, until both are read again, by itself", async (t) => {
  clock(t);
  for (const path of [SESSIONS, REQUESTS]) {
    answers.clear();
    const page = dashboard();
    await settled();
    answers.set(path, "hangs");
    page.changed();
    await settled();
    assert.equal(page.shown.reached, true);
    t.mock.timers.tick(READ_PATIENCE);
    await settled();
    assert.equal(page.shown.reached, false, `${path} wasn't answered in time`);
    assert.deepEqual([page.shown.sessions, page.shown.requests], [["s1"], ["r1"]], "what was last read stays");
    // The engine is back and says nothing of a change.
    answers.set(path, ["back"]);
    t.mock.timers.tick(STALE_RETRY + READ_PATIENCE);
    await settled();
    assert.equal(page.shown.reached, true);
    assert.deepEqual(page.shown[path === SESSIONS ? "sessions" : "requests"], ["back"]);
    page.stop();
  }
});

test("a first contact is accounted for only by a read of the held messages that began after it and succeeded", async (t) => {
  clock(t);
  const signals = contactSignals();
  const arrives = (messageId: string) => signals.receive(JSON.stringify({ schema: "message-event/1", type: "held", messageId, firstContact: true }));
  const page = dashboard(signals);
  await settled();
  arrives("m-1");
  answers.set(HELD, "fails");
  page.changed();
  await settled();
  assert.deepEqual(signals.snapshot(), ["m-1"], "a read that failed accounts for nothing");
  // The next read begins, another contact arrives while it is on its way, and then it is answered.
  const answer = Promise.withResolvers<Response>();
  globalThis.fetch = (input) => (String(input) === HELD ? answer.promise : Promise.resolve(Response.json([])));
  page.changed();
  await settled();
  arrives("m-2");
  answer.resolve(Response.json(["m-1"]));
  await settled();
  assert.deepEqual(page.shown.arrivals, ["m-1"]);
  assert.deepEqual(signals.snapshot(), ["m-2"]);
  page.stop();
});

test("once the tasks were read a failed read leaves them there, marked as not updated, and reads them again by itself", async (t) => {
  clock(t);
  const changes = new EventTarget();
  let board: string | undefined;
  let failed = false;
  let answer: () => Promise<string> = async () => "first";
  const stop = watchKept(
    changes,
    () => answer(),
    (v) => {
      board = v;
      failed = false;
    },
    () => (failed = true),
  );
  const shows = (more = {}) => boardShown({ loaded: board !== undefined, failed, disconnected: false, unsupported: false, grouped: true, ...more });
  assert.equal(shows(), "loading");
  await settled();
  assert.equal(shows(), "current");
  // One read hangs: it ends by itself, and the tasks stay.
  answer = () => new Promise(() => {});
  changes.dispatchEvent(new Event("change"));
  t.mock.timers.tick(READ_PATIENCE);
  await settled();
  assert.equal(shows(), "stale");
  assert.equal(board, "first");
  answer = async () => "second";
  t.mock.timers.tick(STALE_RETRY + READ_PATIENCE);
  await settled();
  assert.deepEqual([shows(), board], ["current", "second"], "no change was needed");
  stop();
  // The engine can't be reached by the app's own reads: the tasks stay as well.
  assert.equal(shows({ disconnected: true }), "stale");
  // Before anything was read there is nothing to keep.
  assert.equal(boardShown({ loaded: false, failed: true, disconnected: false, unsupported: false, grouped: true }), "unavailable");
  assert.equal(boardShown({ loaded: false, failed: false, disconnected: true, unsupported: false, grouped: false }), "unavailable");
  assert.equal(shows({ unsupported: true }), "unsupported");
});

test("a read is waited for so long, ends when its reader goes, and takes its request with it", async (t) => {
  clock(t);
  let signal: AbortSignal | undefined;
  const never = (own: AbortSignal) => {
    signal = own;
    return new Promise<never>(() => {});
  };
  const slow = bounded(never, undefined, 1000);
  t.mock.timers.tick(999);
  assert.equal(signal?.aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(slow, { message: NO_ANSWER });
  assert.equal(signal?.aborted, true);
  const reader = new AbortController();
  const left = bounded(never, reader.signal, 1000);
  reader.abort(new Error("the page went away"));
  await assert.rejects(left, /went away/);
  await assert.rejects(bounded(never, reader.signal, 1000), /went away/);
  assert.equal(await bounded(async () => 1), 1);
});

const STATE = "/api/v1/working-state";
/** An engine with one project whose workstreams run independently, and no run in it. */
function team() {
  answers.set(`${STATE}/runs`, { runs: [], pausedAll: false, execution: { mode: "workstreams", revision: 1 } });
  answers.set(`${STATE}/plans`, { workstreams: [] });
  answers.set(`${STATE}/board`, { tasks: [], projects: [], designations: [] });
  answers.set(`${STATE}/wakes`, { wakes: [] });
  answers.set(`${STATE}/designations/candidates`, { candidates: [] });
  answers.set("/api/v1/messaging/policy", { policy: { enabled: true } });
  answers.set(`${STATE}/organization`, { mode: "off" });
  answers.set(`${STATE}/coordination`, { project: "p", escalations: [] });
}

test("a part the Team page can do without that hangs is left out in time, and the page is updated while the app's own figures hang as well", async (t) => {
  clock(t);
  team();
  assert.equal((await loadTeam("p", undefined, "")).state, "ready");
  // All of them hang, and today's figures do: the sessions, the approvals and the team are read none the less.
  answers.set(SUMMARY, "hangs");
  for (const path of [`${STATE}/designations/candidates`, "/api/v1/messaging/policy", `${STATE}/organization`, `${STATE}/coordination`]) {
    assert.ok(asked.includes(path), path);
    answers.set(path, "hangs");
  }
  const page = dashboard();
  let load: Awaited<ReturnType<typeof loadTeam>> | undefined;
  void loadTeam("p", undefined, "").then((l) => (load = l));
  // They come in three steps, one after another: all of them together fit well into what the page's read is given.
  for (let i = 0; i < 3; i++) {
    await settled();
    t.mock.timers.tick(OPTIONAL_PATIENCE);
  }
  await settled();
  assert.ok(3 * OPTIONAL_PATIENCE < 30_000);
  assert.deepEqual([page.shown.sessions, page.shown.requests, page.shown.reached], [["s1"], ["r1"], true]);
  assert.ok(load?.state === "ready");
  assert.equal(load.answers.candidates, null);
  assert.equal(load.answers.messaging, null);
  assert.equal(load.answers.organization, null);
  assert.equal(load.answers.coordination, null);
  assert.equal(load.answers.coordinationUnread, true, "that requests of the coordinator may wait is known");
  page.stop();
});

test("what the coordinator asks is unread when its read fails, and not where an engine has no such part", async () => {
  team();
  const read = async () => {
    const load = await loadTeam("p", undefined, "");
    assert.ok(load.state === "ready");
    return [load.answers.coordination !== null, load.answers.coordinationUnread];
  };
  assert.deepEqual(await read(), [true, undefined]);
  answers.set(`${STATE}/coordination`, "fails");
  assert.deepEqual(await read(), [false, true]);
  answers.delete(`${STATE}/coordination`);
  assert.deepEqual(await read(), [false, undefined], "404");
});

test("the run's own reads that a button waits for end as a failure, so the button can be pressed again", async (t) => {
  clock(t);
  for (const [path, read, patience] of [
    [`${STATE}/autonomy`, () => api.teamAutonomy("r"), READ_PATIENCE],
    [`${STATE}/overnight`, () => api.teamOvernight("r"), READ_PATIENCE],
    [`${STATE}/report`, () => api.teamReport("p", 12), 30_000],
  ] as const) {
    answers.set(path, "hangs");
    // Looked at, not awaited: a read nothing ends would hang this test, which fails nothing.
    let ended = "still waits";
    void (read as () => Promise<unknown>)().then(
      () => (ended = "answered"),
      (e: Error) => (ended = e.message),
    );
    await settled();
    t.mock.timers.tick(patience);
    await settled();
    assert.equal(ended, NO_ANSWER, path);
  }
});

// The real components, as the page and the strip draw them.
const text = (html: string) =>
  html
    .replaceAll("&#x27;", "'")
    .replace(/<svg.*?<\/svg>/gs, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

test("the desktop strip keeps what it last read through a failure and says that it isn't updated", async () => {
  const { Display } = await vite.ssrLoadModule("/src/NotificationParts.tsx");
  const { Counter, TraditionalStrip } = await vite.ssrLoadModule("/src/TraditionalStrip.tsx");
  const { AgentDock } = await vite.ssrLoadModule("/src/AgentDock.tsx");
  const data = sample(2) as unknown as NonNullable<ReturnType<typeof readAfter>["data"]>;
  assert.deepEqual(readAfter(NOT_READ, null), NOT_READ, "nothing was read, so there is nothing to keep");
  const first = readAfter(NOT_READ, data);
  const failed = readAfter(first, null);
  assert.deepEqual([first.stale, failed.stale, failed.data === data], [false, true, true]);
  assert.deepEqual(readAfter(readAfter(failed, null), data), first, "the next answer is current again");
  for (const style of ["traditional", "hud"] as const)
    for (const reading of [first, failed]) {
      const prefs = { ...STRIP_DEFAULTS, style };
      const model = notifications(reading.data!, {}, prefs);
      const names = sessionLabels(model, [], false);
      const props = {
        model,
        prefs,
        names,
        events: [],
        now: 0,
        vertical: false,
        width: 640,
        height: 520,
        stable: false,
        stale: reading.stale,
        movingCard: false,
      };
      const draw = (part: unknown) => renderToStaticMarkup(createElement(Display.Provider, { value: props }, createElement(part as "div", props as object)));
      const full = draw(style === "hud" ? AgentDock : TraditionalStrip);
      assert.match(full, style === "hud" ? /Waiting sessions · 2/ : /Waiting for you/, "the two that wait stay in view");
      assert.equal(/Not updated/.test(full), reading.stale, style);
      assert.equal(text(draw(Counter)), reading.stale ? "2 waiting · Not updated" : "2 waiting");
    }
  // With nothing in the last reading, a strip that can't read never says that nothing is asked.
  const model = notifications({ sessions: [], requests: [], quotas: null }, {}, STRIP_DEFAULTS);
  const empty = { model, prefs: STRIP_DEFAULTS, names: new Map(), events: [], now: 0, vertical: false, width: 640, height: 520, stable: false };
  const draw = (stale: boolean) => text(renderToStaticMarkup(createElement(Counter, { ...empty, stale })));
  assert.deepEqual([draw(false), draw(true)], ["No requests", "Not updated"]);
});

test("whether everything is paused is never taken for no when it couldn't be read", async () => {
  const { PausedBar } = await vite.ssrLoadModule("/src/PausedNotice.tsx");
  const bar = (more: object) =>
    text(renderToStaticMarkup(createElement(PausedBar, { paused: false, unread: false, busy: false, failed: null, resume() {}, ...more })));
  assert.equal(bar({}), "");
  assert.match(bar({ unread: true }), /^Whether everything is paused couldn't be read/);
  assert.match(bar({ unread: true, paused: true }), /Everything is paused.*read before Agent Connector stopped answering.*Resume all/s);
  assert.doesNotMatch(bar({ paused: true }), /stopped answering/);
  // The app's own line says already that the engine can't be reached.
  const error = createElement("div", { className: "error" }, "Cannot reach the engine.");
  assert.equal(bar({ unread: true, children: error }), "Cannot reach the engine.");
});

test("what the coordinator asks, unread, is said in Needs you and never as nothing", async () => {
  const { CoordinatorRequests } = await vite.ssrLoadModule("/src/TeamCoordinator.tsx");
  const data = { ...teamSample("run"), coordination: null };
  const draw = (more: object) =>
    text(
      renderToStaticMarkup(
        createElement(CoordinatorRequests, { data: { ...data, ...more }, control: () => ({}), outcome: () => null, send: async () => false }),
      ),
    );
  assert.equal(draw({}), "");
  assert.match(draw({ coordinationUnread: true }), /The coordinator's requests couldn't be read/);
  const page = readFileSync(new URL("../web/src/TeamPage.tsx", import.meta.url), "utf8");
  assert.match(page, /owed === 0 && !asking\.said && !\(overview && data\.coordinationUnread\) \? \(\s+<EmptyState>/);
  assert.match(page, /const unanswered = fresh === "stale" \|\| data\?\.coordinationUnread === true;/, "and it is read again by itself");
});
