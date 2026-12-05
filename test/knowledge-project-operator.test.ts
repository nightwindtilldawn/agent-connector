import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { approvedRepository, attemptStatus, finishAttempt, reserveAttempt } from "../operators/project-read-reservation.mjs";
import { ApprovedProjectReads } from "../operators/project-read-store.mjs";
import { openDb } from "../src/db.ts";
import { APPROVED_PROJECT_PROFILE as profile, APPROVED_PROJECT_QUERY as query } from "../src/knowledge/claude-task-launcher.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { Projects } from "../src/messaging/projects.ts";

const execute = promisify(execFile);
const windows = { skip: process.platform !== "win32" };

async function scratch(t: import("node:test").TestContext) {
  const temp = await realpath(tmpdir()),
    dir = await mkdtemp(join(temp, "ac-operator-unit-"));
  t.after(async () => {
    const target = await realpath(dir);
    assert.ok(target === dir && dirname(target) === temp && basename(target).startsWith("ac-operator-unit-"));
    await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });
  return dir;
}

test("the operator reservation survives a competitor, a restart and incomplete setup", async (t) => {
  const dir = await scratch(t);
  assert.equal(await attemptStatus(dir), "unused");
  const module = new URL("../operators/project-read-reservation.mjs", import.meta.url).href;
  const claim = () =>
    execute(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {reserveAttempt} from ${JSON.stringify(module)}; try { await reserveAttempt(process.argv[1]); } catch { process.exitCode=1; }`,
        dir,
      ],
      { windowsHide: true },
    );
  const pair = await Promise.allSettled([claim(), claim()]);
  assert.equal(pair.filter((outcome) => outcome.status === "fulfilled").length, 1);
  assert.equal(await attemptStatus(dir), "reserved");
  await assert.rejects(claim());
  await assert.rejects(reserveAttempt(dir), { code: "EEXIST" });
  // A terminal outcome is metadata only. It never releases the consumed directory.
  const occupied = join(dir, "AgentConnectorProjectRead-84-85-v1");
  await finishAttempt(occupied, "stopped");
  await assert.rejects(finishAttempt(occupied, "completed"), { code: "EEXIST" });
  assert.equal(await attemptStatus(dir), "stopped");
  await assert.rejects(claim());
});

test("the actual operator worker refuses before activation with an uncorroborated profile location", windows, async (t) => {
  const dir = await scratch(t);
  const command = fileURLToPath(new URL("../operators/claude-project-read.mjs", import.meta.url));
  // A shallow CI clone or fork lacks the approved local checkout's merge history or origin.
  const stage = (await approvedRepository(dirname(command)).catch(() => null)) ? "account-location" : "project-selection";
  await assert.rejects(
    execute(process.execPath, [command, "--run-approved-project-read"], {
      env: { ...process.env, LOCALAPPDATA: dir },
      windowsHide: true,
      timeout: 15000,
    }),
    (error: Error & { stdout?: string }) => {
      assert.match(error.stdout ?? "", /"state":"incomplete"/);
      const report = JSON.parse(error.stdout!.trim().split("\n").at(-1)!);
      assert.deepEqual(report, { state: "incomplete", stage, consumed: false });
      return true;
    },
  );
});

test("fresh and replayed milestone reads enforce exact order, request identity, live scope, and the existing budget", windows, async (t) => {
  const root = await scratch(t),
    db = openDb(":memory:");
  t.after(() => db.close());
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const project = new Projects(db).register(workspace);
  assert.ok(project.ok);
  const enrollment = randomUUID(),
    revision = randomUUID(),
    unit = randomUUID(),
    audience = randomUUID();
  const quote = query + " generated " + randomUUID(),
    digest = createHash("sha256").update(quote).digest("hex");
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", root: project.root, id: enrollment });
  new OwnerCuration(db, owner).change({ action: "submit", enrollment, item: revision, id: revision, predecessor: null, body: quote });
  const store = new ApprovedProjectReads(db, revision, digest);
  const { epoch } = store.setTrust(profile, null);
  const collection = store.configure(enrollment, { name: "Task evidence", audience, includeNew: false }, null).collection!;
  const active = store.classify(enrollment, collection.id, [revision], true).collection!;
  const caller = { unit, profile, audience };
  const now = Date.now();
  store.grant({ ...caller, enrollment, epoch: epoch!, collection: active.id, launchedAt: now, expiresAt: now + 60000, operations: ["search", "read"] });
  const search = randomUUID(),
    read = randomUUID(),
    live = () => true;
  const n = () => db.prepare("SELECT count(*) AS n FROM knowledge_read_debits").get()?.n;
  assert.equal(store.read(caller, revision, digest, read, live), null);
  assert.equal(store.search(caller, "other", search, live), null);
  assert.equal(n(), 0);
  const found = store.search(caller, query, search, live);
  assert.deepEqual(found?.matches, [{ revision, digest }]);
  assert.deepEqual(store.search(caller, query, search, live), found);
  assert.equal(store.search(caller, query, randomUUID(), live), null);
  assert.equal(store.read(caller, revision, digest, search, live), null);
  assert.equal(store.read(caller, randomUUID(), digest, read, live), null);
  assert.equal(store.read(caller, revision, "0".repeat(64), read, live), null);
  assert.equal(n(), 1);
  const concurrent = await Promise.all([read, randomUUID()].map((id) => Promise.resolve().then(() => store.read(caller, revision, digest, id, live))));
  assert.equal(concurrent[0]?.source.quote, quote);
  assert.equal(concurrent[1], null);
  assert.deepEqual(store.read(caller, revision, digest, read, live), concurrent[0]);
  store.revoke(unit);
  assert.equal(store.read(caller, revision, digest, read, live), null);
  assert.equal(n(), 2);
});
