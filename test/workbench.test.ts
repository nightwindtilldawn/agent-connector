import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Board, RequestView, SessionView, WorkstreamsSnapshot } from "../src/api-types.ts";
import type { ConversationItem } from "../src/agents/types.ts";
import type { StopStatus } from "../src/messaging/integration.ts";
import { api, type StopStatus as PageStopStatus } from "../web/src/api.ts";
import { emptyDraft } from "../web/src/taskForms.ts";
import { watchQuery } from "../web/src/watchQuery.ts";
import { inspectorObjective, workspace } from "../web/src/workspace.ts";

test("the task inspector omits only objectives that repeat the heading", () => {
  const title = "Take card payments";
  for (const objective of [title, "Take card payments.", " TAKE  card\tPAYMENTS \n !? ", "Take card payments…", "take card payments。", "  "]) {
    assert.equal(inspectorObjective({ title, objective }), null);
  }
  assert.equal(inspectorObjective({ title: title + ":", objective: title }), null);
  for (const [heading, objective] of [
    ["Use C", "Use C#."],
    ["Set threshold to 50", "Set threshold to 50%"],
    ["Remove temp", "Remove temp/*"],
    ["Use C++", "Use C."],
  ]) {
    assert.equal(inspectorObjective({ title: heading, objective }), objective);
  }
  for (const objective of [
    "Take card payments in EUR.",
    "Take card payments.\nKeep the receipt.",
    "Take card-payments",
    "Take cardpayments",
    "  Take  cash!  ",
  ]) {
    assert.equal(inspectorObjective({ title, objective }), objective);
  }
});

test("a slow read survives a burst of changes and cannot replace the next conversation", async () => {
  const changes = new EventTarget();
  const reads: Array<(text: string) => void> = [];
  const seen: string[] = [];
  const watch = () =>
    watchQuery(
      changes,
      () => new Promise<string>((resolve) => reads.push(resolve)),
      (text) => seen.push(text),
    );
  const first = watch();
  for (let i = 0; i < 4; i++) changes.dispatchEvent(new Event("change"));
  assert.equal(reads.length, 1);
  reads[0]("A");
  await Promise.resolve();
  assert.deepEqual(seen, ["A"]);
  assert.equal(reads.length, 2);
  first();
  const second = watch();
  reads[2]("B");
  await Promise.resolve();
  reads[1]("late A");
  await Promise.resolve();
  assert.deepEqual(seen, ["A", "B"]);
  second();
});

// Load the real components with the workbench's JSX and image transforms.
const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { RequestCard } = await vite.ssrLoadModule("/src/RequestCard.tsx");
const { Transcript } = await vite.ssrLoadModule("/src/Transcript.tsx");
const { SessionFooter } = await vite.ssrLoadModule("/src/ReplyBox.tsx");

test("the inspector displays the last Markdown block inline and purged content has no copy or expand action", async () => {
  const { MessageContent } = await vite.ssrLoadModule("/src/Messages.tsx");
  const text = "A paragraph.\n\n".repeat(80) + "\n\n```ts\n<constant>\n```\n\n**Final paragraph**";
  const html = renderToStaticMarkup(createElement(MessageContent, { text }));
  const inline = html.split("<dialog")[0];
  assert.match(inline, /&lt;constant&gt;/);
  assert.match(inline, /<strong>Final paragraph<\/strong>/);
  assert.match(inline, /Copy message/);
  assert.doesNotMatch(inline, />Expand</);
  const rich = renderToStaticMarkup(
    createElement(MessageContent, { text: text + "\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n~~~mermaid\ngraph TD\nA --> B\n~~~" }),
  );
  assert.equal(rich.match(/<table\b/g)?.length, 1);
  assert.equal(rich.match(/<figure\b/g)?.length, 1, "a closed message reader builds no second diagram");
  assert.doesNotMatch(rich, /<dialog/);
  const purged = renderToStaticMarkup(createElement(MessageContent, { text: null }));
  assert.match(purged, /Content unavailable/);
  assert.doesNotMatch(purged, /button|dialog/);
});

