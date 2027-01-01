// Externally launched Grok Build sessions: host meta.json discovery, view-only
// listing, and the existing organization rules. Temporary folders only; the
// real ~/.grok is never touched.
import "./empty-homes.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-grok-build-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.GROK_HOME = join(root, "grok");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none");
process.env.ANTIGRAVITY_HOME = join(root, "antigravity-none");
process.env.DSH_HOME = join(root, "dsh");

const { grokBuild, grokBuildCwd, grokBuildProjectKey } = await import("../src/agents/grok-build.ts");
const { grok } = await import("../src/agents/grok.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { toolAllowed } = await import("../src/messaging/integration.ts");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { listSessions, conversationView, summary } = await import("../src/queries.ts");
const { composeEngine } = await import("../src/compose.ts");
const { TRANSCRIPT_AGENTS } = await import("../src/agents/index.ts");

const LIVE = "448cc3da-221e-484d-9f3e-ca1251dac5f5";
const OTHER = "5e3e9b6d-03a4-4bbd-81bc-6bf9d17ac2ba";
const ARCHIVED = "6d99fbcf-034e-4b09-a88e-5f0ecfa1dd95";
const AMBIGUOUS = "aaaaaaaa-0000-4000-8000-0000000000aa";
const STRANGER = "bbbbbbbb-0000-4000-8000-0000000000bb";
const TREE = "cccccccc-0000-4000-8000-0000000000cc";
const CWD = join(root, "project");
const ELSEWHERE = join(root, "elsewhere");
const WORKTREE = join(root, "project-tree");
const T0 = 1_798_620_753_616;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    windowsHide: true,
    stdio: "pipe",
  });

function meta(id: string, extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    sessionId: id,
    origin: "host-native",
    createdAtMs: T0,
    updatedAtMs: T0 + 1000,
    title: "Grok repository coding capabilities",
    isArchived: false,
    workspacePaths: [CWD],
    ...extra,
  };
}

function writeMeta(id: string, extra: Record<string, unknown> = {}, folderId = id) {
  const folder = join(root, "grok", "agent-host-daemon", "sessions", folderId);
  mkdirSync(folder, { recursive: true });
  // Host files are rewritten whole and often have no trailing newline.
  writeFileSync(join(folder, "meta.json"), JSON.stringify(meta(id, extra)));
}

function writeTranscript(id: string, project: string, lines: object[], newline = true) {
  const folder = join(root, "grok", "agent-host-daemon", "projects", project, "agent-transcripts", id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + (newline ? "\n" : ""));
}

mkdirSync(CWD, { recursive: true });
mkdirSync(ELSEWHERE, { recursive: true });
git(CWD, "init", "-q", "-b", "main");
writeFileSync(join(CWD, "README.md"), "# Project\n");
git(CWD, "add", ".");
git(CWD, "commit", "-q", "-m", "Begin");
git(CWD, "worktree", "add", "-q", "-b", "tree", WORKTREE);

writeMeta(LIVE);
writeMeta(OTHER, { title: "Second session", updatedAtMs: T0 + 2000 });
writeMeta(ARCHIVED, { isArchived: true, title: "Archived session" });
writeMeta(AMBIGUOUS, { workspacePaths: [CWD, ELSEWHERE], title: "Two folders" });
writeMeta(STRANGER, { workspacePaths: [ELSEWHERE], title: "Another project" });
writeMeta(TREE, { workspacePaths: [WORKTREE], title: "Worktree session" });
writeTranscript(ARCHIVED, grokBuildProjectKey(CWD), [
  { role: "user", message: { content: [{ type: "text", text: "check what grok can do" }] } },
  {
    role: "assistant",
    message: {
      content: [
        { type: "text", text: "I'll look at the repo." },
        { type: "tool_use", name: "Read", input: { path: "README.md" } },
      ],
    },
  },
]);

function indexed() {
  const db = openDb(":memory:");
  const integrations = workbenchIntegrations(db);
  const engine = new Engine(db, [grokBuild, grok]);
  engine.discover();
  engine.poll();
  return { db, engine, integrations };
}

test("Grok Build is a transcript agent the engine reads, distinct from CLI and managed Grok", () => {
  assert.equal(
    TRANSCRIPT_AGENTS.some((agent) => agent.id === "grok-build"),
    true,
  );
  assert.equal(grokBuild.document, true);
  assert.equal(grokBuildCwd({ workspacePaths: [CWD] }), CWD);
  assert.equal(grokBuildCwd({ workspacePaths: [CWD, ELSEWHERE] }), undefined);
});

test("a live host session with no transcript and no trailing newline is listed from meta.json", () => {
  const { db, engine, integrations } = indexed();
  const sessions = listSessions(db, integrations, new Map(), new Set());
  const live = sessions.find((s) => s.key === `grok-build:${LIVE}`);
  assert.ok(live);
  assert.equal(live.agent, "grok-build");
  assert.equal(live.cwd, CWD);
  assert.equal(live.title, "Grok repository coding capabilities");
  assert.equal(live.client, "Grok Build");
  assert.equal(live.tokens.calls, 0);
  assert.deepEqual(conversationView(db, engine, live.key, 300, false, undefined, integrations)?.items, []);
});

