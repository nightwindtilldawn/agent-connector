// Conflict detection (src/development/branches.ts, overlap.ts, git.ts) on real Git repositories: what is an overlap and
// what a conflict, whose a branch is, who is told what, and that nothing of the project is ever written.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Branches, RECENT_MS } from "../src/development/branches.ts";
import { GitRepository, readMerges } from "../src/development/git.ts";
import { Notices } from "../src/development/notices.ts";
import { ordered } from "../src/development/overlap.ts";
import { DevelopmentError, DevelopmentProjects } from "../src/development/settings.ts";
import type { DevelopmentMode } from "../src/development/types.ts";
import type { AgentCaller } from "../src/working-claims.ts";
import { ending, type Files, leads, lines, Repo } from "./development-repo.ts";
import { freshLedger } from "./ledger.ts";
import { tempDir } from "./temp-dir.ts";

const ALPHA = "claude:alpha";
const BETA = "codex:beta";
const LEAD = "claude:lead";

function world(t: TestContext, files: Files = { "src/a.txt": lines(), "src/b.txt": lines(), "docs/one.md": "one\n" }, mode: DevelopmentMode = "coordinate") {
  const scope = ending(t);
  const repo = new Repo(scope, files);
  // Apart from the repository: its own files can be compared before and after a look.
  const data = tempDir(scope, "ac-dev-data-");
  const db = freshLedger(join(data, "ledger.db"));
  scope.after(() => db.close());
  let now = Date.now();
  const clock = () => now;
  const projects = new DevelopmentProjects(db, clock);
  if (mode !== "off") projects.save(repo.path, { mode }, 0);
  const notices = new Notices(db, clock);
  let revoked = false;
  const make = () =>
    new Branches(db, {
      projects,
      notices,
      source: () => source,
      access: { check: () => (revoked ? { ok: false, reason: "revoked" } : { ok: true }) as never },
      projectOf: (folder) => (folder ? repo.path : null),
      clock,
    });
  const source = new GitRepository(repo.path, data);
  const session = (key: string, cwd: string, parent: string | null = null) =>
    db
      .prepare("INSERT OR REPLACE INTO sessions (key, agent, session_id, cwd, updated_at, parent) VALUES (?, ?, ?, ?, ?, ?)")
      .run(key, key.split(":")[0]!, key.split(":")[1]!, cwd, now, parent);
  const caller = (key: string): AgentCaller =>
    ({
      principal: { kind: "agent-session", agent: key.split(":")[0], sessionId: key.split(":")[1], workspace: repo.path },
      integration: key.split(":")[0],
      request: "r",
    }) as never;
  return {
    ...{ repo, data, db, projects, notices, source, session, caller },
    branches: make(),
    restart: make,
    later: (ms: number) => (now += ms),
    revoke: () => (revoked = true),
    told: (key: string) => notices.take(repo.path, key),
  };
}
const paths = (o: { paths: Array<{ path: string }> }) => o.paths.map((p) => p.path);

test("the same lines are a conflict, other lines of one file an overlap, and other files are neither", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  w.repo.branch("three", { "src/a.txt": lines({ 18: "three" }) });
  w.repo.branch("four", { "docs/two.md": "two\n" });
  const look = await w.branches.observe(w.repo.path);
  const { branches, overlaps } = w.branches.view(w.repo.path);
  const ref = (id: string | null) => branches.find((b) => b.id === id)!.ref;
  const found = overlaps.map((o) => [o.kind, ...[ref(o.one), ref(o.other)].sort(), ...paths(o)].join(" ")).sort();
  assert.deepEqual(found, ["conflict one two src/a.txt", "overlap one three src/a.txt", "overlap three two src/a.txt"]);
  assert.deepEqual([look.pairs, look.candidates, look.asked], [6, 3, 3], "Git was asked only about pairs that share a file");
  const conflict = overlaps.find((o) => o.kind === "conflict")!;
  assert.deepEqual([...conflict.commits].sort(), [w.repo.head("one"), w.repo.head("two")].sort(), "the finding names the exact commits");
});

test("conflicts that share no path are found: a renamed folder, and a file where another branch has a folder", async (t) => {
  const w = world(t, { "old/x.txt": lines(), "old/y.txt": "y\n", "z.txt": "z\n" });
  const renamed = w.repo.branch("renamed");
  w.repo.git(["mv", "old", "new"], renamed);
  w.repo.commit({}, "Rename the folder", renamed);
  w.repo.branch("adds", { "old/added.txt": "added\n" });
  w.repo.branch("file", { place: "a file\n" });
  w.repo.branch("folder", { "place/inside.txt": "a folder\n" });
  await w.branches.observe(w.repo.path);
  const { branches, overlaps } = w.branches.view(w.repo.path);
  const pairs = overlaps
    .filter((o) => o.kind === "conflict")
    .map((o) =>
      [o.one, o.other]
        .map((id) => branches.find((b) => b.id === id)!.ref)
        .sort()
        .join("+"),
    );
  assert.deepEqual(pairs.sort(), ["adds+renamed", "file+folder"]);
});