test("identically named workstreams in sibling projects are distinct during selection and review", async () => {
  const { PlaceSessions } = await vite.ssrLoadModule("/src/Workstreams.tsx");
  const roots = ["C:/east/source/shop", "C:/west/source/shop"];
  const board = { tasks: [], projects: [], designations: [] };
  const workstreams = roots.map((project, i) => ({ id: "w" + i, name: "Release", project, state: "active" }));
  const layout = { schema: "workstreams/1", revision: 1, workstreams, tasks: [], sessions: [], bindings: [], matches: [], suggestions: [] };
  const view = workspace(board as unknown as Board, [], [], layout as unknown as WorkstreamsSnapshot);
  const html = renderToStaticMarkup(
    createElement(PlaceSessions, { view, shared: true, start: "w1", keys: ["x"], picked: ["x"], saves: true, locked: false, place() {} }),
  );
  assert.ok(html.includes("shop · east\\source / Release"));
  assert.ok(html.includes("shop · west\\source / Release"));
  assert.ok(html.includes("Each chosen session will show under shop · west\\source / Release"));
  assert.equal(view.projects[0].id, roots[0]);
});

test("a move tells sessions of one title apart, and waits for a review when a chosen one can't be moved from there any more", async () => {
  const { PlaceSessions } = await vite.ssrLoadModule("/src/Workstreams.tsx");
  const project = "C:\\synthetic\\alpha";
  const keys = ["claude:one", "claude:two"];
  const rows = keys.map((key) => ({ key, agent: "claude", sessionId: key.slice(7), state: "idle", title: "Same title", cwd: project, project, updatedAt: 1 }));
  const board = { tasks: [], projects: [], designations: [] };
  const layout = { schema: "workstreams/1", revision: 1, workstreams: [], tasks: [], sessions: [], bindings: [], matches: [], suggestions: [] };
  const view = workspace(board as unknown as Board, rows as unknown as SessionView[], [], layout as unknown as WorkstreamsSnapshot);
  const props = { view, shared: true, start: "general:" + project, picked: keys, saves: true, locked: false, place() {} };
  const render = (now: string[]) => renderToStaticMarkup(createElement(PlaceSessions, { ...props, keys: now }));
  const move = /<button[^>]*>Review move<\/button>/;

  const html = render(keys);
  for (const key of keys) assert.ok(html.includes(`aria-label="Move Same title · ${key}"`) && html.includes(`<code title="${key}">${key}</code>`), key);
  assert.doesNotMatch(html.match(move)![0], /aria-disabled/);
  assert.doesNotMatch(html, /Review again/);

  const changed = render(keys.slice(0, 1));
  assert.match(changed, /2 of 2 chosen/);
  assert.match(changed.match(move)![0], /aria-disabled="true"/);
  assert.match(changed, /None is moved until you review them again/);
  assert.match(changed, /Review again/);
});

test("a new task that may be another window's, or was changed, is placed only after its present place was shown", async () => {
  const { TaskFormBody } = await vite.ssrLoadModule("/src/TaskForms.tsx");
  const project = "C:\\synthetic\\alpha";
  const tasks = [{ id: "a", title: "Shown title", project, revision: 3, createdAt: 5, status: "open", dependencies: [] }];
  const workstreams = [
    { id: "one", name: "One" },
    { id: "two", name: "Two" },
  ];
  const task = { project, id: "a", createdAt: 5, expectedTaskRevision: 3 };
  const reviewed = { revision: 7, task, from: { workstream: "two", milestone: "First" } };
  const render = (basis: object | null, revision = 7) => {
    const form = { kind: "new", base: null, draft: { ...emptyDraft(project), id: "a" }, stream: "one", milestone: "", conflicts: [], taken: [] };
    const state = { form: { ...form, step: "unplaced", unsure: null, added: true, basis, message: null }, tasks, outcome: null };
    const places = [{ id: "one", name: "One", project }];
    const props = { forms: {}, state, projects: [], places, grouping: { revision, tasks: [], workstreams }, refresh() {}, close() {} };
    return renderToStaticMarkup(createElement(TaskFormBody, props));
  };
  const place = (html: string) => html.match(/<button[^>]*>Place the task<\/button>/)![0];
  for (const html of [render(null), render(reviewed, 8), render({ ...reviewed, task: { ...task, expectedTaskRevision: 2 } })]) {
    assert.match(html, /Review where this task is first/);
    assert.match(place(html), /aria-disabled="true"/);
    assert.match(html, /Leave it where it is/);
  }
  const html = render(reviewed);
  assert.doesNotMatch(html, /Review where this task is first/);
  assert.match(html.replaceAll("<!-- -->", ""), /a · Rev 3 · Shown title\. It is shown in “Two”, milestone “First”\./);
  assert.doesNotMatch(place(html), /aria-disabled/);
});