test("an unfinished meta.json is left for the next pass, then listed once it is whole", () => {
  const id = "dddddddd-0000-4000-8000-0000000000dd";
  const folder = join(root, "grok", "agent-host-daemon", "sessions", id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "meta.json"), '{"schemaVersion":1,"sessionId":"');
  const db = openDb(":memory:");
  const integrations = workbenchIntegrations(db);
  const engine = new Engine(db, [grokBuild]);
  engine.discover();
  engine.poll();
  assert.equal(
    listSessions(db, integrations, new Map(), new Set()).some((s) => s.sessionId === id),
    false,
  );
  const unread = db.prepare("SELECT offset, size FROM files WHERE path = ?").get(join(folder, "meta.json")) as { offset: number; size: number };
  assert.equal(unread.offset, 0);
  assert.equal(unread.size, 0);
  writeMeta(id, { title: "Finished write" });
  engine.poll();
  assert.equal(listSessions(db, integrations, new Map(), new Set()).find((s) => s.sessionId === id)?.title, "Finished write");
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

test("two concurrent sessions, an archived session and a worktree session are distinct ledger rows", () => {
  const { db, integrations } = indexed();
  const sessions = listSessions(db, integrations, new Map(), new Set(), 300);
  const keys = sessions
    .filter((s) => s.agent === "grok-build")
    .map((s) => s.sessionId)
    .sort();
  assert.deepEqual(keys, [LIVE, OTHER, ARCHIVED, AMBIGUOUS, STRANGER, TREE].sort());
  assert.equal(sessions.find((s) => s.sessionId === OTHER)?.title, "Second session");
  assert.equal(sessions.find((s) => s.sessionId === TREE)?.cwd, WORKTREE);
  assert.equal(sessions.find((s) => s.sessionId === ARCHIVED)?.state, "closed");
  assert.equal(sessions.find((s) => s.sessionId === AMBIGUOUS)?.cwd, null);
});

test("an archived session's conversation is read from the host transcript, not from sqlite", () => {
  const { db, engine, integrations } = indexed();
  const items = conversationView(db, engine, `grok-build:${ARCHIVED}`, 300, false, undefined, integrations)!.items;
  assert.deepEqual(
    items.map((item) => [item.role, item.tool?.name ?? item.text]),
    [
      ["user", "check what grok can do"],
      ["assistant", "I'll look at the repo."],
      ["assistant", "Read"],
    ],
  );
});

test("discovering the same files twice does not duplicate a session, and a restart reads them again", () => {
  const db = openDb(join(root, "restart.db"));
  const first = new Engine(db, [grokBuild]);
  assert.equal(first.discover() > 0, true);
  first.poll();
  assert.equal(first.discover(), 0);
  first.poll();
  const count = () => (db.prepare("SELECT count(*) AS n FROM sessions WHERE agent = 'grok-build'").get() as { n: number }).n;
  assert.equal(count(), 6);
  db.close();
  const again = openDb(join(root, "restart.db"));
  const engine = new Engine(again, [grokBuild]);
  engine.discover();
  engine.poll();
  assert.equal((again.prepare("SELECT count(*) AS n FROM sessions WHERE agent = 'grok-build'").get() as { n: number }).n, 6);
  again.close();
});

test("a rewritten meta.json updates the title, and Grok CLI discovery stays on its own files", () => {
  writeMeta(LIVE, { title: "Renamed session", updatedAtMs: T0 + 5000 });
  const folder = join(root, "grok", "sessions", encodeURIComponent(CWD), "01a224db-8fcb-7770-b98c-6f7ed1c1dc5c");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "summary.json"), JSON.stringify({ info: { cwd: CWD }, session_summary: "CLI session" }));
  writeFileSync(
    join(folder, "updates.jsonl"),
    JSON.stringify({
      method: "session/update",
      params: {
        sessionId: "01a224db-8fcb-7770-b98c-6f7ed1c1dc5c",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "cli" } },
        _meta: { agentTimestampMs: T0 },
      },
    }) + "\n",
  );
  const { db, integrations } = indexed();
  const sessions = listSessions(db, integrations, new Map(), new Set());
  assert.equal(sessions.find((s) => s.key === `grok-build:${LIVE}`)?.title, "Renamed session");
  assert.equal(sessions.find((s) => s.agent === "grok")?.title, "CLI session");
});

test("finding a Grok Build session grants no tools, identity, Team overview or memory", () => {
  const integration = workbenchIntegrations(openDb(":memory:")).get("grok-build")!;
  assert.equal(integration.identity, undefined);
  assert.equal(integration.delivery, undefined);
  assert.equal(integration.projectTrust, undefined);
  assert.equal(integration.teamOverview, undefined);
  assert.equal(toolAllowed(integration, "whoami"), false);
  assert.equal(toolAllowed(integration, "send_message"), false);
  assert.equal(toolAllowed(integration, "list_tasks"), false);
  assert.equal(integration.billing?.providerManaged, undefined);
  assert.equal(typeof integration.turnEvidence, "function");
});

async function organized(mode: "auto" | "suggest" | "off", folder = `org-${mode}`) {
  const dataDir = join(root, folder);
  mkdirSync(dataDir, { recursive: true });
  const parts = composeEngine({
    ledger: join(dataDir, "ledger.db"),
    dataDir,
    agents: [grokBuild],
    integrations: (db) => workbenchIntegrations(db),
  });
  parts.engine.discover();
  parts.engine.poll();
  const registered = parts.projects.register(CWD);
  assert.ok(registered.ok);
  if (mode !== "off") parts.workClaims.setSettings(registered.root, { mode: "allow", team: "ask", organize: mode });
  parts.organizer.tick();
  return { ...parts, project: registered.root };
}

