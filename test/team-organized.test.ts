// Session organization in the Team room (web/src/team-organized.ts), by the page's own modules over the engine's own
// routes, on the rehearsal's project (test/organize-world.ts): every organized session is in the left column, also one
// that never was in a run, where the engine and the Workbench have it; and with organization off the page is as it was.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { AutomaticPlaces, Board, Organization, OrganizeMode, SessionView } from "../src/api-types.ts";
import { watchTurns } from "../src/compose.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { api } from "../web/src/api.ts";
import { composeTeam, type TeamContext } from "../web/src/team-compose.ts";
import { organizedInput, organizes } from "../web/src/team-organized.ts";
import { feed, NO_FILTER, ROOM_KEY, type RoomPrefs, roster, rosterInput } from "../web/src/team-room.ts";
import { rosterOf } from "../web/src/team-roster.ts";
import { waitingGroups } from "../web/src/session-places.ts";
import { loadTeam, type TeamLoad } from "../web/src/team-source.ts";
import { needs, notices, pageState } from "../web/src/team-view.ts";
import { needsOwner, type Task, workspace } from "../web/src/workspace.ts";
import { CAST, organizeWorld, type OrganizeWorld } from "./organize-world.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const real = globalThis.fetch;
const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
type Ready = Extract<TeamLoad, { state: "ready" }>;
/** What this browser kept of the room. */
const kept: { room: string | null } = { room: null };
const storage = { getItem: (key: string) => (key === ROOM_KEY ? kept.room : null), setItem() {}, removeItem() {} };
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
const begun: { load?: object } = {};
const EMPTY_AT_FIRST = "useState<TeamLoad>()";
const vite = await createServer({
  configFile: "web/vite.config.ts",
  appType: "custom",
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [
    {
      name: "team-page-begun",
      enforce: "pre",
      transform: (code, id) => (id.endsWith("/TeamPage.tsx") ? code.replace(EMPTY_AT_FIRST, "useState<TeamLoad>(() => globalThis.teamPageBegun?.load)") : null),
    },
  ],
});
Object.assign(globalThis, { teamPageBegun: begun });
after(async () => {
  globalThis.fetch = real;
  if (before) Object.defineProperty(globalThis, "localStorage", before);
  await vite.close();
});

