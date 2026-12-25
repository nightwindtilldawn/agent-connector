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
import { composeTeam, rolesHeld, type TeamContext } from "../web/src/team-compose.ts";
import { conversationUpdates, organizedInput } from "../web/src/team-organized.ts";
import { feed, NO_FILTER, roster, rosterInput } from "../web/src/team-room.ts";
import { loadTeam } from "../web/src/team-source.ts";
import { pageState } from "../web/src/team-view.ts";
import { workspace } from "../web/src/workspace.ts";
import { CAST, organizeWorld, type OrganizeWorld } from "./organize-world.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const real = globalThis.fetch;
const kept = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {}, removeItem() {} } });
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
  if (kept) Object.defineProperty(globalThis, "localStorage", kept);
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
    const board = (await (await fetch("/api/v1/working-state/board?context=workbench")).json()) as Board;
    const load = await loadTeam(w.project, undefined, "", { also: rolesHeld(board, w.project) });
    assert.equal(load.state, "ready");
    const context: TeamContext = {
      project: w.project,
      board,
      sessions: (await api.sessions()).map((s) => ({ key: s.key, agent: s.agent, title: s.title, state: s.state, working: false })),
      placed: new Map(w.workstreams.snapshot().tasks.map((t) => [t.task, t.workstream])),
      requests: [],
      agentName: (id) => id,
    };
    const ready = load as Extract<typeof load, { state: "ready" }>;
    return { load: ready, context, data: composeTeam(ready.answers, context) };
  };
  return {
    read,
    /** The room as it is drawn, as text. */
    async drawn() {
      const { TeamPage } = await vite.ssrLoadModule("/src/TeamPage.tsx");
      const { load, context } = await read();
      begun.load = load;
      const none = () => {};
      const props = { project: { id: w.project, name: "shop" }, context, changes: new EventTarget(), hasTask: () => true };
      return renderToStaticMarkup(createElement(TeamPage, { ...props, openTask: none, openSession: none, openMessaging: none }))
        .replaceAll(/<[^>]*>/g, " | ")
        .replaceAll("&#x27;", "'")
        .replaceAll("&quot;", '"')
        .replaceAll(/[\s|]*\|[\s|]*/g, " | ");
    },
  };
};

test("the Team room, the Workbench and the engine have every organized session in the same place, in a run or not", () =>
  served("auto", async (w, page, streams) => {
    await w.days(streams);
    const { data, load } = await page.read();
    const team = roster(data);
    const org = load.answers.organization as Organization;
    const inTeam = new Map(team.sessions.map((s) => [s.session, s]));
    const workbench = workspace(
      (await (await fetch("/api/v1/working-state/board?context=workbench")).json()) as Board,
      (await (await fetch("/api/sessions")).json()) as SessionView[],
      [],
      w.workstreams.snapshot(),
      {},
      [],
      Date.now(),
      [],
      undefined,
      ((await (await fetch("/api/v1/working-state/organization")).json()) as AutomaticPlaces).places,
    );
    for (const s of org.sessions) {
      assert.equal(workbench.placementOf(s.session).stream ?? null, s.place.workstream, s.session);
      if (s.place.workstream) assert.equal(inTeam.get(s.session)?.place.workstream, s.place.workstream, s.session);
    }
    // All 18 that belong somewhere, of all five providers, and each once.
    const belong = Object.keys(CAST).filter((k) => CAST[k].belongs);
    assert.deepEqual(
      belong.filter((k) => !inTeam.get(k)?.place.workstream),
      [],
    );
    assert.equal(team.groups.flatMap((g) => g.sessions).length, inTeam.size);
    assert.deepEqual(
      team.workstreams.map((x) => x.name),
      ["Checkout", "Mobile app", "Documentation", "Search speed", "Launch notes"],
    );

    // One that never had a task, a role or a run: what it is for is said, in its own words.
    const manual = inTeam.get("claude:manual")!;
    assert.deepEqual([manual.role, manual.activity, manual.tasks], ["Independent", "Write the user manual", []]);
    // The reviewer of two workstreams is on one row, with the other named there.
    assert.deepEqual(
      [inTeam.get("codex:reviewer")!.place.workstream, inTeam.get("codex:reviewer")!.also],
      [streams.checkout, [{ workstream: streams.mobile, as: "review" }]],
    );
    assert.ok(inTeam.get("claude:lead")!.leader);
    // What an independent session reported is part of the team's conversation, though a run is open and it isn't in it.
    const said = feed(data, { ...NO_FILTER, session: "grok:android" }).flatMap((i) => (i.kind === "update" ? [i.entry.summary ?? i.entry.original] : []));
    assert.ok(
      said.some((x) => x?.includes("the tests are next")),
      JSON.stringify(said),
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
    // The run ends: every session stays where it is, and what independent ones reported stays in the conversation.
    const places = (r: typeof team) => r.sessions.flatMap((s) => (s.place.workstream ? [`${s.session} ${s.place.workstream}`] : [])).sort();
    assert.ok(data.run);
    assert.equal(
      (
        await fetch("/api/v1/working-state/runs", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: new URL(served.base).origin },
          body: JSON.stringify({ action: "stop", run: data.run.id }),
        })
      ).status,
      200,
    );
    const later = await page.read();
    assert.equal(pageState(later.data), "ended");
    assert.deepEqual(places(roster(later.data)), places(team));
    assert.ok(feed(later.data, { ...NO_FILTER, session: "grok:android" }).some((i) => i.kind === "update"));
    const between = await page.drawn();
    for (const words of ["Documentation", "Independent · Write the user manual", "Start another run…"]) assert.ok(between.includes(words), words);
    // An undo shows in both.
    const { id } = org.sessions.find((s) => s.session === "claude:manual")!.place;
    await api.organize({ project: w.project, action: "undo", ids: [id as string] });
    assert.equal(roster((await page.read()).data).sessions.find((s) => s.session === "claude:manual")?.place.workstream ?? null, null);
  }));

