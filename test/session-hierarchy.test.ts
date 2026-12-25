// Session hierarchy: subordinate agent sessions (sub-agents) recorded from the
// agents' own logs, nested in the sidebar, kept out of messaging, and counted
// once. Hand-made transcripts in a temporary folder, never the user's agents.
import "./empty-homes.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "ac-hierarchy-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");

const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { claude } = await import("../src/agents/claude.ts");
const { codex, codexSpawn } = await import("../src/agents/codex.ts");
const { listSessions, summary } = await import("../src/queries.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { Integrations } = await import("../src/messaging/integration.ts");
const { ownerKey, guardSessions, ledgerOwners, participation, SUBORDINATE_REFUSAL, UNKNOWN_OWNER } = await import("../src/session-hierarchy.ts");
const {
  sessionTree,
  pruneTree,
  withoutSubtrees,
  ancestorsOf,
  someUnder,
  sessionName,
  descendantCount,
  byStart,
  rowLabel,
  distinctLabels,
  rowState,
  nextShown,
  withDepth,
} = await import("../web/src/sessionTree.ts");
type Agent = import("../src/agents/types.ts").Agent;
type SessionSource = import("../src/messaging/integration.ts").SessionSource;

const jsonl = (...lines: object[]) => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";

// ---- what the engine stores ----

test("ownerKey: an owner is stored as its session key; a broken or self reference still marks the session subordinate", () => {
  const child = { agent: "codex", sessionId: "c" };
  assert.equal(ownerKey(child, undefined), undefined, "not subordinate");
  assert.equal(ownerKey(child, { agent: "codex", sessionId: "p" }), "codex:p");
  assert.equal(ownerKey(child, { agent: "claude", sessionId: "p:with:colons" }), "claude:p:with:colons", "another agent's session, unambiguous");
  for (const broken of [
    "unknown",
    { agent: "codex", sessionId: "c" }, // itself
    { agent: "bad id!", sessionId: "p" },
    { agent: "codex", sessionId: "" },
    { agent: "codex", sessionId: "p\nq" },
    { agent: "codex", sessionId: "x".repeat(201) },
    { agent: "codex", sessionId: 7 },
    null,
  ])
    assert.equal(ownerKey(child, broken as any), UNKNOWN_OWNER, JSON.stringify(broken));
});

test("Codex: only a spawned thread is subordinate; the reviewer and a conversation aren't", () => {
  assert.deepEqual(
    codexSpawn({ source: { subagent: { thread_spawn: { parent_thread_id: "p", agent_nickname: "Euler", agent_path: "/root/m5_merge_review" } } } }),
    {
      parent: { agent: "codex", sessionId: "p" },
      role: { task: "M5 merge review", nickname: "Euler" },
      name: "M5 merge review · Euler",
    },
  );
  assert.deepEqual(codexSpawn({ source: { subagent: { thread_spawn: { depth: 1 } } } }), { parent: "unknown", role: {} }, "no owner named: still subordinate");
  // A nickname alone (no task path): the name is the nickname, with whitespace made one line.
  assert.deepEqual(codexSpawn({ source: { subagent: { thread_spawn: { parent_thread_id: "p", agent_nickname: " Ada\n" } } } }), {
    parent: { agent: "codex", sessionId: "p" },
    role: { nickname: "Ada" },
    name: "Ada",
  });
  assert.equal(codexSpawn({ source: { subagent: { other: "guardian" } } }), undefined, "the approval reviewer");
  assert.equal(codexSpawn({ source: "vscode" }), undefined);
  assert.equal(codexSpawn({}), undefined);
});

const T = {
  parent: "aaaaaaaa-0000-0000-0000-000000000001",
  child: "aaaaaaaa-0000-0000-0000-000000000002",
  grandchild: "aaaaaaaa-0000-0000-0000-000000000003",
  reviewer: "aaaaaaaa-0000-0000-0000-000000000004",
  fork: "aaaaaaaa-0000-0000-0000-000000000005",
  orphan: "aaaaaaaa-0000-0000-0000-000000000006",
};
const codexDir = join(root, "codex", "sessions", "2026", "12", "01");
mkdirSync(codexDir, { recursive: true });
const meta = (id: string, at: string, source: unknown = "vscode") => ({
  type: "session_meta",
  timestamp: at,
  payload: { id, timestamp: at, cwd: "C:\\app", originator: "codex_vscode", source },
});
const spawn = (parent: string | undefined, nickname: string, path: string) => ({
  subagent: { thread_spawn: { ...(parent && { parent_thread_id: parent }), depth: 1, agent_nickname: nickname, agent_path: path } },
});
const count = (at: string, input: number, output: number) => ({
  type: "event_msg",
  timestamp: at,
  payload: {
    type: "token_count",
    info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0 } },
  },
});
const rollout = (id: string, ...lines: object[]) => writeFileSync(join(codexDir, `rollout-2026-12-01T00-00-00-${id}.jsonl`), jsonl(...lines));
rollout(T.parent, meta(T.parent, "2026-12-01T00:00:00Z"), count("2026-12-01T00:00:01Z", 100, 10), count("2026-12-01T00:00:05Z", 300, 30));
rollout(T.child, meta(T.child, "2026-12-01T00:00:02Z", spawn(T.parent, "Euler", "/root/review")), count("2026-12-01T00:00:03Z", 40, 4));
rollout(T.grandchild, meta(T.grandchild, "2026-12-01T00:00:03Z", spawn(T.child, "Hilbert", "/root/review/tests")), count("2026-12-01T00:00:04Z", 7, 1));
rollout(T.reviewer, meta(T.reviewer, "2026-12-01T00:00:02Z", { subagent: { other: "guardian" } }));
// A fork repeats its parent's header after its own: it's the user's own copy, not a subordinate.
rollout(T.fork, meta(T.fork, "2026-12-01T00:00:06Z"), meta(T.parent, "2026-12-01T00:00:00Z"), count("2026-12-01T00:00:07Z", 5, 5));
rollout(T.orphan, meta(T.orphan, "2026-12-01T00:00:02Z", spawn(undefined, "Lovelace", "/root/assess")));