async function served(
  mode: OrganizeMode,
  body: (w: OrganizeWorld, page: ReturnType<typeof pages>, streams: { checkout: string; mobile: string }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "ac-team-organized-"));
  const w = await organizeWorld(root);
  const port = await freePort();
  watchTurns(w);
  const server = startServer({
    ...w,
    dataDir: join(root, "data"),
    externalShutdown: true,
    requests: new Requests(),
    webDir: join(root, "no-page"),
    port,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${port}`;
  served.base = base;
  globalThis.fetch = (input, init = {}) => real(base + String(input), wb(init));
  try {
    const streams = await w.before();
    if (mode !== "off") w.workClaims.setSettings(w.project, { organize: mode });
    await body(w, pages(w), streams);
  } finally {
    globalThis.fetch = real;
    server.close();
    server.closeAllConnections();
    w.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

served.base = "";

const pages = (w: OrganizeWorld) => {
  const read = async () => {
    const load = await loadTeam(w.project, undefined, "", {});
    assert.equal(load.state, "ready");
    const context: TeamContext = {
      project: w.project,
      sessions: (await api.sessions()).map((s) => ({ key: s.key, agent: s.agent, title: s.title, state: s.state, working: false })),
      placed: new Map(w.workstreams.snapshot().tasks.map((t) => [t.task, t.workstream])),
      requests: [],
      agentName: (id) => id,
    };
    const ready = load as Extract<typeof load, { state: "ready" }>;
    return { load: ready, context, data: composeTeam(ready.answers, context) };
  };
  /** Every session where the engine has it, and in the same place in the Workbench and the Team room. */
  const agree = async () => {
    const { data, load } = await read();
    const team = roster(data);
    const inTeam = new Map(team.sessions.map((s) => [s.session, s]));
    assert.equal(team.groups.flatMap((g) => g.sessions).length, inTeam.size, "each session has one row");
    const org = load.answers.organization as Organization;
    const get = async (path: string) => (await fetch(path)).json();
    const workbench = workspace(
      (await get("/api/v1/working-state/board?context=workbench")) as Board,
      (await get("/api/sessions")) as SessionView[],
      [],
      w.workstreams.snapshot(),
      {},
      [],
      Date.now(),
      [],
      ((await get("/api/v1/working-state/organization")) as AutomaticPlaces).places,
    );
    for (const s of org.sessions) {
      const at = s.place.workstream;
      assert.equal(workbench.placementOf(s.session).stream || null, at, `${s.session} in the Workbench`);
      // It has a row there too, or is named with the reviews of a workstream it only reviews in.
      if (at)
        assert.ok(
          workbench.members(at).some((m) => m.key === s.session) || (s.tasks.length > 0 && s.tasks.every((t) => t.as === "review")),
          `${s.session} is listed in the Workbench`,
        );
      const row = inTeam.get(s.session);
      if (row) assert.equal(row.place.workstream, at, `${s.session} in the Team room`);
      else assert.ok(at === null && s.state === "closed", `${s.session} isn't in the Team room: only a closed one of no workstream is left out`);
    }
    return { data, load, org, team, inTeam, at: (key: string) => org.sessions.find((s) => s.session === key)?.place.workstream ?? null };
  };
  /** The room as it is drawn. `room`: what this browser kept of it. */
  const markup = async (room: Partial<RoomPrefs> = {}, change: (load: Ready) => Ready = (load) => load) => {
    const { TeamPage } = await vite.ssrLoadModule("/src/TeamPage.tsx");
    const { load, context } = await read();
    begun.load = change(load);
    kept.room = JSON.stringify(room);
    const none = () => {};
    const props = { project: { id: w.project, name: "shop" }, context, changes: new EventTarget(), hasTask: () => true };
    return renderToStaticMarkup(createElement(TeamPage, { ...props, openTask: none, openSession: none, openMessaging: none }))
      .replaceAll("&#x27;", "'")
      .replaceAll("&quot;", '"');
  };
  /** The same as text. */
  const drawn = async (...as: Parameters<typeof markup>) => (await markup(...as)).replaceAll(/<[^>]*>/g, " | ").replaceAll(/[\s|]*\|[\s|]*/g, " | ");
  return { read, agree, markup, drawn };
};

test("the Team room, the Workbench and the engine have every session in the same place: during a run, after it, and after an undo", () =>
  served("auto", async (w, page, streams) => {
    await w.days(streams);
    const { data, org, team, inTeam } = await page.agree();
    // All 18 that belong somewhere, of all five providers.
    const belong = Object.keys(CAST).filter((k) => CAST[k].belongs);
    assert.deepEqual(
      belong.filter((k) => !inTeam.get(k)?.place.workstream),
      [],
    );
    assert.equal(new Set(belong.map((k) => k.split(":")[0])).size, 5);
    // A workstream's tasks are all of them, as on the board: the run's and those of independent sessions.
    const board = (await (await fetch("/api/v1/working-state/board?context=workbench")).json()) as Board;
    const placed = new Map(w.workstreams.snapshot().tasks.map((t) => [t.task, t.workstream]));
    for (const x of team.workstreams) {
      const its = board.tasks.filter((t) => placed.get(t.id) === x.id && t.column !== "cancelled");
      assert.deepEqual([x.tasks.total, x.tasks.done], [its.length, its.filter((t) => t.column === "done").length], x.name);
    }
    assert.equal(team.all.total, board.tasks.filter((t) => placed.get(t.id) && t.column !== "cancelled").length);
    assert.ok(team.all.total > data.tasks.length);
    assert.deepEqual(
      team.workstreams.map((x) => x.name),
      ["Checkout", "Mobile app", "Documentation", "Search speed", "Launch notes"],
    );

    // One that never had a task, a role or a run: what it is for is said, in its own words.
    const manual = inTeam.get("claude:manual")!;
    assert.deepEqual([manual.role, manual.activity, manual.tasks], ["Independent", "Write the user manual", []]);
    // The reviewer of two workstreams is on one row, with the other named there.
    const reviewer = inTeam.get("codex:reviewer")!;
    assert.deepEqual([reviewer.place.workstream, reviewer.also], [streams.checkout, [{ workstream: streams.mobile, as: "review" }]]);
    assert.ok(inTeam.get("claude:lead")!.leader);
    // What an independent session reported is part of the team's conversation, though a run is open and it isn't in it.
    const said = (d: typeof data) =>
      feed(d, { ...NO_FILTER, session: "grok:android" }).flatMap((i) => (i.kind === "update" ? [i.entry.summary ?? i.entry.original] : []));
    assert.ok(
      said(data).some((x) => x?.includes("the tests are next")),
      JSON.stringify(said(data)),
    );
    assert.ok(feed(data, { ...NO_FILTER, stream: streams.mobile }).some((i) => i.kind === "update"));
    const drawn = await page.drawn();
    for (const words of [
      "Session organization: Auto",
      "Documentation",
      "3 sessions",
      "Independent · Write the user manual",
      "Blocked: Which currency rounds down?",
      "also in Mobile app",
    ])
      assert.ok(drawn.includes(words), `${words}\n${drawn.slice(0, 1500)}`);

    // The run ends: everybody stays where they are, and what independent ones reported stays in the conversation.
    const places = (o: Organization) => o.sessions.map((s) => `${s.session} ${s.place.workstream}`).sort();
    assert.ok(data.run);
    const origin = served.base;
    const stop = {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ action: "stop", run: data.run.id }),
    };
    assert.equal((await fetch("/api/v1/working-state/runs", stop)).status, 200);
    const later = await page.agree();
    assert.equal(pageState(later.data), "ended");
    assert.deepEqual(places(later.org), places(org));
    assert.deepEqual(said(later.data), said(data));
    const between = await page.drawn();
    for (const words of ["Documentation", "Independent · Write the user manual", "Start another run…"]) assert.ok(between.includes(words), words);

    // An undo shows in all three. The one that is open stays listed, and the closed one is left to the Workbench.
    for (const [key, listed] of [
      ["claude:manual", false],
      ["grok:faq", true],
    ] as const) {
      assert.ok(later.at(key), key);
      await api.organize({ project: w.project, action: "undo", ids: [org.sessions.find((s) => s.session === key)!.place.id as string] });
      const undone = await page.agree();
      assert.deepEqual([undone.at(key), undone.inTeam.has(key)], [null, listed], key);
    }
  }));