test("a change undone in a branch built on another still conflicts with a third one built there", async (t) => {
  const w = world(t);
  w.repo.branch("shared", { "src/a.txt": lines({ 5: "shared" }) });
  w.repo.branch("undoes", { "src/a.txt": lines() }, "shared");
  w.repo.branch("goes-on", { "src/a.txt": lines({ 5: "goes on" }) }, "shared");
  await w.branches.observe(w.repo.path);
  const { branches, overlaps } = w.branches.view(w.repo.path);
  assert.equal(branches.find((b) => b.ref === "undoes")!.files, 0, "against the target it changes nothing");
  const refs = overlaps.filter((o) => o.kind === "conflict").map((o) => [o.one, o.other].map((id) => branches.find((b) => b.id === id)!.ref).sort());
  assert.deepEqual(refs, [["goes-on", "undoes"]], "and a branch never conflicts with its own beginning");
});

test("uncommitted work counts, secrets stay where they are, and no file of the project changes, Git's own included", async (t) => {
  const w = world(t);
  const one = w.repo.branch("one", { "docs/one.md": "changed\n" });
  const two = w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  w.session(ALPHA, join(one, "src"));
  w.session(BETA, two);
  w.repo.write({ "src/a.txt": lines({ 5: "one, not committed" }), ".env": "SECRET=1\n", "new.txt": "new\n" }, one);
  const before = w.repo.fingerprint();
  await w.branches.observe(w.repo.path);
  assert.equal(w.repo.fingerprint(), before);
  const { branches, overlaps } = w.branches.view(w.repo.path);
  assert.deepEqual([overlaps.length, overlaps[0]!.kind, overlaps[0]!.uncommitted, paths(overlaps[0]!)], [1, "conflict", true, ["src/a.txt"]]);
  assert.deepEqual(branches.find((b) => b.ref === "one")!.uncommitted, { paths: 3, compared: true });
  const copy = overlaps[0]!.commits.find((c) => c !== w.repo.head("two"))!;
  const copied = await w.source.own(["ls-tree", "-r", "--name-only", copy]);
  assert.match(copied, /^new\.txt$/m);
  assert.doesNotMatch(copied, /\.env/);
  assert.throws(() => w.repo.git(["cat-file", "-e", copy]), "the project's own objects don't have it");
});

test("deleted and staged work counts, and files in the middle of a merge are listed but not merged", async (t) => {
  const w = world(t);
  const one = w.repo.branch("one");
  const two = w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  w.session(ALPHA, one);
  w.session(BETA, two);
  w.repo.write({ "src/a.txt": null }, one);
  w.repo.git(["add", "-A"], one);
  await w.branches.observe(w.repo.path);
  const [found] = w.branches.view(w.repo.path).overlaps;
  assert.deepEqual([found!.kind, found!.paths], ["conflict", [{ path: "src/a.txt", kind: "modify/delete" }]]);
  w.repo.git(["reset", "-q", "--hard"], one);
  w.repo.commit({ "src/b.txt": lines({ 5: "one" }) }, "One", one);
  w.repo.commit({ "src/b.txt": lines({ 5: "main" }) }, "Main moves on");
  assert.throws(() => w.repo.git(["merge", "main"], one), "it stops at a conflict");
  await w.branches.observe(w.repo.path);
  assert.deepEqual(w.branches.view(w.repo.path).branches.find((b) => b.ref === "one")!.uncommitted, { paths: 1, compared: false });
});