function ledger(agents: Agent[] = [claude, codex]) {
  const db = openDb(":memory:");
  const engine = new Engine(db, agents);
  engine.discover();
  engine.poll();
  return db;
}
const parentOf = (db: ReturnType<typeof openDb>, id: string) => (db.prepare("SELECT parent FROM sessions WHERE key = ?").get(`codex:${id}`) as any)?.parent;

test("engine: owners from the Codex log, to any depth; forks, reviewers and conversations have none", () => {
  const db = ledger();
  assert.equal(parentOf(db, T.parent), null);
  assert.equal(parentOf(db, T.child), `codex:${T.parent}`);
  assert.equal(parentOf(db, T.grandchild), `codex:${T.child}`);
  assert.equal(parentOf(db, T.reviewer), null);
  assert.equal(parentOf(db, T.fork), null);
  assert.equal(parentOf(db, T.orphan), UNKNOWN_OWNER, "subordinate, owner unknown");
  const row = db.prepare("SELECT title, title_rank, role_task, role_nickname FROM sessions WHERE key = ?").get(`codex:${T.child}`) as any;
  assert.deepEqual([row.title, row.title_rank], ["Review · Euler", 1], "named from the spawn, task first, as a generated title");
  assert.deepEqual([row.role_task, row.role_nickname], ["Review", "Euler"], "the role is kept as the harness gave it");
});

test("naming: a name given in the agent beats the nickname, and the user's own sidebar name beats both", () => {
  const db = openDb(":memory:");
  const named: Agent = {
    id: "fake",
    name: "Fake",
    discover: () => [file],
    parseLine(v, _line, sink) {
      sink.session({ sessionId: "s", at: 1, ...(v.title && { title: v.title }), ...(v.parent && { parent: v.parent }) });
    },
  };
  const file = join(root, "named.jsonl");
  writeFileSync(
    file,
    jsonl(
      { parent: { agent: "fake", sessionId: "p" }, title: { text: "Euler · review", rank: 1 } },
      { title: { text: "Release checks", rank: 0 } }, // the user named it in the agent
      { title: { text: "Euler · review", rank: 1 }, parent: { agent: "fake", sessionId: "other" } }, // a later report
    ),
  );
  const engine = new Engine(db, [named]);
  engine.discover();
  engine.poll();
  const row = db.prepare("SELECT title, parent FROM sessions WHERE key = 'fake:s'").get() as any;
  assert.equal(row.title, "Release checks");
  assert.equal(row.parent, "fake:p", "a known owner is kept");
  assert.equal(sessionName({ title: row.title }), "Release checks");
  assert.equal(sessionName({ title: row.title }, "My reviewer"), "My reviewer");
  assert.equal(sessionName({ title: null }), "Untitled session");
});