test("Auto, Suggest and Off organization see a discovered Grok Build session without placing it by discovery alone", async () => {
  const auto = await organized("auto");
  const autoView = auto.organizer.view(auto.project);
  const live = autoView.sessions.find((s) => s.session === `grok-build:${LIVE}`);
  assert.ok(live, "Auto lists the live session in its project");
  assert.equal(live.place.workstream ?? null, null);
  assert.equal(
    autoView.sessions.some((s) => s.session === `grok-build:${STRANGER}`),
    false,
  );
  assert.equal(
    autoView.sessions.some((s) => s.session === `grok-build:${AMBIGUOUS}`),
    false,
  );
  const tree = autoView.sessions.find((s) => s.session === `grok-build:${TREE}`);
  assert.ok(tree, "a linked worktree stays in the same project");
  auto.db.close();

  const suggest = await organized("suggest");
  const suggestView = suggest.organizer.view(suggest.project);
  assert.ok(suggestView.sessions.find((s) => s.session === `grok-build:${LIVE}`));
  assert.equal(suggestView.policy, "suggest");
  suggest.db.close();

  const off = await organized("off");
  assert.equal(off.workClaims.settings(off.project).organize, "off");
  const listed = listSessions(off.db, off.integrations, new Map(), new Set());
  assert.ok(
    listed.find((s) => s.key === `grok-build:${LIVE}`),
    "Off still lists the discovered session in the Workbench",
  );
  off.db.close();
});

test("Auto places an eligible Grok Build session from its worktree, and Suggest waits for the owner", async () => {
  const peer = "eeeeeeee-0000-4000-8000-0000000000ee";
  const now = Date.now();
  writeMeta(peer, { workspacePaths: [WORKTREE], title: "Worktree peer", createdAtMs: now, updatedAtMs: now + 1 });
  writeMeta(TREE, { workspacePaths: [WORKTREE], title: "Worktree session", createdAtMs: now + 2, updatedAtMs: now + 3 });

  const placePeer = (parts: Awaited<ReturnType<typeof organized>>) => {
    const created = parts.workstreams.apply({
      action: "create",
      expectedRevision: parts.workstreams.snapshot().revision,
      project: parts.project,
      name: "Discovery",
    });
    const stream = created.workstream as string;
    parts.workstreams.apply({
      action: "place-sessions",
      expectedRevision: parts.workstreams.snapshot().revision,
      sessions: [`grok-build:${peer}`],
      target: { kind: "workstream", workstream: stream },
    });
    parts.organizer.tick();
    return stream;
  };

  const auto = await organized("auto", "org-auto-worktree");
  try {
    const autoStream = placePeer(auto);
    const autoView = auto.organizer.view(auto.project);
    assert.equal(autoView.sessions.find((s) => s.session === `grok-build:${TREE}`)?.place.workstream, autoStream);
    assert.equal(autoView.sessions.find((s) => s.session === `grok-build:${LIVE}`)?.place.workstream ?? null, null);
    assert.equal(toolAllowed(auto.integrations.get("grok-build")!, "list_tasks"), false);
  } finally {
    auto.db.close();
  }

  const suggest = await organized("suggest", "org-suggest-worktree");
  try {
    const suggestStream = placePeer(suggest);
    const suggestView = suggest.organizer.view(suggest.project);
    assert.equal(suggestView.sessions.find((s) => s.session === `grok-build:${TREE}`)?.place.workstream ?? null, null);
    assert.equal(
      suggestView.waiting.some((row) => row.session === `grok-build:${TREE}` && row.workstream === suggestStream),
      true,
    );
  } finally {
    suggest.db.close();
  }

  writeMeta(TREE, { workspacePaths: [WORKTREE], title: "Worktree session" });
  rmSync(join(root, "grok", "agent-host-daemon", "sessions", peer), { recursive: true, force: true });
});

test("a conversation is read only from the indexed session's verified workspace", () => {
  const id = "12121212-0000-4000-8000-000000000012";
  const other = grokBuildProjectKey(ELSEWHERE);
  const home = grokBuildProjectKey(CWD);
  writeMeta(id, { title: "Bound session" });
  writeTranscript(id, home, [{ role: "user", message: { content: "right" } }]);
  const first = indexed();
  assert.deepEqual(
    conversationView(first.db, first.engine, `grok-build:${id}`, 300, false, undefined, first.integrations)?.items.map((item) => item.text),
    ["right"],
  );
  first.db.close();

  writeTranscript(id, other, [{ role: "user", message: { content: "other copy" } }]);
  const both = indexed();
  assert.deepEqual(
    conversationView(both.db, both.engine, `grok-build:${id}`, 300, false, undefined, both.integrations)?.items.map((item) => item.text),
    ["right"],
  );
  both.db.close();

  rmSync(join(root, "grok", "agent-host-daemon", "projects", home, "agent-transcripts", id), { recursive: true, force: true });
  writeTranscript(id, other, [{ role: "user", message: { content: "other copy" } }]);
  writeTranscript(id, home, [{ role: "user", message: { content: "right" } }]);
  const reversed = indexed();
  assert.deepEqual(
    conversationView(reversed.db, reversed.engine, `grok-build:${id}`, 300, false, undefined, reversed.integrations)?.items.map((item) => item.text),
    ["right"],
  );
  reversed.db.close();

  const missing = "13131313-0000-4000-8000-000000000013";
  writeTranscript(missing, home, [{ role: "user", message: { content: "not indexed" } }]);
  const unindexed = indexed();
  assert.equal(conversationView(unindexed.db, unindexed.engine, `grok-build:${missing}`, 300, false, undefined, unindexed.integrations), null);
  unindexed.db.close();

  writeMeta(id, { workspacePaths: [CWD, ELSEWHERE], title: "Ambiguous conversation" });
  const ambiguous = indexed();
  assert.deepEqual(conversationView(ambiguous.db, ambiguous.engine, `grok-build:${id}`, 300, false, undefined, ambiguous.integrations)?.items, []);
  ambiguous.db.close();

  rmSync(join(root, "grok", "agent-host-daemon", "sessions", id), { recursive: true, force: true });
  rmSync(join(root, "grok", "agent-host-daemon", "projects", home, "agent-transcripts", id), { recursive: true, force: true });
  rmSync(join(root, "grok", "agent-host-daemon", "projects", other, "agent-transcripts", id), { recursive: true, force: true });
  rmSync(join(root, "grok", "agent-host-daemon", "projects", home, "agent-transcripts", missing), { recursive: true, force: true });
});