test("both sessions and the leader are told of a conflict once, an overlap wakes nobody, and what is resolved is withdrawn", async (t) => {
  const w = world(t);
  const one = w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  const two = w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  const three = w.repo.branch("three", { "docs/three.md": "3\n" });
  w.session(ALPHA, one);
  w.session(BETA, two);
  w.session("claude:gamma", three);
  leads(w.db, w.repo.path, LEAD);
  await w.branches.observe(w.repo.path);
  for (const who of [ALPHA, BETA, LEAD]) {
    const [notice, ...more] = w.told(who);
    assert.deepEqual([notice!.kind, (notice!.facts.paths as Array<{ path: string }>)[0]!.path, more.length], ["conflict", "src/a.txt", 0], who);
  }
  assert.deepEqual(w.told("claude:gamma"), [], "unrelated work isn't interrupted");
  // More commits that conflict in the same place tell nobody anything new, also after a restart.
  w.repo.commit({ "src/a.txt": lines({ 5: "one again" }) }, "More", one);
  await w.restart().observe(w.repo.path);
  assert.deepEqual([...w.told(ALPHA), ...w.told(BETA), ...w.told(LEAD)], []);
  // Another file in conflict is news.
  w.repo.commit({ "src/b.txt": lines({ 2: "one" }) }, "One more file", one);
  w.repo.commit({ "src/b.txt": lines({ 2: "two" }) }, "One more file", two);
  await w.branches.observe(w.repo.path);
  assert.equal(w.notices.waiting(w.repo.path, BETA), 1);
  // Resolved before BETA read it: it is told nothing.
  w.repo.commit({ "src/a.txt": lines(), "src/b.txt": lines() }, "Take it back", one);
  await w.branches.observe(w.repo.path);
  assert.deepEqual([w.told(BETA), w.branches.view(w.repo.path).overlaps], [[], []]);
});

test("whose a branch is comes from its checkout or its own word, and two sessions in one checkout name nobody", async (t) => {
  const w = world(t);
  const one = w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/b.txt": lines({ 5: "two" }) });
  w.session(ALPHA, one);
  w.session("claude:helper", one, ALPHA); // a sub-agent's session is its owner's
  await w.branches.observe(w.repo.path);
  const of = (ref: string) => {
    const b = w.branches.view(w.repo.path).branches.find((x) => x.ref === ref)!;
    return [b.source, b.session];
  };
  assert.deepEqual(
    [of("one"), of("two")],
    [
      ["folder", ALPHA],
      ["unknown", null],
    ],
  );
  w.session(BETA, one);
  await w.branches.observe(w.repo.path);
  assert.deepEqual(of("one"), ["several", null]);
  await w.branches.register(w.caller(BETA), { branch: "two", needs: ["one"] });
  assert.deepEqual(of("two"), ["registered", BETA]);
  await assert.rejects(w.branches.register(w.caller(ALPHA), { branch: "two" }), /Another session works on that branch/);
  await w.branches.observe(w.repo.path);
  assert.deepEqual(of("two"), ["registered", BETA], "a look keeps what was registered");
  w.revoke();
  await assert.rejects(w.branches.register(w.caller(BETA), { branch: "one" }), DevelopmentError);
});

test("a branch is complete at one exact commit, and only its own session says so", async (t) => {
  const w = world(t);
  const one = w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  await w.branches.register(w.caller(ALPHA), { branch: "one" });
  await w.branches.observe(w.repo.path);
  await assert.rejects(w.branches.complete(w.caller(BETA), "one", w.repo.head("one")), /Register the branch first/);
  await assert.rejects(w.branches.complete(w.caller(ALPHA), "one", w.repo.head("main")), /isn't at that commit/);
  assert.equal((await w.branches.complete(w.caller(ALPHA), "one", w.repo.head("one"))).state, "complete");
  await w.branches.observe(w.repo.path);
  assert.equal(w.branches.row(w.repo.path, "one")!.state, "complete");
  w.repo.commit({ "src/a.txt": lines({ 6: "more" }) }, "More", one);
  await w.branches.observe(w.repo.path);
  assert.equal(w.branches.row(w.repo.path, "one")!.state, "active", "a later commit isn't the one it spoke of");
});

test("a branch that conflicts with the target says so, and one that was merged closes its findings", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/b.txt": lines({ 5: "two" }) });
  w.repo.commit({ "src/a.txt": lines({ 5: "main" }) }, "Main moves on");
  await w.branches.observe(w.repo.path);
  const [found, ...more] = w.branches.view(w.repo.path).overlaps;
  assert.deepEqual([found!.kind, found!.other, found!.first, found!.why, more.length], ["conflict", null, null, "the target already has it", 0]);
  w.repo.git(["merge", "-q", "--no-ff", "-m", "Merge two", "two"]);
  await w.branches.observe(w.repo.path);
  assert.deepEqual([w.branches.row(w.repo.path, "two")!.state, w.branches.row(w.repo.path, "one")!.state], ["merged", "active"]);
});