test("Claude Code: subagents stay folded into the session that started them: no session of their own, usage counted there once", () => {
  const S = "bbbbbbbb-0000-0000-0000-000000000001";
  const project = join(root, "claude", "projects", "C--work");
  mkdirSync(join(project, S, "subagents"), { recursive: true });
  const assistant = (id: string, at: string, output: number) => ({
    type: "assistant",
    sessionId: S,
    cwd: "C:\\work",
    timestamp: at,
    message: { id, role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "hi" }], usage: { input_tokens: 1, output_tokens: output } },
  });
  writeFileSync(join(project, `${S}.jsonl`), jsonl(assistant("msg_main", "2026-12-01T00:00:00Z", 10)));
  writeFileSync(join(project, S, "subagents", "agent-a1.jsonl"), jsonl({ ...assistant("msg_sub", "2026-12-01T00:00:01Z", 3), isSidechain: true }));
  const db = ledger([claude]);
  const rows = db.prepare("SELECT key, parent FROM sessions WHERE agent = 'claude'").all() as any[];
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [{ key: `claude:${S}`, parent: null }],
  );
  const own = db.prepare("SELECT SUM(output) AS out FROM events WHERE session = ?").get(`claude:${S}`) as any;
  assert.equal(own.out, 13);
});

// ---- the session list and usage ----

test("session list: parentKey for subordinate sessions only; each session counts its own usage and nothing is counted twice", () => {
  const db = ledger([codex]);
  const sessions = listSessions(db, workbenchIntegrations(db), new Map(), new Set());
  const by = new Map(sessions.map((s) => [s.sessionId, s]));
  assert.equal(by.get(T.reviewer), undefined, "the reviewer stays hidden");
  assert.equal("parentKey" in by.get(T.parent)!, false);
  assert.equal("parentKey" in by.get(T.fork)!, false);
  assert.equal(by.get(T.child)!.parentKey, `codex:${T.parent}`);
  assert.equal(by.get(T.grandchild)!.parentKey, `codex:${T.child}`);
  assert.equal(by.get(T.orphan)!.parentKey, null, "subordinate with an unknown owner");
  assert.deepEqual(by.get(T.child)!.role, { task: "Review", nickname: "Euler" });
  assert.equal("role" in by.get(T.parent)!, false);
  // The owner's tokens are its own calls only (330), not its sub-agents' (44, 8).
  assert.equal(by.get(T.parent)!.tokens.total, 330);
  assert.equal(by.get(T.child)!.tokens.total, 44);
  assert.equal(by.get(T.grandchild)!.tokens.total, 8);
  const listed = sessions.reduce((n, s) => n + s.tokens.total, 0);
  assert.equal(listed, summary(db, 0).total.total, "the sessions' totals add up to the overall total");
});

// ---- messaging eligibility ----

function fakeSource(ids: string[]) {
  const asked: string[] = [];
  const source: SessionSource = {
    eligibility(id) {
      asked.push(id);
      return ids.includes(id)
        ? { ok: true, session: { agent: "codex", sessionId: id, title: null, workspace: null } }
        : { ok: false, reason: "No such session." };
    },
    list: () => ids.map((id) => ({ agent: "codex", sessionId: id, title: null, workspace: null })),
  };
  return { source, asked };
}