test("an ambiguous or removed workspace clears the stored folder, including after restart", async () => {
  const id = "14141414-0000-4000-8000-000000000014";
  const ledger = join(root, "cwd-clear.db");
  const open = () => {
    const db = openDb(ledger);
    const engine = new Engine(db, [grokBuild]);
    engine.discover();
    engine.poll();
    return { db, engine, integrations: workbenchIntegrations(db) };
  };
  writeMeta(id, { workspacePaths: [WORKTREE], title: "Worktree session", createdAtMs: Date.now(), updatedAtMs: Date.now() + 1 });
  let current = open();
  assert.equal(listSessions(current.db, current.integrations, new Map(), new Set()).find((s) => s.sessionId === id)?.cwd, WORKTREE);
  current.db.close();

  writeMeta(id, { workspacePaths: [WORKTREE, ELSEWHERE], title: "Two projects", updatedAtMs: Date.now() + 2 });
  current = open();
  assert.equal(listSessions(current.db, current.integrations, new Map(), new Set()).find((s) => s.sessionId === id)?.cwd, null);
  current.db.close();

  current = open();
  assert.equal(listSessions(current.db, current.integrations, new Map(), new Set()).find((s) => s.sessionId === id)?.cwd, null);
  current.db.close();

  writeMeta(id, { workspacePaths: [], title: "No folder", updatedAtMs: Date.now() + 3 });
  current = open();
  assert.equal(listSessions(current.db, current.integrations, new Map(), new Set()).find((s) => s.sessionId === id)?.cwd, null);
  current.db.close();

  writeMeta(id, { workspacePaths: [ELSEWHERE], title: "Independent folder", updatedAtMs: Date.now() + 4 });
  current = open();
  assert.equal(listSessions(current.db, current.integrations, new Map(), new Set()).find((s) => s.sessionId === id)?.cwd, ELSEWHERE);
  current.db.close();

  const auto = await organized("auto", "org-auto-ambiguous");
  try {
    writeMeta(id, { workspacePaths: [WORKTREE], title: "Worktree session", updatedAtMs: Date.now() + 5 });
    auto.engine.discover();
    auto.engine.poll();
    auto.organizer.tick();
    assert.ok(auto.organizer.view(auto.project).sessions.find((s) => s.session === `grok-build:${id}`));
    const placed = auto.workstreams.apply({
      action: "create",
      expectedRevision: auto.workstreams.snapshot().revision,
      project: auto.project,
      name: "Owner place",
    });
    auto.workstreams.apply({
      action: "place-sessions",
      expectedRevision: auto.workstreams.snapshot().revision,
      sessions: [`grok-build:${id}`],
      target: { kind: "workstream", workstream: placed.workstream as string },
    });
    writeMeta(id, { workspacePaths: [WORKTREE, ELSEWHERE], title: "Two projects", updatedAtMs: Date.now() + 6 });
    auto.engine.poll();
    auto.organizer.tick();
    const view = auto.organizer.view(auto.project);
    const row = view.sessions.find((s) => s.session === `grok-build:${id}`);
    assert.equal(row?.place.workstream, placed.workstream);
    assert.equal(listSessions(auto.db, auto.integrations, new Map(), new Set()).find((s) => s.sessionId === id)?.cwd, null);
  } finally {
    auto.db.close();
  }

  rmSync(join(root, "grok", "agent-host-daemon", "sessions", id), { recursive: true, force: true });
});

test("a lossy project name cannot transfer a transcript through a move, a shorter rewrite or restart", () => {
  const id = "fabcde15-0000-4000-8000-000000000015";
  const collision = join(root, "project.tree");
  mkdirSync(collision, { recursive: true });
  git(collision, "init", "-q", "-b", "main");
  assert.equal(grokBuildProjectKey(WORKTREE), grokBuildProjectKey(collision));
  const ledger = join(root, "workspace-binding.db");
  writeMeta(id, { workspacePaths: [WORKTREE], title: "The original session" });
  writeTranscript(id, grokBuildProjectKey(WORKTREE), [{ role: "user", message: { content: "original" } }]);
  writeTranscript(id, grokBuildProjectKey(ELSEWHERE), [{ role: "user", message: { content: "elsewhere" } }]);
  for (const restart of [false, true]) {
    const db = openDb(ledger);
    try {
      const engine = new Engine(db, [grokBuild]);
      const integrations = workbenchIntegrations(db);
      const view = () => conversationView(db, engine, `grok-build:${id}`, 10, false, undefined, integrations)?.items.map((item) => item.text);
      engine.discover();
      engine.poll();
      if (!restart) {
        assert.deepEqual(view(), ["original"]);
        writeMeta(id, { workspacePaths: [collision], title: "new" });
        assert.deepEqual(view(), []);
        engine.poll();
      }
      assert.equal(db.prepare("SELECT cwd FROM sessions WHERE key = ?").get(`grok-build:${id}`)?.cwd, collision);
      assert.deepEqual(view(), []);
      writeMeta(id, { workspacePaths: [], title: "" });
      engine.poll();
      writeMeta(id, { workspacePaths: [ELSEWHERE] });
      engine.poll();
      assert.deepEqual(view(), ["elsewhere"]);
      writeMeta(id, { workspacePaths: [collision] });
      engine.poll();
      assert.deepEqual(view(), []);
    } finally {
      db.close();
    }
  }
});