test("a project's settings, guidelines and roles are the board's own controls, and an older engine is offered only what it keeps", async () => {
  const { ProjectSettings } = await vite.ssrLoadModule("/src/ProjectSettings.tsx");
  const project = "C:\\synthetic\\alpha";
  const current = { project, mode: "allow", offers: "designated", acceptance: "owner", reviewSeparation: "session", reviewTrust: "corroborated" };
  const role = { id: "reviewer", label: "Reviewer", summary: "Reviews.", actions: ["review"], exclusive: false };
  const listed = { list: { schema: "guidelines/1", projects: [] }, problem: null };
  const render = (board: object, guidelines: object = listed, id = project) => {
    const props = { id, name: "Storefront", board: { tasks: [], ...board }, input: [], changes: new EventTarget(), guidelines, act() {} };
    return renderToStaticMarkup(createElement(ProjectSettings, props)).replaceAll("<!-- -->", "");
  };
  const picker = (html: string, label: string) => html.match(new RegExp("<button([^>]*)><span>" + label + "</span>"))?.[1];
  const LABELS = ["Task offers", "Reviewer", "Review trust", "Completion"];
  const now = render({ projects: [current], designations: [], roles: [role] });
  for (const label of ["Agent claims", ...LABELS]) assert.doesNotMatch(picker(now, label) ?? "disabled", /disabled/, label);
  for (const text of ["Agent claims", "Project roles", "None saved", "Review &amp; completion"]) assert.ok(now.includes(text), text);
  assert.match(
    now,
    /Storefront<\/h2>.*Full project directory.*Collaboration.*Allow.*Owner \+ designated.*Project roles.*Guidelines.*Another session.*Corroborated/,
  );
  assert.ok(now.includes(project));
  const strict = render({
    projects: [{ ...current, acceptance: "owner-after-review", reviewSeparation: "integration", reviewTrust: "routing" }],
    designations: [],
    roles: [],
  });
  assert.match(strict, /Another integration.*Routing or higher.*Owner \+ review/);
  assert.doesNotMatch(strict, /Edit policies|<select/);
  assert.doesNotMatch(now, /Manage on planning board/i);
  assert.doesNotMatch(now, /data-mode-change/, "nothing is about to change");

  // Off: the setting itself can be changed, and the rest says why it can't.
  const off = render({ projects: [{ ...current, mode: "off" }], designations: [], roles: [role] });
  assert.doesNotMatch(picker(off, "Agent claims")!, /disabled/);
  for (const label of LABELS) assert.match(picker(off, label)!, /disabled/, label);
  assert.match(off, /Set Ask or Allow to change offers/);
  assert.doesNotMatch(off, /Give role/);

  // An engine from before offers, reviews, roles and guidelines: its one setting, and what needs a restart.
  const older = render({ projects: [{ project, mode: "ask" }] }, { list: null, problem: "unavailable" });
  assert.ok(picker(older, "Agent claims"));
  for (const label of LABELS) assert.equal(picker(older, label), undefined, label);
  assert.match(older, /Task offers.*Unavailable.*Review settings.*Unavailable/);
  assert.match(older, /Restart Agent Connector to give roles/);
  assert.match(older, /Restart Agent Connector to write guidelines/);
  // A list that can't be read is an error, not an older engine.
  assert.match(render({ projects: [current], designations: [], roles: [] }, { list: null, problem: "failed" }), /Couldn’t load the guidelines/);
  assert.match(render({ projects: [], designations: [], roles: [] }, listed, ""), /Tasks without a project have no project roles or guidelines/);
});