test("a branch that is behind isn't blamed for what the target changed, nor is the one it meets", async (t) => {
  const w = world(t);
  w.repo.branch("behind", { "src/a.txt": lines({ 5: "behind" }) });
  w.repo.commit({ "src/a.txt": lines({ 5: "main" }) }, "Main moves on");
  w.repo.branch("newer", { "src/a.txt": lines({ 5: "main", 18: "newer" }) });
  w.repo.branch("elsewhere", { "src/b.txt": lines({ 5: "elsewhere" }) });
  assert.throws(() => w.repo.git(["merge", "newer"], join(w.repo.root, "worktrees", "behind")), "merged as they are, the two conflict");
  w.repo.git(["merge", "--abort"], join(w.repo.root, "worktrees", "behind"));
  await w.branches.observe(w.repo.path);
  const { branches, overlaps } = w.branches.view(w.repo.path);
  const ref = (id: string | null) => branches.find((b) => b.id === id)?.ref ?? "main";
  // Both changed the file, which is all that is known of the two until the first is brought up to date.
  const found = overlaps.map((o) => [o.kind, ...[ref(o.one), ref(o.other)].sort()].join(" "));
  assert.deepEqual(found.sort(), ["conflict behind main", "overlap behind newer"]);
});

test("evidence is kept by commit: a second look, also by a restarted engine, asks Git for no merge", async (t) => {
  const w = world(t);
  for (const n of [1, 2, 3, 4]) w.repo.branch(`b${n}`, { "src/a.txt": lines({ 5: `b${n}` }) });
  assert.equal((await w.branches.observe(w.repo.path)).asked, 6);
  const again = await w.restart().observe(w.repo.path);
  assert.deepEqual([again.asked, again.conflicts], [0, 6]);
  w.repo.commit({ "src/a.txt": lines({ 5: "b1 again" }) }, "More", join(w.repo.root, "worktrees", "b1"));
  assert.equal((await w.branches.observe(w.repo.path)).asked, 3, "only the pairs of the branch that moved");
});

test("two looks at once are one, and one that fails keeps what was known and says so", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  const [a, b] = await Promise.all([w.branches.observe(w.repo.path), w.branches.observe(w.repo.path)]);
  assert.equal(a, b);
  w.projects.save(w.repo.path, { mode: "coordinate", target: "gone" }, 1);
  await assert.rejects(w.branches.observe(w.repo.path), /no branch gone/);
  const view = w.branches.view(w.repo.path);
  assert.deepEqual([view.overlaps.length, view.trouble], [1, "The project has no branch gone."]);
});

test("one commit that is gone fails its own pairs, and no others", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  const [one, two, gone] = [w.repo.head("one"), w.repo.head("two"), "0123456789012345678901234567890123456789"];
  const ask = (a: string, b: string) => ({ one: a, other: b, base: null });
  const merges = await w.source.merges([ask(one, two), ask(one, gone), ask(two, w.repo.head("main"))], w.repo.head("main"));
  assert.deepEqual(
    merges.map((m) => ("failed" in m ? "failed" : m.clean)),
    [false, "failed", true],
  );
});

test("old branches nobody works on are counted, not compared", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  await w.branches.register(w.caller(ALPHA), { branch: "one" });
  w.later(RECENT_MS + 60_000);
  const look = await w.branches.observe(w.repo.path);
  assert.deepEqual([look.branches, look.leftOut], [1, 1]);
});

test("what builds on something comes after it, finished work comes first, and a circle is named", () => {
  const rank = (id: string, more = {}) => ({ id, after: [], complete: false, conflicts: 0, files: 1, at: 1, ...more });
  const of = (...ranks: Array<ReturnType<typeof rank>>) => ordered(ranks);
  assert.deepEqual(
    of(rank("a", { after: ["b"] }), rank("b", { files: 9 }), rank("c", { complete: true })).order.map((o) => o.id),
    ["c", "b", "a"],
  );
  assert.deepEqual(of(rank("a", { after: ["b"] }), rank("b", { after: ["a"] }), rank("c")), {
    order: [{ id: "c", why: "the only one that is free to go" }],
    circle: ["a", "b"],
  });
});

test("a batch of merges reads back one by one, also with a message for several paths", () => {
  const conflict = ["0", "t1", "a.txt", "", "2", "a.txt", "b.txt", "CONFLICT (rename/rename)", "said", "1", "a.txt", "Auto-merging", "said", ""];
  assert.deepEqual(readMerges([...["1", "t0", ""], ...conflict, ...["1", "t2", ""], ""].join("\0")), [
    { clean: true, tree: "t0" },
    { clean: false, tree: "t1", conflicts: [{ path: "a.txt", kind: "rename/rename" }] },
    { clean: true, tree: "t2" },
  ]);
});