test("BOM metadata and a bounded transcript tail preserve block order, byte ids and folded-name conflicts", () => {
  const id = "abcedfab-0000-4000-8000-000000000017";
  const folder = join(root, "grok", "agent-host-daemon", "sessions", id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "meta.json"), "\uFEFF" + JSON.stringify(meta(id, { workspacePaths: [WORKTREE], updatedAtMs: Date.now() })));
  const old = { role: "user", message: { content: "earlier" } };
  const large = { role: "user", message: { content: "界".repeat(1400000) } };
  const latest = {
    role: "assistant",
    message: {
      content: [
        { type: "text", text: "last" },
        { type: "tool_use", name: "Write", input: { data: "x".repeat(5000) } },
      ],
    },
  };
  writeTranscript(id, grokBuildProjectKey(WORKTREE), [old, large, latest], false);
  const { db, engine, integrations } = indexed();
  try {
    const session = listSessions(db, integrations, new Map(), new Set()).find((s) => s.sessionId === id)!;
    assert.equal(session.state, "idle");
    const read = () => conversationView(db, engine, session.key, 10, false, undefined, integrations)!.items;
    const items = read();
    const offset = Buffer.byteLength(JSON.stringify(old) + "\n" + JSON.stringify(large) + "\n");
    assert.deepEqual(
      items.map((i) => i.id),
      [`o${offset}:0`, `o${offset}:1`],
    );
    assert.equal(items[0].text, "last");
    assert.match(items[1].tool!.input!, /more characters/);
    assert.ok(items[1].tool!.input!.length < 1600);
    const moved = join(root, "Project.Tree");
    assert.notEqual(grokBuildProjectKey(moved), grokBuildProjectKey(WORKTREE));
    writeMeta(id, { workspacePaths: [moved], title: "Different workspace" });
    writeTranscript(id, grokBuildProjectKey(moved), [old], false);
    engine.poll();
    assert.deepEqual(read(), []);
  } finally {
    db.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("a pre-normalization UUID retains its ledger key, conversation and measured usage across upgrades", async () => {
  const { importNativeBuildUsage } = await import("../src/agents/grok-native-usage.ts");
  const id = "abcdef16-0000-4000-8000-000000000016";
  const legacy = id.toUpperCase();
  const key = `grok-build:${legacy}`;
  const ledger = join(root, "legacy-case.db");
  const folder = join(root, "grok", "agent-host-daemon", "sessions", id);
  writeMeta(id, { sessionId: legacy });
  writeTranscript(id, grokBuildProjectKey(CWD), [{ role: "user", message: { content: "legacy" } }]);
  const first = openDb(ledger);
  new Engine(first, [grokBuild]).discover();
  first
    .prepare("INSERT INTO sessions (key, agent, session_id, file, cwd, updated_at) VALUES (?, 'grok-build', ?, ?, ?, ?)")
    .run(key, legacy, join(folder, "meta.json"), CWD, T0);
  first.close();
  writeFileSync(
    join(folder, "usage.json"),
    JSON.stringify({ sessionId: legacy, turns: [{ endedAt: "2026-12-21T09:00:00Z", inputTokens: 8, outputTokens: 2 }] }),
  );
  try {
    for (const duplicate of [false, true]) {
      const db = openDb(ledger);
      try {
        if (duplicate)
          db.prepare("INSERT INTO sessions (key, agent, session_id, file, cwd, updated_at) VALUES (?, 'grok-build', ?, ?, ?, ?)").run(
            `grok-build:${id}`,
            id,
            join(folder, "meta.json"),
            CWD,
            T0,
          );
        const engine = new Engine(db, [grokBuild]);
        const integrations = workbenchIntegrations(db);
        importNativeBuildUsage(db, new Map());
        engine.discover();
        engine.poll();
        if (!duplicate) assert.equal(db.prepare("SELECT count(*) n FROM sessions WHERE key = ? COLLATE NOCASE").get(key)?.n, 1);
        const rows = listSessions(db, integrations, new Map(), new Set()).filter((s) => s.sessionId.toLowerCase() === id);
        assert.deepEqual(
          rows.map((s) => [s.key, s.tokens.total]),
          [[key, 10]],
        );
        assert.deepEqual(
          conversationView(db, engine, key, 10, false, undefined, integrations)?.items.map((item) => item.text),
          ["legacy"],
        );
      } finally {
        db.close();
      }
      writeMeta(id);
    }
  } finally {
    rmSync(join(folder, "usage.json"), { force: true });
  }
});

test("changing UUID capitalization keeps one session across restart", () => {
  const id = "abcdef15-0000-4000-8000-000000000015";
  assert.notEqual(id.toUpperCase(), id);
  const ledger = join(root, "uuid-case.db");
  writeMeta(id, { title: "Original case", workspacePaths: [CWD] });
  const listed = (db: ReturnType<typeof openDb>) =>
    (
      db.prepare("SELECT session_id, title FROM sessions WHERE agent = 'grok-build' AND lower(session_id) = ?").all(id) as Array<{
        session_id: string;
        title: string;
      }>
    ).map((row) => ({ session_id: row.session_id, title: row.title }));
  const first = openDb(ledger);
  try {
    const engine = new Engine(first, [grokBuild]);
    engine.discover();
    engine.poll();
    writeMeta(id.toUpperCase(), { title: "UUID case changed", workspacePaths: [CWD], updatedAtMs: T0 + 9000 }, id);
    engine.poll();
    assert.deepEqual(listed(first), [{ session_id: id, title: "UUID case changed" }]);
  } finally {
    first.close();
  }

  const again = openDb(ledger);
  try {
    const restarted = new Engine(again, [grokBuild]);
    restarted.discover();
    restarted.poll();
    assert.deepEqual(listed(again), [{ session_id: id, title: "UUID case changed" }]);
  } finally {
    again.close();
  }
  rmSync(join(root, "grok", "agent-host-daemon", "sessions", id), { recursive: true, force: true });
});

test("transcript rows keep source order, and a zero limit returns no items", () => {
  const id = "16161616-0000-4000-8000-000000000016";
  writeMeta(id, { title: "Ordered transcript" });
  writeTranscript(id, grokBuildProjectKey(CWD), [
    {
      role: "assistant",
      message: {
        content: [
          { type: "text", text: "before" },
          { type: "tool_use", name: "Read", input: { path: "aaa" } },
          { type: "text", text: "after" },
        ],
      },
    },
  ]);
  const { db, engine, integrations } = indexed();
  const view = conversationView(db, engine, `grok-build:${id}`, 300, false, undefined, integrations)!;
  assert.deepEqual(
    view.items.map((item) => item.tool?.name ?? item.text),
    ["before", "Read", "after"],
  );
  assert.deepEqual(conversationView(db, engine, `grok-build:${id}`, 0, false, undefined, integrations)?.items, []);
  db.close();
  rmSync(join(root, "grok", "agent-host-daemon", "sessions", id), { recursive: true, force: true });
  rmSync(join(root, "grok", "agent-host-daemon", "projects", grokBuildProjectKey(CWD), "agent-transcripts", id), { recursive: true, force: true });
});

test("a transcript written after discovery refreshes without a metadata change", () => {
  const id = "17171717-0000-4000-8000-000000000017";
  writeMeta(id, { title: "Late transcript" });
  const db = openDb(":memory:");
  const integrations = workbenchIntegrations(db);
  const engine = new Engine(db, [grokBuild]);
  engine.discover();
  engine.poll();
  assert.deepEqual(conversationView(db, engine, `grok-build:${id}`, 300, false, undefined, integrations)?.items, []);
  let changes = 0;
  engine.on("change", () => changes++);
  writeTranscript(id, grokBuildProjectKey(CWD), [{ role: "user", message: { content: "late text" } }]);
  assert.equal(engine.discover() > 0, true);
  assert.equal(engine.poll() > 0, true);
  assert.equal(changes > 0, true);
  assert.deepEqual(
    conversationView(db, engine, `grok-build:${id}`, 300, false, undefined, integrations)?.items.map((item) => item.text),
    ["late text"],
  );
  db.close();
  rmSync(join(root, "grok", "agent-host-daemon", "sessions", id), { recursive: true, force: true });
  rmSync(join(root, "grok", "agent-host-daemon", "projects", grokBuildProjectKey(CWD), "agent-transcripts", id), { recursive: true, force: true });
});

test("conversation binding requires an indexed session, valid metadata and workspace agreement", () => {
  const home = grokBuildProjectKey(CWD);
  const other = grokBuildProjectKey(ELSEWHERE);
  const texts = (view: ReturnType<typeof conversationView>) => view?.items.map((item) => item.text) ?? view;

  const unindexed = "18181818-0000-4000-8000-000000000018";
  writeMeta(unindexed, { title: "Unindexed with metadata" });
  writeTranscript(unindexed, home, [{ role: "user", message: { content: "unindexed secret" } }]);
  const bare = openDb(":memory:");
  const bareIntegrations = workbenchIntegrations(bare);
  const bareEngine = new Engine(bare, [grokBuild]);
  assert.equal(conversationView(bare, bareEngine, `grok-build:${unindexed}`, 300, false, undefined, bareIntegrations), null);
  bare.close();

  const invalid = "19191919-0000-4000-8000-000000000019";
  mkdirSync(join(root, "grok", "agent-host-daemon", "sessions", invalid), { recursive: true });
  writeFileSync(
    join(root, "grok", "agent-host-daemon", "sessions", invalid, "meta.json"),
    JSON.stringify({ sessionId: invalid, workspacePaths: [CWD], title: "No schema" }),
  );
  writeTranscript(invalid, home, [{ role: "user", message: { content: "invalid meta content" } }]);
  const invalidState = indexed();
  assert.equal(
    listSessions(invalidState.db, invalidState.integrations, new Map(), new Set()).some((s) => s.sessionId === invalid),
    false,
  );
  assert.equal(conversationView(invalidState.db, invalidState.engine, `grok-build:${invalid}`, 300, false, undefined, invalidState.integrations), null);
  invalidState.db.close();

  const mismatched = "1a1a1a1a-0000-4000-8000-00000000001a";
  writeMeta(mismatched, { sessionId: "1b1b1b1b-0000-4000-8000-00000000001b", title: "Wrong session id" });
  writeTranscript(mismatched, home, [{ role: "user", message: { content: "mismatched id" } }]);
  const mismatchState = indexed();
  assert.equal(
    listSessions(mismatchState.db, mismatchState.integrations, new Map(), new Set()).some((s) => s.sessionId === mismatched),
    false,
  );
  assert.equal(conversationView(mismatchState.db, mismatchState.engine, `grok-build:${mismatched}`, 300, false, undefined, mismatchState.integrations), null);
  mismatchState.db.close();

  const moved = "1c1c1c1c-0000-4000-8000-00000000001c";
  writeMeta(moved, { title: "Indexed project" });
  writeTranscript(moved, home, [{ role: "user", message: { content: "right" } }]);
  writeTranscript(moved, other, [{ role: "user", message: { content: "other project" } }]);
  const bound = indexed();
  assert.deepEqual(texts(conversationView(bound.db, bound.engine, `grok-build:${moved}`, 300, false, undefined, bound.integrations)), ["right"]);
  writeMeta(moved, { workspacePaths: [ELSEWHERE], title: "Metadata points elsewhere" });
  assert.equal(listSessions(bound.db, bound.integrations, new Map(), new Set()).find((s) => s.sessionId === moved)?.cwd, CWD);
  assert.deepEqual(conversationView(bound.db, bound.engine, `grok-build:${moved}`, 300, false, undefined, bound.integrations)?.items, []);
  bound.engine.poll();
  assert.equal(listSessions(bound.db, bound.integrations, new Map(), new Set()).find((s) => s.sessionId === moved)?.cwd, ELSEWHERE);
  assert.deepEqual(texts(conversationView(bound.db, bound.engine, `grok-build:${moved}`, 300, false, undefined, bound.integrations)), ["other project"]);
  writeFileSync(
    join(root, "grok", "agent-host-daemon", "sessions", moved, "meta.json"),
    JSON.stringify({ sessionId: moved, workspacePaths: [ELSEWHERE], title: "Broken schema" }),
  );
  bound.engine.poll();
  assert.deepEqual(conversationView(bound.db, bound.engine, `grok-build:${moved}`, 300, false, undefined, bound.integrations)?.items, []);
  bound.db.close();

  for (const id of [unindexed, invalid, mismatched, moved]) {
    rmSync(join(root, "grok", "agent-host-daemon", "sessions", id), { recursive: true, force: true });
    rmSync(join(root, "grok", "agent-host-daemon", "projects", home, "agent-transcripts", id), { recursive: true, force: true });
    rmSync(join(root, "grok", "agent-host-daemon", "projects", other, "agent-transcripts", id), { recursive: true, force: true });
  }
});

test("readable transcript changes notify without a trailing newline and after an equal-length rewrite", () => {
  const home = grokBuildProjectKey(CWD);
  const watch = () => {
    const db = openDb(":memory:");
    const integrations = workbenchIntegrations(db);
    const engine = new Engine(db, [grokBuild]);
    engine.discover();
    engine.poll();
    let changes = 0;
    engine.on("change", () => changes++);
    return { db, engine, integrations, changes: () => changes };
  };

  const bare = "1d1d1d1d-0000-4000-8000-00000000001d";
  writeMeta(bare, { title: "No newline transcript" });
  const noNewline = watch();
  writeTranscript(bare, home, [{ role: "user", message: { content: "no newline text" } }], false);
  assert.equal(noNewline.engine.discover() > 0, true);
  assert.equal(noNewline.engine.poll() > 0, true);
  assert.equal(noNewline.changes() > 0, true);
  assert.deepEqual(
    conversationView(noNewline.db, noNewline.engine, `grok-build:${bare}`, 300, false, undefined, noNewline.integrations)?.items.map((item) => item.text),
    ["no newline text"],
  );
  noNewline.db.close();

  const rewritten = "1e1e1e1e-0000-4000-8000-00000000001e";
  writeMeta(rewritten, { title: "Equal length rewrite" });
  writeTranscript(rewritten, home, [{ role: "user", message: { content: "aaaa" } }]);
  const equal = watch();
  const source = join(root, "grok", "agent-host-daemon", "projects", home, "agent-transcripts", rewritten, rewritten + ".jsonl");
  const original = statSync(source);
  writeTranscript(rewritten, home, [{ role: "user", message: { content: "bbbb" } }]);
  // Guarantee a distinct mtime even when both writes land on one Windows clock tick.
  utimesSync(source, original.atime, new Date(original.mtimeMs + 2000));
  assert.equal(statSync(source).size, original.size);
  assert.equal(equal.engine.poll() > 0, true);
  assert.equal(equal.changes() > 0, true);
  assert.deepEqual(
    conversationView(equal.db, equal.engine, `grok-build:${rewritten}`, 300, false, undefined, equal.integrations)?.items.map((item) => item.text),
    ["bbbb"],
  );
  const beforeRemoval = equal.changes();
  rmSync(source);
  equal.engine.poll();
  assert.equal(equal.changes(), beforeRemoval + 1);
  assert.deepEqual(conversationView(equal.db, equal.engine, `grok-build:${rewritten}`, 300, false, undefined, equal.integrations)?.items, []);
  equal.engine.poll();
  assert.equal(equal.changes(), beforeRemoval + 1);
  equal.db.close();

  for (const id of [bare, rewritten]) {
    rmSync(join(root, "grok", "agent-host-daemon", "sessions", id), { recursive: true, force: true });
    rmSync(join(root, "grok", "agent-host-daemon", "projects", home, "agent-transcripts", id), { recursive: true, force: true });
  }
});

test("only the host's session folders are indexed, and transcript writes signal change without parsing message bodies", () => {
  const id = "eeeeeeee-0000-4000-8000-000000000001";
  const backup = join(root, "grok", "agent-host-daemon", "sessions", "backup", id);
  mkdirSync(backup, { recursive: true });
  writeFileSync(join(backup, "meta.json"), JSON.stringify(meta(id)));
  const db = openDb(":memory:");
  let parsedTranscripts = 0;
  const engine = new Engine(db, [
    {
      ...grokBuild,
      parseLine(value, line, sink) {
        if (line.path.endsWith(".jsonl")) parsedTranscripts++;
        grokBuild.parseLine(value, line, sink);
      },
    },
  ]);
  try {
    engine.discover();
    engine.poll();
    assert.equal(db.prepare("SELECT key FROM sessions WHERE session_id = ?").get(id), undefined);
    assert.equal(parsedTranscripts, 0);
  } finally {
    db.close();
    rmSync(backup, { recursive: true, force: true });
  }
});

test("discovery and Cursor usage together list one read-only chat and count the measured turn once", async () => {
  const { importNativeBuildUsage } = await import("../src/agents/grok-native-usage.ts");
  const { sessionTokenSummary } = await import("../web/src/api.ts");
  const { db, engine, integrations } = indexed();
  const path = join(root, "grok", "agent-host-daemon", "sessions", ARCHIVED, "usage.json");
  try {
    assert.equal(importNativeBuildUsage(db, new Map()).availability, "unavailable");
    assert.equal(summary(db, 0).total.calls, 0);
    assert.equal(sessionTokenSummary(listSessions(db, integrations, new Map(), new Set()).find((s) => s.sessionId === ARCHIVED)!), undefined);
    const turn = { endedAt: "2026-12-21T09:00:00Z", inputTokens: 80, outputTokens: 20, primaryModelId: "test" };
    writeFileSync(path, JSON.stringify({ sessionId: ARCHIVED, turns: [turn] }));
    for (let i = 0; i < 2; i++) {
      engine.discover();
      engine.poll();
      assert.equal(importNativeBuildUsage(db, new Map()).availability, "partial");
      const sessions = listSessions(db, integrations, new Map(), new Set()).filter((s) => s.sessionId === ARCHIVED);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].agent, "grok-build");
      assert.equal(sessions[0].reachable, false);
      assert.equal(sessionTokenSummary(sessions[0]), "Reported tokens · 100");
      assert.equal(sessions[0].model, "test");
      assert.equal(sessions[0].tokens.input, 80);
      assert.equal(sessions[0].tokens.output, 20);
      assert.equal(summary(db, 0).total.total, 100);
      assert.equal(summary(db, 0).total.calls, 1);
      assert.equal(db.prepare("SELECT agent FROM events").get()?.agent, "grok-acp");
    }
  } finally {
    db.close();
    rmSync(path, { force: true });
  }
});