test("messaging: a subordinate session is never eligible or listed, whatever its own source says; no redirect to its owner", async () => {
  const db = ledger([codex]);
  const { source, asked } = fakeSource([T.parent, T.child, T.grandchild, T.orphan, T.fork]);
  const guarded = guardSessions("codex", source, ledgerOwners(db));
  for (const id of [T.child, T.grandchild, T.orphan]) {
    const e = await guarded.eligibility(id);
    assert.deepEqual(e, { ok: false, reason: SUBORDINATE_REFUSAL });
    assert.ok(!SUBORDINATE_REFUSAL.includes(T.parent), "the owner isn't named");
  }
  assert.deepEqual(asked, [], "the source isn't consulted for a subordinate session");
  assert.ok((await guarded.eligibility(T.parent)).ok);
  assert.ok((await guarded.eligibility(T.fork)).ok, "a fork is the user's own session");
  assert.deepEqual(
    (await guarded.list!()).map((s) => s.sessionId),
    [T.parent, T.fork],
  );
});

test("messaging: the registry guards every integration's sessions, and only when given the ledger's owners", async () => {
  const owners = new Map([["alpha:kid", "alpha:boss"]]);
  const alpha = fakeSource(["boss", "kid"]).source;
  const guarded = new Integrations({ ownerOf: (agent, id) => owners.get(`${agent}:${id}`) }).register({ id: "alpha", sessions: alpha });
  assert.equal((await guarded.get("alpha")!.sessions!.eligibility("kid")).ok, false);
  assert.equal((await guarded.get("alpha")!.sessions!.eligibility("boss")).ok, true);
  // Visibility, messaging capability and authorization stay separate: the integration's other capabilities are untouched.
  const plain = new Integrations().register({ id: "alpha", sessions: alpha });
  assert.equal(plain.get("alpha")!.sessions, alpha);
  // The engine's own registry is built with the ledger's owners.
  const db = ledger([codex]);
  const codexSessions = workbenchIntegrations(db).get("codex")!.sessions!;
  assert.deepEqual(await codexSessions.eligibility(T.child), { ok: false, reason: SUBORDINATE_REFUSAL });
});

// ---- the sidebar's tree ----

const s = (key: string, parentKey?: string | null, state = "idle") => ({ key, parentKey, state });

test("tree: nested to any depth, in the list's order", () => {
  const t = sessionTree([s("a"), s("b", "a"), s("c", "b"), s("d", "c"), s("e", "a"), s("f")]);
  assert.deepEqual(
    t.roots.map((x) => x.key),
    ["a", "f"],
  );
  assert.deepEqual(
    t.children.get("a")!.map((x) => x.key),
    ["b", "e"],
  );
  assert.deepEqual(ancestorsOf(t, "d"), ["c", "b", "a"]);
});

test("tree: a missing, unknown or self owner makes a root; a cycle is cut loose without losing anyone", () => {
  const t = sessionTree([s("x", "gone"), s("y", null), s("z", "z"), s("p", "q"), s("q", "p"), s("r", "p"), s("x", "y")]);
  assert.deepEqual(
    t.roots.map((x) => x.key),
    ["x", "y", "z", "p", "q"],
    "the first of a repeated key wins",
  );
  assert.deepEqual(
    t.children.get("p")!.map((x) => x.key),
    ["r"],
    "a chain into a cycle stays with it",
  );
  const all = [...t.roots, ...[...t.children.values()].flat()].map((x) => x.key).sort();
  assert.deepEqual(all, ["p", "q", "r", "x", "y", "z"], "everyone, once");
});

test("tree filters: hiding a session hides its sub-agents; the open filter keeps an owner while a sub-agent shows", () => {
  const t = sessionTree([s("a", undefined, "closed"), s("b", "a", "running"), s("c", "b", "closed"), s("d", "a", "closed"), s("e", undefined, "closed")]);
  const open = pruneTree(t, (x) => x.state !== "closed");
  assert.deepEqual(
    open.roots.map((x) => x.key),
    ["a"],
  );
  assert.deepEqual(
    open.children.get("a")!.map((x) => x.key),
    ["b"],
  );
  assert.equal(open.children.get("b"), undefined);
  const hidden = withoutSubtrees(t, (x) => x.key === "b");
  assert.deepEqual(
    hidden.children.get("a")!.map((x) => x.key),
    ["d"],
  );
  assert.equal(hidden.parentOf.has("c"), false, "gone with its owner");
  assert.ok(someUnder(t, "a", (x) => x.state === "running"));
  assert.ok(!someUnder(t, "e", () => true));
});

