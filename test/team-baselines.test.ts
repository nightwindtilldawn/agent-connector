// Part 1 of 7. This was one file, split by running time so that CI runs the parts side by side: 6 more are
// test/team-baselines-2.test.ts to -7.test.ts, and what they share is in test/team-baselines-setup.ts.
// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a task was offered or held, in a folder of its sessions, that task is never
// completed without the owner, whoever did it.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WORKER, OTHER, wait, folder, git, setup, found } from "./team-baselines-setup.ts";

test("a file deleted before the engine noticed the turn needs the owner, though the turn's own measurement never saw it", async (t) => {
  const s = await setup(folder(t, "ac-team-gap-"));
  assert.equal(await s.baseline(), true);
  s.log(WORKER, "start");
  s.delete("old-1.txt");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "done\n");
  s.log(WORKER, "end");
  await s.poll();
  const measured = s.parts.db.prepare("SELECT status, files FROM turn_changes").get() as { status: string; files: string };
  assert.deepEqual([measured.status, JSON.parse(measured.files).map((f: { path: string }) => f.path)], ["complete", ["work.txt"]], "as it is measured");
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(found(s), [["sensitive-change", "files", "D old-1.txt deleted"]]);
  // It was gone at the first look in the turn, and there right before it: said to be around the turn, not made in it.
  assert.deepEqual(
    s.view().found.map((f) => [f.session, f.around]),
    [[WORKER, true]],
  );
  await s.stop();
});

test("a file the snapshots leave out needs the owner when it changed, was added or removed; nothing of what it says is stored", async (t) => {
  const files = { "ignored/credentials.json": "one", "keys/old.pem": "SECRET-ONE", "node_modules/thing/.env": "x" };
  const s = await setup(folder(t, "ac-team-left-out-"), { files });
  assert.equal(await s.baseline(), true);
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write(".env.local", "TOKEN=SECRET-TWO\n");
  s.write("ignored/credentials.json", " two");
  s.write("ignored/notes.txt", "not watched");
  s.write("keys/id_ed25519", "SECRET-THREE");
  s.delete("keys/old.pem");
  s.write("node_modules/thing/.env", "not watched either");
  s.write("work.txt", "done\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(
    found(s).map(([reason, why, ...files]) => [reason, why, files.sort()]),
    [
      [
        "sensitive-change",
        "files",
        ["A keys/id_ed25519 authorization", "D keys/old.pem deleted", "M .env.local authorization", "M ignored/credentials.json authorization"],
      ],
    ],
  );
  const stored = JSON.stringify(s.checks());
  for (const secret of ["SECRET", "TOKEN"]) assert.ok(!stored.includes(secret));
  assert.deepEqual(Object.keys(JSON.parse(s.checks()[0].files!)[0]).sort(), ["concern", "path", "status"], "no size, no time, no hash");
  await s.stop();
});