test("the role picker offers a role that is part of Team only in a project the board names for it", async () => {
  const { rolesFor } = await import("../web/src/roles-view.ts");
  const settings = { mode: "allow", offers: "designated", acceptance: "owner", reviewSeparation: "session", reviewTrust: "corroborated" };
  const off = "C:\\synthetic\\alpha";
  const on = "C:\\synthetic\\beta";
  const roles = [
    { id: "lead", label: "Leader", summary: "Offers.", actions: ["offer"], exclusive: true },
    { id: "lead-of-team", label: "Team leader", summary: "Leads a run.", actions: ["offer", "oversee"], exclusive: true, team: true as const },
    { id: "check", label: "Reviewer", summary: "Reviews.", actions: ["review"], exclusive: false },
  ];
  const board = {
    tasks: [],
    designations: [],
    roles,
    projects: [
      { ...settings, project: off, team: "off" },
      { ...settings, project: on, team: "ask" },
    ],
    teamRoles: { [on]: ["lead-of-team"] },
  };
  const options = (id: string) => rolesFor(board, id).map((r) => r.id);
  // Team is off in the first project: the engine would refuse the Team role there, so it isn't offered.
  assert.deepEqual(options(off), ["lead", "check"]);
  assert.deepEqual(options(on), ["lead", "lead-of-team", "check"]);
});

test("a task can be offered where the board offers it: Ready, in a project that isn't Off, and reserved for no session", async () => {
  const { canOffer } = await vite.ssrLoadModule("/src/BoardOffers.tsx");
  const ready = { column: "ready", project: "C:\\synthetic\\alpha", reservedFor: null };
  assert.equal(canOffer(ready, "ask"), true);
  assert.equal(canOffer(ready, "off"), false);
  for (const change of [{ column: "waiting" }, { project: null }, { reservedFor: "claude:one" }])
    assert.equal(canOffer({ ...ready, ...change }, "allow"), false);
});

test("operations show their exact scope, and only the desktop app's page offers to approve", async () => {
  const { OperationsPanel, hasOperations, pendingOperations } = await vite.ssrLoadModule("/src/OperationApprovals.tsx");
  const request = {
    id: "5f0c2a1b-0000-4000-8000-000000000000",
    operation: "rehearsal",
    title: "A made-up run",
    summary: "Runs nothing.",
    billing: "Included usage only.",
    digest: "sha256-synthetic",
    state: "pending",
    uses: [{ name: "probe", label: "One probe" }],
    binds: [{ name: "rev", label: "Revision", value: "abc123" }],
    approvalMs: 3_600_000,
    createdAt: 1,
    expiresAt: 2,
    decidedAt: null,
    validUntil: null,
    endedAt: null,
    steps: [],
  };
  const approved = { ...request, id: "6f0c2a1b", state: "approved", validUntil: 3 };
  const closed = { ...request, id: "7f0c2a1b", state: "expired", endedAt: 3 };
  const shown = (canApprove: boolean, problem: string | null = null) => ({ view: { canApprove, open: [request, approved], closed: [closed] }, problem });
  const render = (operations: object) => renderToStaticMarkup(createElement(OperationsPanel, { changes: new EventTarget(), operations }));

  const pending = render({ ...shown(true), busy: { id: request.id, action: "decline" } });
  assert.match(pending, /<button[^>]*aria-busy="true"[^>]*><span[^>]*><\/span>Decline<\/button>/);
  assert.match(pending, /<button[^>]*disabled=""[^>]*>Approve this run<\/button>/);
  assert.match(pending, /<button[^>]*disabled=""[^>]*>Revoke approval<\/button>/);
  const app = render(shown(true));
  for (const text of ["Approve this run", "Decline", "Revoke approval", request.id, request.digest, "abc123", request.billing, "it lasts 1 h", "Earlier (1)"])
    assert.ok(app.includes(text), text);
  const browser = render(shown(false));
  assert.doesNotMatch(browser, /Approve this run/);
  assert.match(browser, /To approve this, open the Workbench in the Agent Connector app\./);
  assert.match(browser, /Decline/);
  assert.match(browser, /Revoke approval/);
  assert.equal(pendingOperations(shown(true)), 1, "an approval that runs is not waiting");

  // What was read stays, and says it may be old. Nothing read is never taken for nothing waiting.
  assert.match(render(shown(true, "unavailable")), /Couldn’t refresh these/);
  const unread = { view: null, problem: "unavailable" };
  assert.match(render(unread), /couldn’t be loaded, so whether one is waiting for you isn’t known/);
  assert.equal(hasOperations(unread), true);
  for (const problem of ["missing", null]) assert.equal(hasOperations({ view: null, problem }), false);
});