test("tree: the total under a row counts every sub-agent session at every depth; sub-agents keep the order they started in", () => {
  const t = sessionTree([s("a"), s("b", "a"), s("c", "b"), s("d", "a")]);
  assert.equal(descendantCount(t, "a"), 3);
  assert.equal(descendantCount(t, "b"), 1);
  assert.equal(descendantCount(t, "d"), 0);
  const kids = [
    { key: "z", startedAt: 30 },
    { key: "y", startedAt: 10 },
    { key: "x", startedAt: null },
    { key: "w", startedAt: 10 },
  ];
  assert.deepEqual(
    [...kids].sort(byStart).map((k) => k.key),
    ["w", "y", "z", "x"],
  );
});

const L = (key: string, title: string | null, role?: { task: string | null; nickname: string | null }, sessionId = key) => ({ key, sessionId, title, role });

test("labels: task first and nickname second; the original title without task metadata; the user's own name first", () => {
  assert.deepEqual(rowLabel(L("a", "Repo assessment · Lovelace", { task: "Repo assessment", nickname: "Lovelace" })), {
    primary: "Repo assessment",
    secondary: "Lovelace",
  });
  assert.deepEqual(rowLabel(L("b", "Lovelace", { task: null, nickname: "Lovelace" })), { primary: "Lovelace" }, "a nickname alone isn't said twice");
  assert.deepEqual(rowLabel(L("c", "Fix the login bug")), { primary: "Fix the login bug" });
  assert.deepEqual(rowLabel(L("d", null)), { primary: "Untitled session" });
  assert.deepEqual(rowLabel(L("e", "x", { task: "Review", nickname: "Euler" }), "My reviewer"), { primary: "My reviewer", secondary: "Euler" });
});

test("labels: a title the agent gave itself is never replaced by the sub-agent's task", () => {
  assert.deepEqual(rowLabel(L("f", "Release checks", { task: "Review", nickname: "Euler" })), { primary: "Release checks", secondary: "Euler" });
  assert.deepEqual(rowLabel(L("g", "Review", { task: "Review", nickname: "Euler" })), { primary: "Review", secondary: "Euler" });
  assert.deepEqual(
    rowLabel(L("h", "Euler", { task: "Review", nickname: "Euler" })),
    { primary: "Review", secondary: "Euler" },
    "the nickname alone is the made name",
  );
  assert.deepEqual(rowLabel(L("i", null, { task: "Review", nickname: "Euler" })), { primary: "Review", secondary: "Euler" });
});

test("labels: rows side by side that read the same are told apart by the end of their session id; unique ones are left alone", () => {
  const list = [
    L("codex:1", null, { task: "Review", nickname: "Euler" }, "01a23e43-0000-7000-8000-00000000aaaa"),
    L("codex:2", null, { task: "Review", nickname: "Euler" }, "01a23e43-0000-7000-8000-00000000bbbb"),
    L("codex:3", "Plan", undefined, "s-0001"),
    L("codex:4", "Plan", undefined, "s-0002"),
    L("codex:5", null, { task: "Tests", nickname: "Ada" }),
    L("codex:6", "Same", undefined, "ffff0000abcd"),
    L("codex:7", "Same", undefined, "eeee0000abcd"),
  ];
  const out = distinctLabels(list, (x) => rowLabel(x));
  assert.deepEqual(out.get("codex:1"), { primary: "Review", secondary: "Euler", tag: "#aaaa" });
  assert.deepEqual(out.get("codex:2"), { primary: "Review", secondary: "Euler", tag: "#bbbb" });
  assert.deepEqual(out.get("codex:3"), { primary: "Plan", tag: "#0001" });
  assert.deepEqual(out.get("codex:4"), { primary: "Plan", tag: "#0002" });
  assert.deepEqual(out.get("codex:5"), { primary: "Tests", secondary: "Ada" });
  // The same last four characters: as many as it takes.
  assert.deepEqual(out.get("codex:6"), { primary: "Same", tag: "#ff0000abcd" });
  assert.deepEqual(out.get("codex:7"), { primary: "Same", tag: "#ee0000abcd" });
});

