// What the owner's page makes of session organization: the Workbench and Team show a session in the same place, the
// owner's routes, and the panel where the owner decides. The engine is the composed one, on a port of its own.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { AutomaticPlaces, Board, Organization, OrganizationResult, SessionView } from "../src/api-types.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { coverage, endedAs, ORGANIZE_SETTING, organizeEffects, placedAs, placedBy, waitingGroups } from "../web/src/session-places.ts";
import type { TeamAction } from "../web/src/team-contract.ts";
import { NOT_CURRENT } from "../web/src/team-room.ts";
import { act } from "../web/src/team-source.ts";
import { roomWindow } from "../web/src/team-window.ts";
import { workspace } from "../web/src/workspace.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";
import { engine, LEAD, OTHER, WORKER, WORKER2 } from "./team-engine.ts";

const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());

async function served(
  body: (s: Awaited<ReturnType<typeof engine>>, api: { get: (path: string) => Promise<any>; post: (body: unknown) => Promise<any> }) => Promise<void>,
) {
  const s = await engine();
  const port = await freePort();
  const server = startServer({
    ...s,
    externalShutdown: true,
    requests: new Requests(),
    webDir: s.dataDir,
    port,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${port}`;
  try {
    await body(s, {
      get: async (path) => (await fetch(base + path, wb())).json(),
      post: async (sent) => {
        const answer = await fetch(
          `${base}/api/v1/working-state/organization`,
          wb({ method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(sent) }),
        );
        return { status: answer.status, ...((await answer.json()) as object) };
      },
    });
  } finally {
    server.close();
    server.closeAllConnections();
    await s.close();
  }
}

test("the Workbench and Team show every session in the same place, and both follow an undo", () =>
  served(async (s, { get, post }) => {
    const org = "/api/v1/working-state/organization";
    const own = (name: string) =>
      s.workstreams.apply({ action: "create", expectedRevision: s.workstreams.snapshot().revision, project: s.project, name }).workstream as string;
    s.workClaims.setSettings(s.project, { organize: "auto" });
    const [alpha, beta] = [own("Alpha"), own("Beta")];
    const [made] = s.workingState.create([{ id: "t1", title: "One", objective: "One", project: s.project, acceptance: ["It works"] }]);
    s.workstreams.apply({
      action: "place-tasks",
      expectedRevision: s.workstreams.snapshot().revision,
      workstream: beta,
      tasks: [{ project: s.project, id: "t1", createdAt: made.createdAt, expectedTaskRevision: made.revision }],
    });
    s.workstreams.apply({
      action: "place-sessions",
      expectedRevision: s.workstreams.snapshot().revision,
      sessions: [WORKER2],
      target: { kind: "workstream", workstream: beta },
    });
    await s.call(OTHER, "organize_sessions", { sessions: [{ purpose: "Alpha work", workstream: { existing: alpha } }] });
    // Organized into one workstream, at work in another: both pages show it where it works.
    await s.call(WORKER, "organize_sessions", { sessions: [{ purpose: "Alpha work", workstream: { existing: alpha } }] });
    const asked = await s.call(WORKER, "claim_task", { task: "t1" });
    if (asked.request) await s.workClaims.decideRequest(asked.request, true);

    const compare = async () => {
      const team = (await get(`${org}?project=${encodeURIComponent(s.project)}`)) as Organization;
      const places = (await get(org)) as AutomaticPlaces;
      const w = workspace(
        (await get("/api/v1/working-state/board?context=workbench")) as Board,
        (await get("/api/sessions")) as SessionView[],
        [],
        s.workstreams.snapshot(),
        {},
        [],
        Date.now(),
        [],
        undefined,
        places.places,
      );
      const shown = new Map(team.sessions.map((x) => [x.session, x.place]));
      assert.equal(shown.size, 6);
      for (const [key, place] of shown) {
        const at = w.placementOf(key);
        assert.deepEqual([key, at.stream ?? null], [key, place.workstream]);
        assert.equal(at.source === "automatic", place.id !== null, key);
      }
      return { team, w, places };
    };
    const { team, places } = await compare();
    const at = (key: string) => team.sessions.find((x) => x.session === key)!.place;
    assert.deepEqual([at(OTHER).workstream, at(WORKER).workstream, at(WORKER).by, at(WORKER2).by, at(LEAD).workstream], [alpha, beta, "work", "owner", null]);
    assert.deepEqual(coverage(team), { sessions: 6, placed: 3, automatic: 1 });
    const { id } = places.places.find((p) => p.session === OTHER)!;
    assert.deepEqual(await post({ project: s.project, action: "undo", ids: [id] }), { status: 200, ok: true, result: { done: 1, skipped: [], notes: [] } });
    const after = await compare();
    assert.equal(after.w.placementOf(OTHER).source, "folder");
    assert.equal((await post({ project: s.project, action: "undo", ids: "all", revision: 0 })).code, "stale");
    assert.equal((await post({ project: s.project, action: "merge", ids: [id] })).status, 409);
    // What a session sent is read for the project, with no run open.
    const claim = (s.db.prepare("SELECT id FROM work_claims WHERE state = 'active'").get() as { id: string }).id;
    await s.call(WORKER, "report_progress", { claim, note: "Half done" });
    const updates = await get(`/api/v1/working-state/runs/updates?project=${encodeURIComponent(s.project)}`);
    assert.deepEqual([updates.project, updates.updates.map((u: { text: string }) => u.text)], [s.project, ["Half done"]]);
  }));

test("a page's automatic place holds only in its own project and in a workstream that is there", () => {
  const place = { id: "p", session: "claude:a", project: "P", workstream: "w1", by: "session" as const, why: "", at: 1 };
  const see = (project: string | null, state: "active" | "archived" = "active") =>
    workspace(
      { tasks: [], projects: [], designations: [] } as unknown as Board,
      [{ key: "claude:a", agent: "claude", sessionId: "a", title: "A", project, cwd: project } as unknown as SessionView],
      [],
      {
        schema: "workstreams/1",
        revision: 1,
        workstreams: [{ id: "w1", project: "P", name: "One", state, position: 0 }],
        tasks: [],
        sessions: [],
        bindings: [],
        matches: [],
        suggestions: [],
      } as never,
      {},
      [],
      1,
      [],
      undefined,
      [place],
    ).placementOf("claude:a").source;
  assert.deepEqual([see("P"), see("Q"), see(null), see("P", "archived")], ["automatic", "folder", "none", "folder"]);
});

test("what waits is one question for each workstream, however many sessions it is about", () => {
  const row = (id: string, more: object) => ({
    id,
    session: `claude:${id}`,
    workstream: null,
    create: null,
    by: "session",
    why: "",
    waits: "suggest",
    at: 1,
    ...more,
  });
  const groups = waitingGroups({
    workstreams: [{ id: "w1", name: "Alpha", purpose: "First", hiddenFromAgents: false, madeBy: "owner", tasks: { total: 0, done: 0, blocked: 0, review: 0 } }],
    waiting: [
      row("a", { create: { name: "Docs", purpose: "Write" } }),
      row("b", { workstream: "w1" }),
      row("c", { create: { name: "docs", purpose: "" } }),
    ] as Organization["waiting"],
  });
  assert.deepEqual(
    groups.map((g) => [g.name, g.purpose, g.rows.map((r) => r.id)]),
    [
      ["Docs", "Write", ["a", "c"]],
      ["Alpha", "First", ["b"]],
    ],
  );
  assert.deepEqual(
    [placedBy({ by: "records", why: "" }), placedAs("session"), endedAs({ ended: null }), endedAs({ ended: "undone" })],
    ["Placed by its tasks.", "placed by its own word", "", "undone"],
  );
  // Turning it on says what the leader will see before the owner agrees to it.
  for (const next of ["suggest", "auto"] as const)
    assert.match(organizeEffects(next, "ask")[0], /leads this project's Team can list.*never sees a conversation/);
  assert.match(organizeEffects("off", "ask").join(" "), /stay where they were placed/);
  assert.deepEqual(Object.keys(ORGANIZE_SETTING), ["off", "suggest", "auto"]);
});

test("the panel asks once for each workstream, names what was placed, and says nothing in a project that never used it", async () => {
  const { OrganizationPanel, OrganizeSetting } = await vite.ssrLoadModule("/src/SessionOrganization.tsx");
  const now: Organization = {
    schema: "organization/1",
    project: "P",
    policy: "suggest",
    revision: 3,
    at: 1,
    leader: null,
    workstreams: [],
    sessions: [],
    waiting: [
      { id: "a", session: "claude:a", workstream: null, create: { name: "Docs", purpose: "Write" }, by: "session", why: "It says: docs", waits: "name", at: 1 },
    ],
    recent: [{ id: "p", at: 1, session: "claude:b", from: null, to: "gone", by: "records", author: null, approved: false, ended: null }],
    standing: 1,
    placed: { all: 1, automatic: 1 },
    moreSessions: 0,
  };
  const render = (more: Partial<Organization>) =>
    renderToStaticMarkup(
      createElement(OrganizationPanel, { now: { ...now, ...more }, busy: false, said: null, decide: async () => {}, nameOf: (k: string) => k, open() {} }),
    ).replaceAll("&#x27;", "'");
  const html = render({});
  for (const words of ["Docs", "New workstream", "Create and place", "Decline", "It says: docs", "agents can't see", "Undo", "An archived workstream"])
    assert.ok(html.includes(words), words);
  assert.equal(render({ policy: "off", waiting: [], recent: [], standing: 0 }), "");
  // Places older than the ones listed can still be taken back, all at once.
  assert.ok(!html.includes("Undo all"));
  assert.ok(render({ recent: [{ ...now.recent[0], ended: "archived" }], standing: 1 }).includes("Undo all"));
  // Undone by itself, a place that was moved to goes back where it was. All at once, nothing does.
  assert.ok(render({ recent: [{ ...now.recent[0], from: "elsewhere" }], standing: 1 }).includes("Undo all"));
  const setting = (settings: object) => renderToStaticMarkup(createElement(OrganizeSetting, { project: "P", settings, save() {} }));
  assert.equal(setting({ team: "off", organize: "off" }), "");
  assert.equal(setting({ team: "ask" }), "");
  assert.match(setting({ team: "ask", organize: "suggest" }), /Session organization.*Each place and each new workstream waits for you/);
});

test("a setting chosen in Team's dialog and not saved is there when the dialog is opened again, and gone once the setting changed elsewhere", async () => {
  const { OrganizeSetting } = await vite.ssrLoadModule("/src/SessionOrganization.tsx");
  const { unsaved } = await vite.ssrLoadModule("/src/team-unsaved.ts");
  const form = (organize: string, keptAs?: string) =>
    renderToStaticMarkup(createElement(OrganizeSetting, { project: "P", settings: { team: "ask", mode: "ask", organize }, save() {}, keptAs }));
  const chosen = (html: string) => html.match(/<option value="([^"]*)" selected="">/)?.[1];
  // The owner chose Auto over Off, and the dialog closed under it: a session was opened from its list.
  unsaved.set("organize:P", { about: "off", value: "auto", dropped: null });
  assert.equal(chosen(form("off", "organize:P")), "auto");
  assert.match(form("off", "organize:P"), /Not changed yet · Off to Auto/);
  // Project details holds its own, as it does for everything else in that form.
  assert.equal(chosen(form("off")), "off");
  // Meanwhile it was set to Suggest: the choice was made over something else, and isn't offered to be saved.
  const moved = form("suggest", "organize:P");
  assert.equal(chosen(moved), "suggest");
  assert.doesNotMatch(moved, /Not changed yet/);
  unsaved.set("organize:P", undefined);
});

test("a press on a decision is a press on its whole request, and sends that request", () => {
  const source = readFileSync(new URL("../web/src/SessionOrganization.tsx", import.meta.url), "utf8");
  assert.match(source, /subject: JSON\.stringify\(\[request, shown\]\),\s+onClick: \(\) => void decide\(request\),/);
  // Nothing else in the panel sends one, but "Undo all", whose question is about the revision it sends.
  assert.equal([...source.matchAll(/\bdecide\(/g)].length, 2);
  assert.match(
    source,
    /subject=\{`\$\{project\}:\$\{now\.revision\}`\}[\s\S]{0,400}decide\(\{ project, action: "undo", ids: "all", revision: now\.revision \}\)/,
  );
});

test("what is decided in Team goes the way of the room's every change: never by data that isn't current, and one at a time", async () => {
  const sent: TeamAction[] = [];
  let answer: () => void = () => {};
  const room = roomWindow(async (action) => {
    sent.push(action);
    await new Promise<void>((done) => {
      answer = done;
    });
    return { ok: true };
  });
  const toAuto: TeamAction = { to: "organize", project: "P", organize: "auto" };
  const place: TeamAction = { to: "organization", request: { project: "P", action: "approve", ids: ["a"] } };
  const reads = room.open();
  reads.begin()(true);
  // Another window turned it off, and this one's next read isn't answered: the setting that was left here isn't sent.
  reads.begin()(false);
  for (const action of [toAuto, place]) assert.equal(await room.press("P", action.to, action), false);
  assert.deepEqual(sent, []);
  assert.equal(room.sending("P").refused.at(-1)?.message, NOT_CURRENT);
  // Read again, it is. A second one isn't while the first is under way, nor before the room was read after it.
  reads.begin()(true);
  const first = room.press("P", "organize", toAuto);
  assert.equal(await room.press("P", "organization", place), false);
  answer();
  assert.equal(await first, true);
  assert.equal(await room.press("P", "organization", place), false);
  assert.deepEqual(sent, [toAuto]);

  // The page has no other way to send one, and what it draws of it can't be pressed while the room isn't current.
  const page = readFileSync(new URL("../web/src/TeamPage.tsx", import.meta.url), "utf8");
  assert.ok(!/api\.organize|setProjectOrganize/.test(page), "TeamPage.tsx sends one by itself");
  const { OrganizationPanel, OrganizeSetting } = await vite.ssrLoadModule("/src/SessionOrganization.tsx");
  const { unsaved } = await vite.ssrLoadModule("/src/team-unsaved.ts");
  unsaved.set("organize:P", { about: "off", value: "auto", dropped: null });
  const settings = { team: "ask", mode: "ask", organize: "off" };
  const now = {
    ...{ schema: "organization/1", project: "P", policy: "suggest", revision: 3, at: 1, leader: null, workstreams: [], sessions: [] },
    waiting: [{ id: "a", session: "claude:a", workstream: null, create: { name: "Docs", purpose: "" }, by: "session", why: "", waits: "name", at: 1 }],
    recent: [{ id: "p", at: 1, session: "claude:b", from: null, to: "gone", by: "records", author: null, approved: false, ended: null }],
    ...{ standing: 2, placed: { all: 2, automatic: 2 }, moreSessions: 0 },
  };
  const controls = (disabled: boolean) =>
    [
      createElement(OrganizeSetting, { project: "P", settings, save() {}, disabled, keptAs: "organize:P" }),
      createElement(OrganizationPanel, { now, busy: false, disabled, said: null, decide() {}, nameOf: (k: string) => k, open() {} }),
    ]
      .flatMap((drawn) => renderToStaticMarkup(drawn).match(/<button.*?<\/button>/g) ?? [])
      .filter((b) => /Change to Auto|Create and place|Decline|Undo/.test(b))
      .map((b) => /^<button[^>]* disabled=""/.test(b));
  assert.deepEqual(controls(true), [true, true, true, true, true]);
  assert.deepEqual(controls(false), [false, false, false, false, false]);
  unsaved.set("organize:P", undefined);
});

test("a decision that was done in part, or with something to know, is said to be done, with that", async () => {
  const [fetched, stored] = [globalThis.fetch, Object.getOwnPropertyDescriptor(globalThis, "localStorage")];
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem() {} } });
  const results: OrganizationResult[] = [
    { done: 0, skipped: [{ id: "a", reason: "It isn't waiting any more." }], notes: [] },
    { done: 1, skipped: [{ id: "a", reason: "It isn't waiting any more." }], notes: [] },
    { done: 1, skipped: [], notes: ["It is taken back. The workstream stays archived."] },
    { done: 2, skipped: [], notes: [] },
  ];
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: results.shift() }), { headers: { "content-type": "application/json" } });
  try {
    const room = roomWindow((action) => act(action, ""));
    const reads = room.open();
    const said = [];
    for (let i = 0; i < 4; i++) {
      reads.begin()(true);
      const done = await room.press("P", "organization", { to: "organization", request: { project: "P", action: "undo", ids: ["a"] } });
      said.push([done, ...room.sending("P").refused.map((r) => [r.message, r.done === true])]);
    }
    assert.deepEqual(said, [
      [false, ["It isn't waiting any more.", false]],
      [true, ["It isn't waiting any more.", true]],
      [true, ["It is taken back. The workstream stays archived.", true]],
      [true],
    ]);
  } finally {
    globalThis.fetch = fetched;
    if (stored) Object.defineProperty(globalThis, "localStorage", stored);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