test("the limits inspector distinguishes shared credit contributions, balances and missing data", async () => {
  const { LimitsPanel } = await vite.ssrLoadModule("/src/Limits.tsx");
  const render = (props: object) => renderToStaticMarkup(createElement(LimitsPanel, { inspector: true, quotas: [], onRead() {}, ...props }));
  const limits = (error?: string, resetAt: number | null = null) =>
    render({
      quotas: [
        {
          agent: "other-provider",
          windows: [
            { id: "credits", name: "Shared credits", usedPercent: 90, resetAt },
            { id: "product:cli", name: "of which CLI", usedPercent: 75, resetAt: null },
          ],
          balances: [{ id: "usd", label: "Wallet", amount: 5, currency: "USD" }],
          error,
        },
      ],
    });
  const html = limits();
  for (const label of ["other-provider", "10% remaining", "75% of shared credits", "$5.00"]) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /25% remaining/);
  assert.match(limits("offline"), /Showing older numbers\./);
  for (const stale of [limits("offline"), limits(undefined, 1)]) {
    assert.match(stale, /90% used at last reading/);
    assert.doesNotMatch(stale, /10% remaining/);
  }
  assert.match(render({ loading: true }), /Reading limits/);
  assert.match(render({}), /No plan limits available/);
  assert.match(render({ unavailable: true }), /Could not load plan limits/);
});

test("Sessions collapses details before navigation, protecting the center even at extreme saved widths", async () => {
  const { paneLayout, rightPanelBounds } = await vite.ssrLoadModule("/src/ResizeHandle.tsx");
  for (const preferred of [48, 200, 300, 480]) {
    for (const width of [320, 360, 390, 519, 520, 640, 720, 839, 840, 960, 1280]) {
      const { available, sidebar, sideDrawer, detailsDrawer } = paneLayout(width, preferred, Math.min(200, preferred));
      assert.equal(available + sidebar, width);
      assert.equal(sideDrawer, sidebar === 0);
      assert.ok(available - (detailsDrawer ? 0 : rightPanelBounds(available).max) >= 320);
      if (width >= preferred + 540) {
        assert.equal(sidebar, preferred);
        assert.equal(detailsDrawer, false);
      }
    }
  }
  assert.equal(paneLayout(720, 300, 200).available, 420);
  assert.equal(paneLayout(390, 300, 200).sideDrawer, true);
});

test("right panel bounds reserve the center after accounting for the sidebar", async () => {
  const { rightPanelBounds } = await vite.ssrLoadModule("/src/ResizeHandle.tsx");
  const wide = rightPanelBounds(1400 - 300);
  assert.deepEqual([wide.min, wide.reset, wide.max], [220, 300, 560]);
  assert.equal(rightPanelBounds(960 - 300).max, 340);
  for (const sidebar of [48, 300, 480]) {
    const room = 720 - sidebar;
    const { min, max } = rightPanelBounds(room);
    assert.ok(min > 0 && min < max);
    assert.ok(room - max >= Math.min(320, room / 2));
  }
});
test("responsibilities follow claims and exact reviews, with project grants separately identified", async () => {
  const { ProjectRoles } = await vite.ssrLoadModule("/src/ScopeControls.tsx");
  const { Responsibilities, responsibilities } = await vite.ssrLoadModule("/src/Responsibilities.tsx");
  const t = { id: "t", title: "Inside", claim: { holder: "provider:owner", id: "c" }, proposal: { id: "p", claim: "c", revision: 2 } };
  const review = { task: "t", reviewer: "other:r", id: "r", claim: "c", proposal: "p", revision: 2, state: "active", counts: null };
  const grant = { id: "g", session: "other:lead", state: "live", label: "Leader", project: "A", actions: [{ action: "offer", usable: false }] };
  const render = (board: object, project = "A") =>
    renderToStaticMarkup(
      createElement(Responsibilities, {
        work: responsibilities(
          [t],
          [review, { ...review, id: "history", proposal: "old", state: "approved", counts: false }, { ...review, task: "outside", reviewer: "wrong" }],
        ),
        identity: (id: string) => id,
        inspect() {},
      }),
    ) +
    (project
      ? renderToStaticMarkup(createElement(ProjectRoles, { project, board, identity: String, face: () => null, titleOf: String, provider: String }))
      : "");
  const html = render({
    roles: [],
    designations: [grant, { ...grant, session: "other:wrong", project: "B" }, { ...grant, session: "other:ended", state: "ended" }],
  });
  assert.match(
    html,
    /Claim holders.*provider:owner.*Reviewers.*other:r.*In review.*Earlier reviews.*Advisory now.*old.*Project roles.*Leader.*other:lead.*offer.*unavailable/,
  );
  assert.doesNotMatch(html, /wrong|other:ended|Give role/);
  assert.match(render({}), /Roles unavailable/);
  assert.match(render({ roles: [], designations: [] }), /No live project roles/);
  assert.doesNotMatch(render({}, ""), /Project roles/);
});