test("what waits for the owner is asked in the Team room, once for each workstream, and approving it there places them everywhere", () =>
  served("suggest", async (w, page, streams) => {
    await w.days(streams);
    const { org, data, inTeam } = await page.agree();
    const drawn = await page.drawn();
    for (const words of ["Documentation | New workstream", "Create and place", "Session organization: Suggest"]) assert.ok(drawn.includes(words), words);
    // The count is what the run asks, what independent sessions' work asks, and organization's cards, also where the
    // overview is hidden. The Workbench asks for the same decisions.
    const outside = data.outside ?? [];
    const run = new Set(data.tasks.map((t) => t.id));
    const board = (await (await fetch("/api/v1/working-state/board?context=workbench")).json()) as Board;
    assert.deepEqual(
      outside.map((t) => t.id).sort(),
      board.tasks
        .filter((t) => !run.has(t.id) && t.column !== "done" && needsOwner(t as Task))
        .map((t) => t.id)
        .sort(),
    );
    // Each is named with everyone it is about, whom a filter on that session finds it by: also who only asked for it,
    // whom a held offer is for, and who reviewed it.
    const { load, context } = await page.read();
    const seen = board.tasks.find((t) => t.id === outside[0].id)!;
    const ask = { ...seen, id: "asked", claim: null, proposal: null, requests: [{ session: "a:asks" }], offers: [{ state: "held", to: "a:offered" }] };
    const more = composeTeam({ ...load.answers, board: { ...board, tasks: [...board.tasks, ask as never] } }, context);
    assert.deepEqual(more.outside?.find((t) => t.id === "asked")?.sessions, ["a:asks", "a:offered"]);
    const reviews = board.tasks.flatMap((t) => (t.proposal?.reviews ?? []).map((r) => [t.id, r.reviewer]));
    assert.ok(reviews.some(([id]) => outside.some((t) => t.id === id)));
    for (const [id, reviewer] of reviews) assert.ok(outside.find((t) => t.id === id)?.sessions.includes(reviewer) ?? true);
    assert.ok(outside.length > 0 && outside.every((t) => t.sessions.length && drawn.includes(`${t.title} | Open`)));
    const cards = needs(data, null).length + outside.length + waitingGroups(org).length;
    assert.ok(waitingGroups(org).length === 5 && cards > 5);
    assert.ok(drawn.includes(`Needs you (${cards})`), drawn.match(/Needs you[^|]*/)?.[0]);
    assert.ok((await page.markup({ side: false })).includes(`aria-label="Show the overview: ${cards} need you"`));
    // A run with nothing to do says so of itself alone, above what the others ask.
    const still = {
      ...data,
      ...{
        tasks: [],
        loops: [],
        permissions: [],
        wakes: [],
        earlierWakes: [],
        earlier: [],
        card: null,
        needsPlan: false,
        planBlocked: null,
        planStalled: null,
      },
      messaging: true,
      sessions: data.sessions.map((s) => ({ ...s, working: false })),
      leader: data.leader && { ...data.leader, lacks: [] },
    };
    assert.equal(pageState(still), "nothing");
    const said = (organization: Organization | null) => notices({ ...still, organization }).find((n) => n.id === "nothing")?.text ?? "";
    assert.ok(/none of them waits for you/.test(said(org)) && /nothing waits for you/.test(said(null)));
    // Under a workstream's filter: those about it, in the heading and where the overview is hidden alike.
    const place = { stream: streams.checkout, session: null, seen: 0 };
    const about =
      needs(data, streams.checkout).length +
      outside.filter((t) => t.workstream === streams.checkout).length +
      waitingGroups({ ...org, waiting: org.waiting.filter((p) => p.workstream === streams.checkout) }).length;
    assert.ok(about > 0 && about < cards);
    assert.ok((await page.drawn({ places: { [w.project]: place } })).includes(`Needs you (${about})`));
    assert.ok((await page.markup({ side: false, places: { [w.project]: place } })).includes(`aria-label="Show the overview: ${about} need you"`));
    // Under one session's: what is asked about it, and nobody else's.
    const asked = org.waiting.find((p) => inTeam.has(p.session))!;
    const own = await page.drawn({ places: { [w.project]: { ...place, stream: null, session: asked.session } } });
    const its = outside.filter((t) => t.sessions.includes(asked.session)).length;
    assert.ok(own.includes(`Needs you (${needs(data, null).length + its + 1})`), own.match(/Needs you[^|]*/)?.[0]);
    // Each of the five cards has a Decline of its own: four of them are gone.
    assert.equal(drawn.split("Decline").length - own.split("Decline").length, 4);
    await api.organize({ project: w.project, action: "approve", ids: org.waiting.map((p) => p.id) });
    const { team } = await page.agree();
    assert.deepEqual(
      team.groups
        .find((g) => g.name === "Documentation")
        ?.sessions.map((s) => s.session)
        .sort(),
      ["claude:manual", "codex:guide", "grok:faq"],
    );
  }));

