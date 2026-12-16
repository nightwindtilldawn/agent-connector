import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createStudyJournal, privateStudyDirectory, readStudyJournal } from "../experiments/shared-memory-p0/codex-journal.ts";
import { freezeTrial, trialDigest } from "../experiments/shared-memory-p0/trial.ts";

const kinds = ["easy", "buried", "missing", "failure", "dispute", "distractor"] as const;
const plan = freezeTrial(
  Array.from({ length: 12 }, (_, i) => ({
    id: "case" + i,
    kind: kinds[i % 6],
    risk: true,
    useful: true,
    receiverDigest: trialDigest(i),
    handDigest: trialDigest([]),
    rubricDigest: trialDigest("criterion"),
  })),
  { seed: "private-seed", client: "codex", configDigest: trialDigest("runtime"), tokenLimit: 100, toolLimit: 3, humanMsLimit: 100, feeMicrosLimit: 0 },
);
test("reject repository output before creating files, including ignored children and junction aliases", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "ac-output-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  for (const kind of ["linked", "main"]) {
    const repo = join(parent, kind);
    const ignored = join(repo, "ignored");
    mkdirSync(ignored, { recursive: true });
    if (kind === "main") mkdirSync(join(repo, ".git"));
    else writeFileSync(join(repo, ".git"), "gitdir: ../other");
    writeFileSync(join(repo, ".gitignore"), "ignored/");
    const alias = join(parent, kind + "-alias");
    symlinkSync(ignored, alias, process.platform === "win32" ? "junction" : "dir");
    for (const base of [repo, ignored, alias]) {
      const target = join(base, "out");
      assert.throws(() => privateStudyDirectory(target), /outside Git/);
      assert.throws(() => createStudyJournal(target, plan, plan.digest), /outside Git/);
      assert.equal(existsSync(target), false);
    }
  }
  const folder = join(parent, "new");
  assert.doesNotThrow(() => privateStudyDirectory(folder));
  assert.equal(existsSync(folder), false);
});

function fixture(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), "ac-study-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const path = join(parent, "attempt");
  const create = () => createStudyJournal(path, plan, plan.digest);
  const journal = create();
  const read = (root?: string) => readStudyJournal(path, plan, plan.digest, root);
  const file = (n: number) => join(path, String(n).padStart(4, "0") + ".json");
  const run = () => {
    for (const [i, slot] of plan.schedule.entries()) {
      journal.start(i);
      journal.finish(i, { blindId: slot.blindId, privateText: "生成演练" });
    }
  };
  return { journal, read, create, file, run, parent, path };
}

test("start and completion are append-only and interruption is final", (t) => {
  const { journal, read, create } = fixture(t);
  assert.throws(create);
  assert.deepEqual(read(), { state: "incomplete", finished: [], active: null, remaining: 36 });
  assert.throws(() => journal.start(1));
  assert.throws(() => journal.finish(0, {}));
  journal.start(0);
  assert.equal(read().active, 0);
  assert.throws(() => journal.start(0));
  assert.throws(() => journal.finish(1, {}));
  assert.throws(() => journal.interrupt(1, "wrong index"));
  const record = { value: "original" };
  journal.finish(0, record);
  record.value = "changed";
  assert.throws(() => journal.finish(0, record));
  journal.start(1);
  assert.deepEqual(read(), { state: "incomplete", finished: [{ value: "original" }], active: 1, remaining: 35 });
  journal.interrupt(1, { reason: "cancelled" });
  assert.deepEqual(read(), { state: "interrupted", finished: [{ value: "original" }], active: null, remaining: 35, detail: { reason: "cancelled" } });
  assert.throws(() => journal.finish(1, record));
  assert.throws(() => journal.interrupt(1, "again"));
  assert.throws(() => journal.start(2));
  assert.throws(() => journal.seal());
  assert.throws(create);
});

test("only the complete journal matches its external seal, even for identical practice inputs", (t) => {
  const { journal, run, read, path, file, parent } = fixture(t);
  run();
  assert.equal(read().state, "incomplete");
  assert.equal(read().remaining, 0);
  assert.throws(() => journal.start(36));
  const root = journal.seal();
  assert.match(root, /^[a-f0-9]{64}$/);
  assert.throws(() => read());
  assert.throws(() => journal.seal());
  assert.throws(() => readStudyJournal(path, plan, trialDigest("different"), root));
  assert.throws(() => readStudyJournal(path, { ...plan, schedule: plan.schedule.toReversed() }, plan.digest, root));
  assert.deepEqual(read(root), {
    state: "complete",
    active: null,
    remaining: 0,
    finished: plan.schedule.map((s) => ({ blindId: s.blindId, privateText: "生成演练" })),
  });
  assert.deepEqual(readdirSync(parent), ["attempt"]);
  assert.ok(!readFileSync(file(0), "utf8").includes(plan.options.seed));
  const other = fixture(t);
  other.run();
  const alternate = other.journal.seal();
  assert.notEqual(root, alternate);
  assert.throws(() => read(alternate));
  writeFileSync(file(2), readFileSync(other.file(2)));
  assert.throws(() => read(root));
});

test("refuse collisions and invalid payloads without advancing or resuming", (t) => {
  const { file, journal, read } = fixture(t);
  journal.start(0);
  writeFileSync(file(2), "unrelated");
  assert.throws(() => journal.finish(0, {}));
  assert.equal(readFileSync(file(2), "utf8"), "unrelated");
  assert.throws(() => read(), /Unreadable/);
  assert.throws(() => journal.start(1));
  for (const bad of [undefined, NaN, { x: undefined }, new Date(0)]) {
    const attempt = fixture(t);
    attempt.journal.start(0);
    assert.throws(() => attempt.journal.finish(0, bad));
    assert.equal(attempt.read().active, 0);
    assert.throws(() => attempt.journal.finish(0, {}));
    assert.throws(() => attempt.journal.start(1));
  }
});

test("readback rejects edited or torn entries, gaps, and unexpected trailing records", (t) => {
  const { journal, read, file, run } = fixture(t);
  run();
  const root = journal.seal();
  const old = readFileSync(file(2), "utf8");
  const record = JSON.parse(old);
  for (const value of [
    old.trimEnd(),
    JSON.stringify({ ...record, blindId: plan.schedule[1].blindId }) + "\n",
    JSON.stringify({ ...record, payload: {} }) + "\n",
    JSON.stringify({ ...record, index: 1 }) + "\n",
    JSON.stringify({ ...record, extra: true }) + "\n",
    readFileSync(file(4), "utf8"),
  ]) {
    writeFileSync(file(2), value);
    assert.throws(() => read(root));
  }
  writeFileSync(file(2), '{"private":"DO-NOT-LOG"');
  assert.throws(
    () => read(root),
    (err: Error) => err.message === "Unreadable Codex practice journal",
  );
  writeFileSync(file(2), old);
  writeFileSync(file(74), old);
  assert.throws(() => read(root));
  rmSync(file(74));
  rmSync(file(73));
  assert.throws(() => read(root));
  assert.equal(read().state, "incomplete");
  rmSync(file(1));
  assert.throws(() => read());
});

test("seal checks durable bytes and rejects modification during a run", (t) => {
  const { run, file, journal } = fixture(t);
  run();
  writeFileSync(file(2), readFileSync(file(4)));
  assert.throws(() => journal.seal());
  assert.throws(() => journal.seal());
});