test("the workbench reads every integration Stop result, including older replies without the optional note", async () => {
  const real = globalThis.fetch;
  const kept = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "0".repeat(64) } });
  try {
    const results: StopStatus[] = [
      { state: "waiting" },
      { state: "refused", reason: "No active turn" },
      { state: "stopped" },
      { state: "stopped", holdsInput: true, note: "Type in the session first." },
    ];
    for (const result of results) {
      globalThis.fetch = async (url) => {
        assert.equal(url, "/api/v1/sessions/fixture%3As/stop/id");
        return Response.json(result);
      };
      const answer: PageStopStatus = await api.stopStatus("fixture:s", "id");
      assert.deepEqual(answer, result);
    }
  } finally {
    globalThis.fetch = real;
    if (kept) Object.defineProperty(globalThis, "localStorage", kept);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("an active session can be stopped independently of whether it accepts replies", () => {
  for (const kind of ["composer", "readonly", "offline"]) {
    for (const working of [false, true]) {
      for (const canStop of [false, true]) {
        const session = { key: "fixture:s", agent: "fixture", canStop, reply: { kind, title: "No replies" } };
        const html = renderToStaticMarkup(createElement(SessionFooter, { session, working }));
        assert.equal(html.includes("Stop fixture&#x27;s turn"), working && canStop);
        assert.equal(html.includes("<textarea"), kind === "composer");
        assert.equal(html.includes("No replies"), kind !== "composer");
      }
    }
  }
});

test("the reply footer blocks unverifiable composers while retaining offline notes and supported controls", async () => {
  const { openDb } = await import("../src/db.ts");
  const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
  const db = openDb(":memory:");
  try {
    const { ClaudeChannel } = await import("../src/claude-channel.ts");
    const channel = new ClaudeChannel("unused");
    const registry = workbenchIntegrations(db, { claude: channel, deepseek: channel, antigravity: channel });
    function footer(agent: string, reachable: boolean, state = "idle") {
      const session = { key: agent + ":s", sessionId: "s", agent, reachable, state };
      const reply = registry.get(agent)?.workbench?.footer?.(session as any);
      return renderToStaticMarkup(createElement(SessionFooter, { session: { ...session, reply }, working: true }));
    }
    assert.match(footer("claude", false, "closed"), /Copy resume command/);
    assert.match(footer("claude", false), /plugin isn&#x27;t loaded/);
    assert.match(footer("claude", true), /Billing cannot be verified/);
    assert.match(footer("codex", true, "closed"), /Billing cannot be verified/);
    assert.match(footer("codex", false), /Codex isn&#x27;t installed/);
    assert.match(footer("deepseek", true), /Billing cannot be verified/);
    assert.match(footer("deepseek", false), /Not open in DeepSeek Harness/);
    assert.match(footer("deepseek", false), /Replies stay disabled/);
    assert.doesNotMatch(footer("deepseek", false), /open it there to reply/i);
    assert.match(footer("antigravity", true, "closed"), /Billing cannot be verified/);
    assert.match(footer("antigravity", false), /Antigravity reply helper is offline/);
    assert.match(footer("grok", false, "closed"), /Session ended · Grok CLI/);
    assert.match(footer("grok-bot", false), /Read-only session · Grok Bot/);
    assert.match(footer("fixture", true), /Reply to fixture/);
  } finally {
    db.close();
  }
});

const request: RequestView = {
  id: "r1",
  sessionId: "s1",
  agent: "codex",
  createdAt: 1,
  kind: "permission",
  toolName: "Bash",
  summary: "Run tests",
  questions: [],
};

function card(overrides: Partial<RequestView> = {}) {
  return renderToStaticMarkup(createElement(RequestCard, { request: { ...request, ...overrides } }));
}

test("plugin receipts show the request and its actual status, never a second decision or an assumed thread answer", () => {
  for (const kind of ["permission", "question"] as const)
    for (const state of ["queued", "delivered", "uncertain"] as const) {
      const reason = "Plugin status " + state;
      const html = card({
        agent: "deepseek",
        kind,
        summary: "Review the export",
        questions: [{ question: "Which format?", options: [], multiSelect: false }],
        delivery: { state, reason, answers: {} },
      });
      assert.doesNotMatch(html, /<button|<input|<textarea|Your answers|Recorded in this thread|Waiting for the thread/);
      assert.match(html, />Review the export</);
      assert.ok(html.includes(reason));
      assert.match(html, /role="status"/);
    }
  const html = card({
    kind: "question",
    questions: [{ question: "Which format?", options: [], multiSelect: false }],
    delivery: { state: "queued", answers: { "Which format?": { selected: ["CSV"] } } },
  });
  assert.match(html, /Waiting for the thread/);
  assert.match(html, />CSV</);
  assert.doesNotMatch(html, /<button|<input/);
});

test("a permission card identifies the agent and offers persistent approval only with a rule", () => {
  const html = card();
  assert.match(html, /aria-label="Codex waits for you: Bash, Run tests"/);
  assert.match(html, />Allow once</);
  assert.match(html, />Deny</);
  assert.doesNotMatch(html, /Always allow/);
  assert.match(card({ agent: "claude", alwaysRule: "Bash(npm test:*)" }), /Always allow <code>Bash\(npm test:\*\)<\/code>/);
});

test("an unfamiliar provider keeps its identity and uses the same one-time decision controls", () => {
  const html = card({ agent: "fixture" });
  assert.match(html, /aria-label="fixture waits for you: Bash, Run tests"/);
  assert.match(html, /class="agent-logo-fallback"/);
  assert.match(html, /class="ui-button ui-button--primary"[^>]*>Allow once</);
  assert.match(html, /class="ui-button ui-button--danger-quiet"[^>]*>Deny</);
  assert.doesNotMatch(html, /Always allow/);
});

test("request decisions use the shared contrast pairs and fields, with space for a long approval scope", () => {
  const permission = card({ alwaysRule: "Bash(npm test:*)" });
  assert.match(permission, /class="ui-button ui-button--primary"[^>]*>Allow once</);
  assert.match(permission, /class="ui-button ui-button--danger-quiet"[^>]*>Deny</);
  assert.match(permission, /class="ui-button ui-button--wrap"[^>]*><span>Always allow <code>Bash/);
  const plan = card({ kind: "plan", plan: "**Read this**" });
  assert.match(plan, /class="ui-input"[^>]*aria-label="Feedback for the plan"/);
  assert.match(plan, /ui-button--wrap"[^>]*>Approve and auto-accept edits/);
  assert.match(plan, /Exactly as written/);
});

test("a question card displays choices and a custom answer field and requires an answer before sending", () => {
  const html = card({ kind: "question", questions: [{ question: "Which model?", options: [{ label: "Model A" }], multiSelect: false }] });
  assert.match(html, /class="ui-checkbox ui-checkbox--long"><input[^>]*type="radio"/);
  const multi = card({ kind: "question", questions: [{ question: "Which models?", options: [{ label: "Model A" }], multiSelect: true }] });
  assert.match(multi, /class="ui-checkbox ui-checkbox--long"><input[^>]*type="checkbox"/);
  assert.match(html, />Model A</);
  assert.match(html, /aria-label="Other answer to: Which model\?"/);
  assert.match(html, /class="ui-input"/);
  assert.match(html, /<button[^>]*disabled[^>]*>Send answers</);
  assert.match(html, />Skip</);
});

test("queued answers with unverified billing keep dismissal available while hook questions stay interactive", () => {
  const questions = [{ question: "Choose one", options: [{ label: "Option" }], multiSelect: false }];
  const blocked = card({ kind: "question", questions, answerBlocked: "Unverified turn" });
  assert.match(blocked, /Unverified turn/);
  assert.match(blocked, /<fieldset[^>]*disabled/);
  assert.match(blocked, /<button(?![^>]*disabled)[^>]*>Skip</);
  assert.doesNotMatch(card({ agent: "claude", kind: "question", questions }), /<fieldset[^>]*disabled/);
});

test("a plan card displays the plan, feedback field and approval choices", () => {
  const html = card({ agent: "claude", kind: "plan", plan: "Review the diff" });
  assert.match(html, />Review the diff</);
  assert.match(html, /aria-label="Feedback for the plan"/);
  for (const action of ["Keep planning", "Approve", "Approve and auto-accept edits"]) assert.ok(html.includes(`>${action}</button>`));
});

function transcript(items: ConversationItem[], mode: "default" | "raw") {
  const d = { isOpen: (_id: string, byDefault: boolean) => byDefault, toggle() {} };
  return renderToStaticMarkup(createElement(Transcript, { items, mode, live: false, d }));
}

test("completed calls appear as a collapsed group by default and with their own output in raw mode", () => {
  const items: ConversationItem[] = [
    { id: "a", role: "assistant", tool: { name: "Bash", input: "echo first" } },
    { id: "b", role: "assistant", tool: { name: "Bash", input: "echo second" } },
    { id: "c", role: "tool", text: "first result" },
    { id: "d", role: "tool", text: "second result" },
  ];
  const grouped = transcript(items, "default");
  assert.match(grouped, /Ran 2 commands/);
  assert.match(grouped, /aria-expanded="false"/);
  assert.doesNotMatch(grouped, /first result|second result/);
  const raw = transcript(items, "raw");
  assert.doesNotMatch(raw, /Ran 2 commands/);
  assert.match(raw, />echo first<.*?>first result<.*?>echo second<.*?>second result</s);
});

test("a long assistant message renders through its final Markdown paragraph", () => {
  const words = "review ".repeat(700);
  const html = transcript([{ id: "long", role: "assistant", text: `${words}\n\n**Final recommendation**` }], "default");
  assert.ok(html.includes(words.trimEnd()));
  assert.match(html, /<strong>Final recommendation<\/strong>/);
});
import { frame } from "../src/messaging/framing.ts";
test("a complete Agent Connector envelope displays a frame card and an incomplete envelope remains ordinary text", () => {
  const id = "m-0123456789ab";
  const raw = frame({
    id,
    fromAgent: "Codex",
    fromTitle: "Workbench",
    text: "Please review <script> literally.",
    requireReply: true,
    replyTool: "send_message",
  });
  const render = (text: string) => transcript([{ id: "entry", role: "user", text }], "default");
  const html = render(raw);
  assert.match(html, /Agent Connector frame/);
  assert.match(html, /Original frame/);
  assert.match(html, /Please review &lt;script&gt; literally/);
  assert.doesNotMatch(render(raw.slice(0, -3)), /transcript-message/);
});
test("message rows and session filters distinguish duplicate titles and unlisted sessions", async () => {
  const { messageSessionNames } = await vite.ssrLoadModule("/src/Messages.tsx");
  const people = new Map(["a", "b", "c", "d"].map((sessionId) => ["claude:" + sessionId, { agent: "claude", sessionId }]));
  const sessions = [
    { key: "claude:a", title: "Review" },
    { key: "claude:b", title: "Different title" },
  ];
  const { name, ambiguous } = messageSessionNames(people, sessions, { "claude:b": { name: "Review" } });
  assert.deepEqual([...people.values()].map(name), ["Review (1)", "Review (2)", "Claude Code session (1)", "Claude Code session (2)"]);
  assert.equal(ambiguous.size, 4);
});

test("only runtime-observed delivery uses an icon alone in the inbox", async () => {
  const { DeliveryStatus } = await vite.ssrLoadModule("/src/Messages.tsx");
  const render = (state: string, compact: boolean) => renderToStaticMarkup(createElement(DeliveryStatus, { state, compact }));
  const delivered = render("observed", true);
  assert.match(delivered, /class="sr-only">Delivered</);
  assert.match(delivered, /The recipient runtime recorded this message/);
  assert.match(render("observed", false), /<span>Delivered<\/span>/);
  for (const [state, label] of Object.entries({
    held: "Needs approval",
    accepted: "Accepted",
    queued: "Queued",
    failed: "Failed",
    uncertain: "Uncertain",
    denied: "Denied",
    expired: "Expired",
  })) {
    assert.ok(render(state, true).includes("<span>" + label + "</span>"), state);
  }
});