test("states: only what the live state says; anything else is unknown, never failed, completed or stopped", () => {
  assert.equal(rowState("running").kind, "running");
  assert.equal(rowState("waiting").kind, "attention");
  assert.equal(rowState("idle").kind, "idle");
  assert.equal(rowState("closed").kind, "closed");
  for (const odd of ["failed", "completed", "stopped", undefined, 3]) assert.deepEqual(rowState(odd), { kind: "unknown", label: "State unknown" });
});

test("hiding: a hidden selection moves on even when it sits under a folded owner or bar", () => {
  const rows = [{ key: "a" }, { key: "o" }, { key: "b" }];
  // C (under O, folded) is selected and O is hidden: count from O's row, so the next shown row is picked.
  assert.equal(
    nextShown(rows, ["c", "o"], (s) => s.key === "o" || s.key === "c"),
    "b",
  );
  // The last row hidden: the one before it.
  assert.equal(
    nextShown(rows, ["b"], (s) => s.key === "b"),
    "o",
  );
  // A hidden sub-agent whose owner stays: the owner.
  assert.equal(
    nextShown(rows, ["c", "o"], (s) => s.key === "c"),
    "o",
  );
  // Not shown anywhere: the first row that stays, never the hidden one.
  assert.equal(
    nextShown(rows, ["z"], (s) => s.key === "z" || s.key === "a"),
    "o",
  );
  assert.equal(
    nextShown(rows, ["a"], () => true),
    null,
  );
});

test("collapsed rail: a bar's flyout lists every sub-agent shown, under its owner, so an open sub-agent can be found and reached", () => {
  const tree = sessionTree([s("o"), s("c", "o"), s("d", "c"), s("p")]);
  assert.deepEqual(
    withDepth(tree.roots, tree.children).map((r) => `${r.s.key}${r.depth}`),
    ["o0", "c1", "d2", "p0"],
  );
});

test("guard: a session that becomes subordinate while its source is still answering is refused", async () => {
  const owners = new Map<string, string>();
  const source = {
    eligibility: async (id: string) => {
      owners.set(id, "codex:owner");
      return { ok: true as const, session: { agent: "codex", sessionId: id, title: null, workspace: null } };
    },
  };
  const guarded = guardSessions("codex", source, (_agent, id) => owners.get(id));
  const verdict = await guarded.eligibility("late");
  assert.equal(verdict.ok, false);
  assert.equal((verdict as { reason: string }).reason, SUBORDINATE_REFUSAL);
});

test("Codex: a subagent marker in a form not understood is subordinate (owner unknown); Codex's own review threads aren't", () => {
  for (const sub of ["review", "compact", { other: "guardian" }]) assert.equal(codexSpawn({ source: { subagent: sub } }), undefined, JSON.stringify(sub));
  for (const sub of ["something_new", { other: "planner" }, { mystery: {} }, { thread_spawn: "p" }, { other: "guardian", extra: 1 }, 7])
    assert.deepEqual(codexSpawn({ source: { subagent: sub } }), { parent: "unknown", role: {} }, JSON.stringify(sub));
});

const NOT_KNOWN = { ok: false, unavailable: true, reason: "Whether that session is a subordinate agent isn't known yet." };