test("what waits for the owner is asked in the Team room, once for each workstream, and approving it there places them", () =>
  served("suggest", async (w, page, streams) => {
    await w.days(streams);
    const drawn = await page.drawn();
    assert.match(drawn, /Needs you \(\d+\)/);
    for (const words of ["Documentation | New workstream", "Create and place", "Session organization: Suggest"]) assert.ok(drawn.includes(words), words);
    const org = (await page.read()).load.answers.organization as Organization;
    await api.organize({ project: w.project, action: "approve", ids: org.waiting.map((p) => p.id) });
    const team = roster((await page.read()).data);
    assert.deepEqual(
      team.groups
        .find((g) => g.name === "Documentation")
        ?.sessions.map((s) => s.session)
        .sort(),
      ["claude:manual", "codex:guide", "grok:faq"],
    );
  }));

test("with organization off the room is what the run, the roles and the tasks make it, and nothing else is read", () =>
  served("off", async (_, page) => {
    const { data, load } = await page.read();
    assert.deepEqual([data.organization, load.answers.projectUpdates, data.moreUpdates], [null, null, 0]);
    assert.deepEqual(
      roster(data)
        .sessions.map((s) => s.session)
        .sort(),
      rosterInput(data)
        .sessions.map((s) => s.session)
        .sort(),
    );
    const drawn = await page.drawn();
    assert.ok(drawn.includes("Session organization: Off") && !drawn.includes("Independent"));
  }));

test("updates: a run's own and independent ones once each, those before the run apart, and another run's left out", () => {
  const u = (id: string, task: string, at: number) => ({ id, task, at, session: "a:b", did: "progress", summary: id, text: null, report: null }) as const;
  const run = { id: "r", startedAt: 100 };
  const sent = { run: "r", updates: [u("old", "t1", 101), u("new", "t1", 120)], more: 0 };
  const project = { project: "p", updates: [u("early", "free", 50), u("other", "t9", 60), u("late", "free", 110), u("new", "t1", 120)], more: 0 };
  const ids = (list: ReadonlyArray<{ id: string }>) => list.map((x) => x.id);
  const both = conversationUpdates(run, sent, project, new Set(["t1", "t9"]));
  assert.deepEqual([ids(both.before), ids(both.during)], [["early"], ["old", "late", "new"]]);
  const none = conversationUpdates(null, null, project, new Set(["t1", "t9"]));
  assert.deepEqual([ids(none.before), ids(none.during)], [["early", "late"], []]);
  assert.deepEqual(ids(conversationUpdates(run, sent, null, new Set()).during), ["old", "new"]);
});

test("the left column leaves closed sessions of no workstream to the Workbench, and keeps whoever has a part", () => {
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
  const org = {
    policy: "auto",
    waiting: [],
    workstreams: [{ id: "w", name: "W", purpose: "", hiddenFromAgents: false, madeBy: "owner", tasks: { total: 0, done: 0, blocked: 0, review: 0 } }],
    sessions: [
      session("a:past", {}),
      session("a:open", { state: "idle" }),
      session("a:in", { place: { workstream: "w", by: "lead", why: "", at: 1, id: "p" } }),
      session("a:stuck", { state: "idle", blocker: "No key" }),
    ],
  } as unknown as Organization;
  const part = {
    session: "a:gone",
    agent: "a",
    name: "Gone",
    state: "unknown",
    leader: false,
    role: "Reviewer",
    activity: "",
    place: { workstream: null },
    whole: true,
    also: [],
    tasks: [],
  } as const;
  const input = organizedInput(
    { workstreams: [], all: { note: "", needs: 0, done: 0, total: 0 }, sessions: [{ ...part, also: [], tasks: [] }] },
    org,
    (s) => s,
  );
  assert.deepEqual(
    input.sessions.map((s) => [s.session, s.role, s.activity]),
    [
      ["a:open", "Independent", ""],
      ["a:in", "Independent", ""],
      ["a:stuck", "Independent", "Blocked: No key"],
      ["a:gone", "Reviewer", ""],
    ],
  );
  assert.equal(input.workstreams[0].note, "1 session");
});
