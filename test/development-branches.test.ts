// Conflict detection (src/development/branches.ts, overlap.ts, git.ts) on real Git repositories: what is an overlap and
// what a conflict, whose a branch is, who is told what, and that nothing of the project is ever written.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
import { engineOn } from "./development-world.ts";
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
  const projectOf = (folder: string | null) => (folder ? repo.path : null);
  const notices: Notices = new Notices(db, {
    ...{ projectOf, clock, current: () => true },
    concerns: (project, session) => make().concerns(project, session),
  });
  let revoked = false;
  const make = () =>
    new Branches(db, {
      projects,
      notices,
      source: () => source,
      access: { check: () => (revoked ? { ok: false, reason: "revoked" } : { ok: true }) as never },
      projectOf,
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

test("two branches meet in a file the target renamed, one under its old name and one under the new", async (t) => {
  const w = world(t, { "old/a.txt": lines(), "old/b.txt": lines(), "src/one.txt": lines(), "z.txt": "z\n" });
  w.repo.branch("before", { "src/one.txt": lines({ 5: "before" }) });
  w.repo.branch("adds", { "old/new.txt": lines({ 5: "adds" }) });
  w.repo.git(["mv", "src/one.txt", "src/two.txt"]);
  w.repo.git(["mv", "old", "moved"]);
  w.repo.commit({}, "Main renames a file and a folder");
  w.repo.branch("after", { "src/two.txt": lines({ 5: "after" }) });
  w.repo.branch("beside", { "src/two.txt": lines({ 18: "beside" }) });
  w.repo.branch("there", { "moved/new.txt": lines({ 5: "there" }) });
  await w.branches.observe(w.repo.path);
  const { branches, overlaps } = w.branches.view(w.repo.path);
  const ref = (id: string | null) => branches.find((b) => b.id === id)?.ref ?? "main";
  const found = overlaps.map((o) => [o.kind, ...[ref(o.one), ref(o.other)].sort(), ...paths(o)].join(" ")).sort();
  assert.deepEqual(found, [
    "conflict adds main moved/new.txt", // Git leaves it to a person whether the file belongs in the folder's new place
    "conflict after before src/two.txt",
    "overlap adds there moved/new.txt",
    "overlap after beside src/two.txt",
    "overlap before beside src/two.txt",
  ]);
});

test("a branch that was merged stays merged at every later look, also when it was only moved forward", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("nobody", { "src/b.txt": lines({ 5: "nobody" }) });
  await w.branches.register(w.caller(ALPHA), { branch: "one" });
  await w.branches.complete(w.caller(ALPHA), "one", w.repo.head("one"));
  await w.branches.observe(w.repo.path);
  w.repo.git(["merge", "-q", "--ff-only", "one"]);
  w.repo.git(["merge", "-q", "--no-ff", "-m", "Merge nobody", "nobody"]);
  const states = () => ["one", "nobody"].map((ref) => w.branches.row(w.repo.path, ref)!.state);
  for (const look of [1, 2, 3]) {
    await w.branches.observe(w.repo.path);
    assert.deepEqual(states(), ["merged", "merged"], `look ${look}`);
  }
  w.repo.commit({ "src/a.txt": lines({ 5: "one", 9: "more" }) }, "More", join(w.repo.root, "worktrees", "one"));
  await w.branches.observe(w.repo.path);
  assert.deepEqual(states(), ["active", "merged"], "new commits are new work");
});

test("an unread notice says what is so now, and a conflict that comes back is told again", async (t) => {
  const w = world(t);
  const one = w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  await w.branches.register(w.caller(ALPHA), { branch: "one" });
  await w.branches.observe(w.repo.path);
  w.repo.commit({ "src/a.txt": lines({ 5: "one again" }) }, "Still in conflict", one);
  await w.branches.observe(w.repo.path);
  const [first, ...others] = w.told(ALPHA);
  assert.deepEqual([first!.kind, others.length], ["conflict", 0]);
  assert.ok((first!.facts.commits as string[]).includes(w.repo.head("one")), "at the commit it is at now");
  w.repo.commit({ "src/a.txt": lines({ 18: "one, elsewhere" }) }, "Out of its way", one);
  await w.branches.observe(w.repo.path);
  assert.deepEqual(
    w.told(ALPHA).map((n) => n.kind),
    ["overlap"],
  );
  w.repo.commit({ "src/a.txt": lines({ 5: "one, back" }) }, "In its way again", one);
  await w.branches.observe(w.repo.path);
  assert.deepEqual(
    w.told(ALPHA).map((n) => n.kind),
    ["conflict"],
    "it is another conflict than the one that was resolved",
  );
  await w.branches.observe(w.repo.path);
  assert.deepEqual(w.told(ALPHA), []);
});

test("no program a repository's settings, attributes or hooks name is ever started", async (t) => {
  const w = world(t, { ".gitattributes": "*.big filter=mark\n*.txt merge=mark\n", "src/a.txt": lines(), "one.big": "a pointer\n" });
  const one = w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  const two = w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  const ran = join(w.data, "ran");
  mkdirSync(ran);
  const mark = (name: string) => `echo ran > "${join(ran, name).replaceAll("\\", "/")}"`;
  for (const [name, command] of Object.entries({
    ...{ "filter.mark.clean": `${mark("clean")}; cat`, "filter.mark.smudge": `${mark("smudge")}; cat`, "filter.mark.required": "true" },
    ...{ "merge.mark.driver": `${mark("driver")}; false`, "core.fsmonitor": mark("monitor"), "gpg.program": mark("signature"), "log.showSignature": "true" },
  }))
    w.repo.git(["config", name, command]);
  // As every hook there is, in the project's own folder and where its settings say.
  for (const hook of ["post-checkout", "post-index-change", "reference-transaction", "post-commit"]) {
    const path = join(w.repo.path, ".git", "hooks", hook);
    mkdirSync(join(w.repo.path, ".git", "hooks"), { recursive: true });
    writeFileSync(path, `#!/bin/sh\n${mark(hook)}\n`);
    chmodSync(path, 0o755);
  }
  w.session(ALPHA, one);
  w.session(BETA, two);
  for (const at of [one, two]) w.repo.write({ "one.big": `content of ${at}\n`, "src/a.txt": lines({ 5: at }) }, at);
  const look = await w.branches.observe(w.repo.path);
  const place = join(w.data, "checkout");
  await w.source.checkout(w.repo.head("one"), place);
  const { overlaps } = w.branches.view(w.repo.path);
  assert.deepEqual(
    ["clean", "smudge", "driver", "monitor", "signature", "post-checkout", "post-index-change", "reference-transaction", "post-commit"].filter((n) =>
      existsSync(join(ran, n)),
    ),
    [],
  );
  assert.deepEqual([look.conflicts, overlaps.length, paths(overlaps[0]!)], [1, 1, ["src/a.txt"]], "and the evidence is there without them");
  // What only the filter could read isn't guessed at: both changed that file, and that is all that is said of it.
  for (const [i, at] of [one, two].entries()) w.repo.write({ "src/a.txt": lines({ [i ? 18 : 3]: at }) }, at);
  await w.branches.observe(w.repo.path);
  const [found] = w.branches.view(w.repo.path).overlaps;
  assert.deepEqual([found!.kind, paths(found!).sort()], ["overlap", ["one.big", "src/a.txt"]]);
  assert.equal(existsSync(join(ran, "clean")), false);
});

test("a store that was left half made is completed, and has the project's settings of today and no others", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  // As an engine leaves it that is killed between making the folder and writing what belongs in it.
  mkdirSync(w.source.store, { recursive: true });
  await w.source.prepare();
  rmSync(join(w.source.store, "objects", "info", "alternates"));
  writeFileSync(join(w.source.store, "config"), "[core]\n\tbare = true\n\thooksPath = somewhere\n");
  w.repo.git(["config", "core.ignorecase", "true"]);
  const next = new GitRepository(w.repo.path, w.data);
  assert.equal((await next.changes([w.repo.head("one")], w.repo.head("main")))[0]!.files.length, 1);
  const settings = await next.own(["config", "--local", "--list", "--name-only"]);
  assert.doesNotMatch(settings, /hookspath/i);
  assert.match(settings, /ignorecase/i);
});