test("with organization off the room is what the run, the roles and the tasks make it, and only whether it is on is read", () =>
  served("off", async (w, page) => {
    const asked: string[] = [];
    const through = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      asked.push(String(input));
      return through(input, init);
    };
    const { data } = await page.read();
    assert.deepEqual(
      [data.organization, asked.filter((p) => /organization/.test(p)).length, asked.filter((p) => /updates\?project/.test(p)).length],
      [null, 1, 0],
    );
    assert.deepEqual(roster(data), rosterOf(rosterInput(data)));
    const drawn = await page.drawn();
    assert.ok(drawn.includes("Session organization: Off") && !drawn.includes("Independent"));
    assert.deepEqual(data.outside, []);
    assert.ok(drawn.includes("No run yet, so there are no tasks to follow."));
    // The same preview is available with organization on or off. A filter that finds nothing says only that.
    const { TeamRail } = await vite.ssrLoadModule("/src/TeamRail.tsx");
    const one = rosterInput(data).sessions[0];
    const many = rosterOf({
      ...rosterInput(data),
      sessions: Array.from({ length: 9 }, (_, i) => ({ ...one, session: `a:${i}`, name: `Nine ${i}`, leader: false })),
    });
    const place = { stream: null, session: null, seen: 0 };
    const rail = (headed: boolean) =>
      renderToStaticMarkup(
        createElement(TeamRail, { roster: many, place, onPlace() {}, project: { id: "p", name: "p" }, projects: [], onProject() {}, headed }),
      );
    assert.deepEqual([/Show 4 more/.test(rail(false)), rail(false).includes("Nine 8"), /Show 4 more/.test(rail(true))], [true, false, true]);
    assert.ok(rail(false).includes(`title="Nine 0\n${one.role} · ${one.activity}"`));
    const { Conversation, Tasks } = await vite.ssrLoadModule("/src/TeamPage.tsx");
    const on = { policy: "auto", standing: 0 } as Organization;
    const talk = (organization: Organization | null) =>
      renderToStaticMarkup(
        createElement(Conversation, { data: { ...data, moreUpdates: 7, organization }, filter: null, items: [], narrowed: true, seeTask() {} }),
      );
    assert.ok(talk(null) === talk(on) && /7 earlier updates/.test(talk(on)));
    const tasks = (organization: Organization | null) =>
      renderToStaticMarkup(createElement(Tasks, { data: { ...data, organization }, filter: null, open: null, openTask() {}, inPlan: () => false }));
    assert.ok(tasks(null).includes("No run yet, so no tasks.") && !tasks(null).includes("Workbench"));
    assert.ok(!tasks(on).includes("so no tasks") && tasks(on).includes("outside a run are in Plan"));
    // A place that stands is shown also after it was turned off.
    const off = { policy: "off", standing: 0 } as Organization;
    assert.deepEqual(
      [organizes(off), organizes({ ...off, standing: 1 }), organizes({ ...off, policy: "suggest" }), organizes(null)],
      [false, true, true, false],
    );
  }));

