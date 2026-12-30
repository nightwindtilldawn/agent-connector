// Externally launched Grok Build sessions: host meta.json discovery, view-only
// listing, and the existing organization rules. Temporary folders only; the
// real ~/.grok is never touched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const { grokBuild, grokBuildCwd } = await import("../src/agents/grok-build.ts");
const { grok } = await import("../src/agents/grok.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { toolAllowed } = await import("../src/messaging/integration.ts");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { listSessions, conversationView } = await import("../src/queries.ts");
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

function writeMeta(id: string, extra: Record<string, unknown> = {}) {
  const folder = join(root, "grok", "agent-host-daemon", "sessions", id);
  mkdirSync(folder, { recursive: true });
  // Host files are rewritten whole and often have no trailing newline.
  writeFileSync(join(folder, "meta.json"), JSON.stringify(meta(id, extra)));
}

function writeTranscript(id: string, project: string, lines: object[]) {
  const folder = join(root, "grok", "agent-host-daemon", "projects", project, "agent-transcripts", id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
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
writeTranscript(ARCHIVED, "project", [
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