test("a file git tracks is the owner's once it is gone, also one the snapshots leave out, however it went; a changed or a new one of those asks nothing", async (t) => {
  type Engine = Awaited<ReturnType<typeof setup>>;
  const file = "data/catalog.sqlite";
  /** One of them by its path in a checkout, and that checkout. */
  type Act = (s: Engine, path: string, at: string) => unknown;
  const looked = (s: Engine, at: string) => s.parts.teamBaselines.baselineFor(OTHER, at);
  const gone: Record<string, Act> = {
    deleted: (_s, path) => rmSync(path),
    "deleted and committed": (_s, _path, at) => (git(at, "rm", "-q", file), git(at, "commit", "-qm", "two")),
    "renamed away": (s, path) => renameSync(path, join(s.project, "..", "elsewhere.sqlite")),
    "put back after a look": async (s, path, at) => {
      const said = readFileSync(path);
      rmSync(path);
      assert.equal(await looked(s, at), true);
      writeFileSync(path, said);
    },
    "renamed in place": (_s, _path, at) => git(at, "mv", file, "data/other.sqlite"),
    "its folder a link to where it went": (s, path) => {
      const away = join(s.project, "..", "away");
      renameSync(join(path, ".."), away);
      symlinkSync(away, join(path, ".."), "junction");
    },
    "taken out of git": (_s, _path, at) => git(at, "rm", "-q", "--cached", file),
  };
  const asks: Array<[string, Act, string[]]> = Object.entries(gone).map(([how, act]) => [how, act, [`D ${file} deleted`]]);
  const others: typeof asks = [
    ["changed", (_s, path) => appendFileSync(path, "more"), []],
    ["a new one", (_s, _path, at) => (writeFileSync(join(at, "data/new.sqlite"), "new"), git(at, "add", "-A")), []],
    ["one git doesn't track", (_s, _path, at) => rmSync(join(at, ".git-knows-nothing.log")), []],
    ["in build output", (_s, _path, at) => rmSync(join(at, "dist/app.js")), ["D dist/app.js deleted"]],
    [
      "with its repository, for a time",
      async (s, _path, at) => {
        renameSync(join(at, ".git"), join(at, "../kept.git"));
        assert.equal(await looked(s, at), true, "a plain folder, as far as anybody can tell");
        renameSync(join(at, "../kept.git"), join(at, ".git"));
      },
      [`D ${file} deleted`, "D dist/app.js deleted"],
    ],
    [
      "in a submodule",
      async (s, _path, at) => {
        const library = join(s.project, "..", "library");
        mkdirSync(library);
        writeFileSync(join(library, "page.ts"), "one\n");
        for (const args of ["init -q", "add -A", "commit -qm one"]) git(library, ...args.split(" "));
        git(at, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library.replaceAll("\\", "/"), "web/library");
        assert.equal(await looked(s, at), true);
        rmSync(join(at, "web/library/page.ts"));
      },
      ["D web/library/page.ts deleted"],
    ],
    ["ignored, and tracked all the same", (_s, _path, at) => rmSync(join(at, "ignored/kept.txt")), ["D ignored/kept.txt deleted"]],
  ];
  const files = { [file]: "one", "dist/app.js": "one\n", "web/page.ts": "one\n", "ignored/kept.txt": "one\n" };
  const places: Array<[string, Parameters<typeof setup>[1], string, typeof asks]> = [
    ["the project", {}, "", [...asks, ...others]],
    ["a folder in it", { where: { [WORKER]: "web" } }, "", asks.slice(0, 1)],
    ["a linked worktree", { where: { [WORKER]: "../tree" } }, "../tree", [...asks.slice(0, 4), others[4]]],
    ["a project in a folder of the repository", { at: "repo/web", repository: "repo" }, "", asks.slice(0, 4)],
  ];
  for (const [where, options, at, cases] of places)
    for (const [how, act, needs] of cases) {
      const s = await setup(folder(t, "ac-team-tracked-"), { files, repository: "project", tree: !options!.at, ...options });
      if (options!.at) for (const args of ["add -A", "commit -qm one"]) git(s.project, ...args.split(" "));
      const checkout = join(s.project, at);
      if (how.startsWith("ignored")) git(checkout, "add", "-f", "ignored/kept.txt");
      writeFileSync(join(checkout, ".git-knows-nothing.log"), "x");
      const claim = await s.claim();
      await s.baseline();
      s.log(WORKER, "start");
      await s.poll();
      await act(s, join(checkout, file), checkout);
      s.write(join(at, "work.txt"), "done\n");
      await wait(2);
      s.log(WORKER, "end");
      await s.poll();
      const said = `${where}, ${how}: ${JSON.stringify(found(s))}`;
      assert.equal(await s.finish(claim), needs.length ? "open" : "done", said);
      const named = needs.map((f) => (options!.at ? f.replace("D ", "D web/") : f));
      const asked = found(s).map(([reason, why, ...of]) => [reason, why, ...of.sort()]);
      assert.deepEqual(asked, needs.length ? [["sensitive-change", "files", ...named]] : [], said);
      await s.stop();
    }
});