test("an independent report stands where its time puts it, and earlier ones that aren't shown are counted", () =>
  served("auto", async (w, page, streams) => {
    await w.days(streams);
    const { load, context } = await page.read();
    const { answers } = load;
    const plan = answers.plans!.plans[0];
    const at = plan.proposedAt;
    const one = { ...answers.projectUpdates!.updates[0], id: "note:between", at: at + 500 };
    const data = composeTeam(
      {
        ...answers,
        plans: { ...answers.plans!, plans: [{ ...plan, decidedAt: at + 1000 }] },
        updates: { ...answers.updates!, updates: [], more: 2 },
        projectUpdates: { project: w.project, updates: [one], more: 7 },
      },
      context,
    );
    const order = data.conversation.map((e) => e.id).filter((id) => id === one.id || id.startsWith("plan:"));
    assert.deepEqual(order, [`plan:${plan.id}`, one.id, `plan:${plan.id}:decided`]);
    assert.equal(data.moreUpdates, 9);
    // One from before the run stands before its goal.
    const early = composeTeam({ ...answers, projectUpdates: { project: w.project, updates: [{ ...one, at: 5 }], more: 0 } }, context);
    assert.equal(early.conversation[0].id, one.id);

    // Tasks the owner put in no workstream: what is said and asked about each counts to where the session doing it is.
    const nowhere = composeTeam(answers, { ...context, placed: new Map() });
    const home = (session?: string | null) => (answers.organization as Organization).sessions.find((s) => s.session === session)?.place.workstream ?? null;
    const holder = (task: string) => answers.board.tasks.find((t) => t.id === task)?.claim?.holder;
    const told = nowhere.conversation.filter((e) => e.kind === "update" && answers.projectUpdates?.updates.some((u) => u.id === e.id));
    assert.ok(told.some((e) => e.kind === "update" && e.workstream !== null));
    for (const e of told) if (e.kind === "update" && holder(e.task ?? "")) assert.equal(e.workstream, home(holder(e.task ?? "")), `${e.session} on ${e.task}`);
    for (const t of nowhere.outside ?? []) if (holder(t.id)) assert.equal(t.workstream, home(holder(t.id)), t.title);
    // One gave it up and another asks for it: the question is where the one who asks is, and the report stays where it was made.
    const org = answers.organization as Organization;
    const report = answers.projectUpdates!.updates.find((u) => home(u.session) && u.did !== "approved" && u.did !== "changes-requested")!;
    const next = org.sessions.find((s) => s.place.workstream && s.place.workstream !== home(report.session))!;
    const free = answers.board.tasks.find((t) => t.id === report.task)!;
    for (const [how, asks] of [
      ["it asks", { requests: [{ session: next.session }], offers: [] }],
      ["it is offered", { requests: [], offers: [{ state: "held", to: next.session }] }],
    ] as const) {
      const released = { ...free, column: "ready", claim: null, proposal: null, ...asks };
      const board = { ...answers.board, tasks: answers.board.tasks.map((t) => (t.id === free.id ? (released as never) : t)) };
      const handed = composeTeam({ ...answers, board }, { ...context, placed: new Map() });
      assert.equal(handed.outside?.find((t) => t.id === free.id)?.workstream, next.place.workstream, how);
      const line = handed.conversation.find((e) => e.id === report.id);
      assert.equal(line?.kind === "update" && line.workstream, home(report.session), how);
    }

    // Under a filter that nothing read so far matches, the earlier ones can still be asked for.
    const quiet = { stream: null, session: "claude:manual", seen: 0 };
    const drawn = await page.drawn({ places: { [w.project]: quiet } }, (l) => ({
      ...l,
      answers: { ...l.answers, projectUpdates: { project: w.project, updates: [one], more: 7 } },
    }));
    assert.ok(
      drawn.includes("7 earlier updates from agents aren't shown. | Show earlier updates | Nothing in the updates read so far matches."),
      drawn.slice(0, 3000),
    );
  }));