test("the attributes of any folder are part of the rules a merge was made under", async (t) => {
  const w = world(t);
  const before = await w.source.rules(w.repo.head("main"));
  w.repo.commit({ "src/.gitattributes": "a.txt -merge\n" }, "One in a folder");
  assert.notEqual(await w.source.rules(w.repo.head("main")), before);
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

test("an answer of Git counts only for the store that has its trees: not for a clone's, nor for one that was made anew", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 15: "two" }) });
  w.repo.branch("three", { "src/a.txt": lines({ 5: "three" }) });
  w.repo.commit({ "src/b.txt": lines({ 5: "main" }) }, "Main moves on"); // so each is put on it first
  const found = (look: Awaited<ReturnType<typeof w.branches.observe>>) => [look.asked, look.conflicts];
  const said = (of: typeof w.branches, project: string) =>
    of
      .view(project)
      .overlaps.map((o) => `${o.kind} ${o.count}`)
      .sort();
  const first = found(await w.branches.observe(w.repo.path));
  assert.equal(first[1], 1);
  const clone = w.repo.clone("clone");
  const theirs = engineOn(w.db, clone, w.data);
  theirs.projects.save(clone, { mode: "observe" }, 0);
  assert.deepEqual(found(await theirs.branches.observe(clone)), first, "a clone asks its own");
  assert.deepEqual(said(theirs.branches, clone), said(w.branches, w.repo.path));
  assert.deepEqual(found(await engineOn(w.db, clone, w.data).branches.observe(clone)), [0, first[1]]);
  // The engine's own store can be removed: nothing is in it that can't be made again.
  rmSync(theirs.source.store, { recursive: true, force: true });
  const anew = engineOn(w.db, clone, w.data);
  assert.deepEqual(found(await anew.branches.observe(clone)), first, "one that was made anew asks again");
  theirs.projects.save(clone, { ...theirs.projects.of(clone), mode: "coordinate" }, 1);
  await anew.branches.register(w.caller(ALPHA), { branch: "two" });
});