test("classification: every Codex session read is classified; one whose log hasn't been read (or is gone) is unavailable, never top-level", () => {
  const extra = "aaaaaaaa-0000-0000-0000-0000000000ee";
  const file = join(codexDir, `rollout-2026-12-01T00-00-00-${extra}.jsonl`);
  writeFileSync(file, jsonl(meta(extra, "2026-12-01T00:00:08Z")));
  const db = openDb(":memory:");
  const engine = new Engine(db, [claude, codex]);
  engine.discover();
  engine.poll();
  const owners = ledgerOwners(db, [claude, codex]);
  for (const id of [T.parent, T.reviewer, T.fork, extra]) assert.equal(owners("codex", id), undefined, `${id}: classified, not subordinate`);
  assert.equal(owners("codex", T.child), `codex:${T.parent}`);
  assert.equal(owners("codex", T.orphan), UNKNOWN_OWNER);
  assert.deepEqual(owners("codex", "never-seen"), NOT_KNOWN, "not in the ledger: not known");
  assert.equal(owners("claude", "never-seen"), undefined, "an agent that doesn't report ownership has no unclassified sessions");
  // As after upgrading to schema 7: nothing classified yet and every Codex log to be read again. A rollout that's
  // gone by then is never classified, so it stays unavailable; the rest are classified again by the first poll.
  db.exec("UPDATE sessions SET classified = 0; UPDATE files SET offset = 0, size = 0, mtime = 0, state = '{}' WHERE agent = 'codex'");
  assert.deepEqual(owners("codex", T.parent), NOT_KNOWN);
  unlinkSync(file);
  engine.discover();
  engine.poll();
  assert.equal(owners("codex", T.parent), undefined);
  assert.equal(owners("codex", T.child), `codex:${T.parent}`, "a subordinate session stays subordinate throughout");
  assert.deepEqual(owners("codex", extra), NOT_KNOWN, "its rollout is gone: not classified, not authorized");
});

test("classification: unavailable and failed lookups are Unavailable (503), never a refusal or a grant", async () => {
  assert.deepEqual(
    participation(() => NOT_KNOWN as any, "codex", "x"),
    NOT_KNOWN,
  );
  const failed = participation(
    () => {
      throw new Error("database is locked");
    },
    "codex",
    "x",
  );
  assert.equal((failed as any).unavailable, true);
  assert.deepEqual(
    participation(() => "", "codex", "x"),
    { ok: false, reason: SUBORDINATE_REFUSAL },
  );
  assert.deepEqual(
    participation(() => undefined, "codex", "x"),
    { ok: true },
  );
  // The guard: a session the source has, but not classified, is Unavailable and isn't listed; an id the source
  // refuses (mistyped, no such session) gets that refusal, never a "try again" for ever.
  const { source } = fakeSource(["known", "unknown"]);
  const guarded = guardSessions("codex", source, (_a, id) => (id === "known" ? undefined : (NOT_KNOWN as any)));
  assert.deepEqual(await guarded.eligibility("unknown"), NOT_KNOWN);
  assert.deepEqual(await guarded.eligibility("not-a-session"), { ok: false, reason: "No such session." });
  assert.deepEqual(
    (await guarded.list!()).map((s) => s.sessionId),
    ["known"],
  );
  // The engine's own registry checks owners, with Codex's sessions classified from their logs.
  const db = ledger([codex]);
  const shipped = workbenchIntegrations(db);
  assert.equal(shipped.checksOwnership, true);
  assert.equal(new Integrations().checksOwnership, false, "test fixtures may leave it out");
  assert.deepEqual(shipped.participation("codex", "never-seen"), NOT_KNOWN);
  assert.deepEqual(shipped.participation("codex", T.parent), { ok: true });
});

test("schema 8: a ledger already at schema 7 gains the classification and reads Codex's logs again", async () => {
  const { migrate, MIGRATIONS } = await import("../src/migrations.ts");
  const throughClassification = MIGRATIONS.filter((migration) => migration.version <= 8);
  const db = ledger([codex]);
  db.exec("ALTER TABLE sessions DROP COLUMN classified; PRAGMA user_version = 7");
  assert.deepEqual(migrate(db, throughClassification), [8]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE agent = 'codex' AND classified = 1").get() as any).n, 0);
  assert.equal((db.prepare("SELECT MAX(offset) AS m FROM files WHERE agent = 'codex'").get() as any).m, 0, "read again");
  assert.deepEqual(ledgerOwners(db, [codex])("codex", T.parent), NOT_KNOWN, "not classified until read");
  assert.deepEqual(migrate(db, throughClassification), [], "applied once");
  // A development ledger that already has the column at 7 upgrades too.
  db.exec("PRAGMA user_version = 7");
  assert.deepEqual(migrate(db, throughClassification), [8]);
});