test("a read of organization that fails is a failed read of the page; an engine without it is shown as before", () =>
  served("auto", async (w) => {
    const through = globalThis.fetch;
    const answering = (path: RegExp, status: number) => {
      globalThis.fetch = (input, init) =>
        path.test(String(input)) ? Promise.resolve(new Response(JSON.stringify({ error: "No" }), { status })) : through(input, init);
      return loadTeam(w.project, undefined, "", { organized: true });
    };
    assert.equal((await answering(/working-state\/organization/, 500)).state, "failed");
    // The board of the same read says it too, so also the first read of all fails.
    assert.equal((await loadTeam(w.project, undefined, "", {})).state, "failed");
    // Where nothing is organized, as the board says, the room opens all the same, unless something placed still stood.
    w.workClaims.setSettings(w.project, { organize: "off" });
    assert.equal((await loadTeam(w.project, undefined, "", { organized: true })).state, "failed");
    const off = await loadTeam(w.project, undefined, "", {});
    assert.ok(off.state === "ready" && off.answers.organization === null);
    w.workClaims.setSettings(w.project, { organize: "auto" });
    assert.equal((await answering(/updates\?project/, 500)).state, "failed");
    const without = await answering(/working-state\/organization/, 404);
    assert.ok(without.state === "ready" && without.answers.organization === null && without.answers.projectUpdates === null);
  }));