test("the order that a look suggests goes by what sessions say when it ends, not when it began", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  w.repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  for (const [key, branch] of [
    [ALPHA, "one"],
    [BETA, "two"],
  ] as const)
    await w.branches.register(w.caller(key), { branch });
  const first = () => {
    const { branches, overlaps } = w.branches.view(w.repo.path);
    return branches.find((b) => b.id === overlaps[0]!.first)!.ref;
  };
  // One more commit each time, so that Git is asked again.
  const more = (n: number) => w.repo.commit({ "src/a.txt": lines({ 5: `one, ${n}` }) }, "More", join(w.repo.root, "worktrees", "one"));
  more(1);
  await w.branches.observe(w.repo.path);
  const before = first();
  const [key, other] = before === "one" ? [ALPHA, "two"] : [BETA, "one"];
  more(2);
  const merges = t.mock.method(w.source, "merges", async (...of: Parameters<typeof w.source.merges>) => {
    if (!of[0].length) return [];
    merges.mock.restore();
    await w.branches.register(w.caller(key), { branch: before, needs: [other] });
    return w.source.merges(...of);
  });
  await w.branches.observe(w.repo.path);
  assert.equal(first(), other);
  for (const who of [ALPHA, BETA]) assert.equal((w.told(who)[0]!.facts.order as { first: string }).first, other, who);
});

test("a branch is registered for a task of its own project only", async (t) => {
  const w = world(t);
  w.repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  const holds = (task: string, project: string) =>
    w.db
      .prepare(
        `INSERT INTO work_claims (id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
         VALUES (?, ?, ?, ?, 'claude', '{}', 'corroborated', 'allow-corroborated', 'active', 'in_progress', 1, 1)`,
      )
      .run(`claim-${task}`, task, project, ALPHA);
  holds("here", w.repo.path);
  holds("there", "C:/another/project");
  await assert.rejects(w.branches.register(w.caller(ALPHA), { branch: "one", task: "there" }), /doesn't hold that task/);
  assert.equal((await w.branches.register(w.caller(ALPHA), { branch: "one", task: "here" })).task, "here");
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