test("only usage from the matching daemon is attached, even if managed and alternate host ids coincide", async () => {
  const { importNativeBuildUsage } = await import("../src/agents/grok-native-usage.ts");
  const { db, integrations } = indexed();
  const managed = `grok-acp:${LIVE}`;
  const external = `grok-build:${LIVE}`;
  const alternate = join(root, "grok", "agent-host", "sessions", LIVE);
  const daemon = join(root, "grok", "agent-host-daemon", "sessions", LIVE);
  const report = (count: number) => JSON.stringify({ sessionId: LIVE, turns: [{ endedAt: "2026-12-21T09:00:00Z", inputTokens: count, outputTokens: 2 }] });
  const seen = new Map();
  const measure = () => {
    importNativeBuildUsage(db, seen);
    const rows = listSessions(db, integrations, new Map(), new Set());
    return [rows.find((s) => s.key === managed)?.tokens.total, rows.find((s) => s.key === external)?.tokens.total, summary(db, 0).total.total];
  };
  try {
    db.prepare("INSERT INTO sessions (key, agent, session_id, updated_at) VALUES (?, 'grok-acp', ?, ?)").run(managed, LIVE, T0);
    db.prepare(
      "INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES ('managed', ?, 'grok-acp', 'managed', ?, 4,1,0,0,0)",
    ).run(managed, T0);
    mkdirSync(alternate, { recursive: true });
    writeFileSync(join(alternate, "usage.json"), report(20));
    assert.deepEqual(measure(), [5, 0, 27]);
    writeFileSync(join(daemon, "usage.json"), report(8));
    assert.deepEqual(measure(), [5, 10, 15]);
    assert.deepEqual(measure(), [5, 10, 15]);
    rmSync(join(daemon, "usage.json"));
    assert.deepEqual(measure(), [5, 0, 27]);
  } finally {
    db.close();
    for (const folder of [alternate, daemon]) rmSync(join(folder, "usage.json"), { force: true });
  }
});

test("opening a recent external chat does not imply a running model or offer a reply", () => {
  const id = "eeeeeeee-0000-4000-8000-000000000002";
  writeMeta(id, { updatedAtMs: Date.now() });
  const { db, integrations } = indexed();
  try {
    const session = listSessions(db, integrations, new Map(), new Set()).find((s) => s.sessionId === id)!;
    assert.equal(session.state, "idle");
    assert.equal(session.reachable, false);
    assert.equal(session.reply?.kind, "readonly");
  } finally {
    db.close();
    rmSync(join(root, "grok", "agent-host-daemon", "sessions", id), { recursive: true, force: true });
  }
});