test("the left column leaves closed sessions of no workstream to the Workbench, and keeps whoever has a part, with all of it", () => {
  const session = (key: string, more: object) =>
    ({
      session: key,
      agent: "a",
      title: key,
      model: null,
      state: "closed",
      reachable: false,
      updatedAt: 1,
      children: 0,
      can: [],
      purpose: null,
      purposeBy: null,
      place: { workstream: null, by: null, why: null, at: null, id: null },
      also: [],
      roles: [],
      tasks: [],
      progress: null,
      blocker: null,
      pendingReviews: 0,
      ...more,
    }) as never;
  const at = (workstream: string) => ({ place: { workstream, by: "lead", why: "", at: 1, id: "p" } });
  const task = (title: string, as: string, column: string, workstream = "w") => ({ id: title, title, workstream, as, column });
  const stream = (id: string) => ({ id, name: id, purpose: "", hiddenFromAgents: false, madeBy: "owner", tasks: { total: 0, done: 0, blocked: 0, review: 0 } });
  const org = {
    policy: "auto",
    waiting: [],
    workstreams: [{ ...stream("w"), tasks: { total: 3, done: 1, blocked: 0, review: 0 } }, stream("v")],
    sessions: [
      session("a:past", {}),
      session("a:open", { state: "idle" }),
      session("a:in", at("w")),
      session("a:stuck", { state: "idle", blocker: "No key" }),
      session("a:next", { ...at("w"), state: "idle", tasks: [task("Later", "work", "waiting")] }),
      session("a:now", { ...at("w"), state: "idle", tasks: [task("Later", "work", "ready"), task("Now", "work", "in_progress")] }),
      session("a:reviewer", { ...at("w"), state: "idle" }),
      session("a:asked", { state: "idle", also: [{ workstream: "v", as: "part" }], tasks: [task("Maybe", "offer", "ready", "v")] }),
      session("a:before", { ...at("w"), state: "idle", purpose: "Print paper" }),
    ],
  } as unknown as Organization;
  const part = {
    session: "a:gone",
    agent: "a",
    name: "Gone",
    state: "unknown",
    leader: false,
    role: "Reviewer",
    activity: "Not known",
    place: { workstream: null },
    whole: true,
    also: [],
    tasks: [],
  } as const;
  // The run names a:reviewer for a task in v that it hasn't taken up: the engine has nothing of it yet.
  const named = { ...part, session: "a:reviewer", state: "open", activity: "Available", place: { workstream: "v" }, whole: false } as const;
  const input = organizedInput(
    {
      workstreams: [],
      all: { note: "", needs: 0, done: 0, total: 0 },
      sessions: [
        { ...part, also: [], tasks: [] },
        { ...named, also: [], tasks: [task("Check", "review", "ready", "v") as never] },
        {
          ...named,
          session: "a:elsewhere",
          role: "Worker",
          activity: "Working on “Taken”",
          place: { workstream: "w" },
          also: [],
          tasks: [task("Taken", "work", "in_progress") as never],
        },
        {
          ...named,
          session: "a:before",
          role: "Worker",
          activity: "Working on “Taken”",
          place: { workstream: "w" },
          also: [],
          tasks: [task("Taken", "work", "in_progress") as never],
        },
      ],
    },
    org,
    (s) => ({ name: s, label: s, mark: null }),
    [{ id: "t", title: "Paper", workstream: "w", sessions: ["a:in"] }],
  );
  // An archived workstream, which the engine doesn't list, stays while the run has tasks in it. They are counted once,
  // and whoever has one is found by it.
  const old = { ...stream("old"), tasks: { total: 2, done: 1, blocked: 0, review: 0 }, note: "1 of 2 done · archived", needs: 1 };
  const archived = organizedInput(
    {
      workstreams: [old],
      all: { note: "1 of 2 done", needs: 1, done: 1, total: 2 },
      sessions: [{ ...named, place: { workstream: "old" }, also: [], tasks: [task("Check", "review", "ready", "old") as never] }],
    },
    org,
    (s) => ({ name: s, label: s, mark: null }),
    [{ id: "t", title: "Paper", workstream: "old", sessions: ["a:in"] }],
  );
  assert.deepEqual(
    [archived.all, archived.workstreams.map((x) => [x.id, x.note, x.needs])],
    [
      { note: "2 of 5 done", total: 5, done: 2, needs: 2 },
      [
        ["w", "1 of 3 done · 5 sessions", 0],
        ["v", "0 sessions", 0],
        ["old", "1 of 2 done · archived", 2],
      ],
    ],
  );
  assert.deepEqual(archived.sessions.find((s) => s.session === "a:reviewer")?.also, [{ workstream: "old", as: "review" }]);
  // All workstreams together have what their rows have, also where no run has a task: tasks, and what waits for the owner.
  assert.deepEqual(
    [input.all, input.workstreams.map((x) => [x.note, x.needs])],
    [
      { note: "1 of 3 done", total: 3, done: 1, needs: 1 },
      [
        ["1 of 3 done · 5 sessions", 1],
        ["0 sessions", 0],
      ],
    ],
  );
  assert.deepEqual(
    input.sessions.map((s) => [s.session, s.role, s.activity, s.also.map((a) => `${a.as} ${a.workstream}`).join()]),
    [
      ["a:open", "Independent", "", ""],
      ["a:in", "Independent", "", ""],
      ["a:stuck", "Independent", "Blocked: No key", ""],
      ["a:next", "In this project", "Has “Later” to do", ""],
      ["a:now", "In this project", "Working on “Now”", ""],
      ["a:reviewer", "Reviewer", "Available", "review v"],
      ["a:asked", "In this project", "Offered “Maybe”", "part v"],
      // The run named it for a task that another session took up since: that one works on it.
      ["a:before", "Worker", "Print paper", ""],
      ["a:gone", "Reviewer", "Not listed", ""],
      // The owner put it elsewhere: it keeps its part in the run, and gets no place and no work from it.
      ["a:elsewhere", "Worker", "Available", "work w"],
    ],
  );
  assert.equal(input.workstreams[0].note, "1 of 3 done · 5 sessions");
});
