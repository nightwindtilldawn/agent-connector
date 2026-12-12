// The owner's authorization of operations (docs/operation-authorization.md): each rule, at the module, at storage for
// what no code path may skip, and at the routes for who may call what.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { approvalMs, MAX_APPROVAL_MS, OPERATIONS, type Operation } from "../src/operation-registry.ts";
import { OperationError, Operations, REQUEST_MS } from "../src/operations.ts";
import { audienceOf } from "../src/workbench-auth.ts";

const MINUTE = 60_000;
const hex = (n: number) => randomBytes(n).toString("hex");
const binds = { revision: hex(20), protocol: hex(32), bundle: hex(32) };
const CASE = "case-attempt.case-2.attempt-1";
const RERUN = "case-attempt.case-2.attempt-2";
const PROBE = "probe.claude.reads.scope";
const STEPS = ["task.B.preparer", "task.B.receiver", "task.D.preparer", "task.D.receiver"];
const shown = (r: { id: string; operation: string; digest: string }) => ({ request: r.id, operation: r.operation, digest: r.digest });
const refuses = (code: string, run: () => unknown) => assert.throws(run, (e) => e instanceof OperationError && e.code === code, code);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ac-operations-"));
  const db = openDb(join(dir, "ledger.db"));
  let now = 1_000_000_000;
  const ops = new Operations(db, () => now);
  const ask = (uses: string[], operation = "r1-execution", scopeBinds: Record<string, string> = binds) => {
    const secret = hex(32);
    const r = ops.request(operation, { uses, binds: scopeBinds }, createHash("sha256").update(secret).digest("hex"));
    return { r, secret };
  };
  const approve = (r: { id: string; operation: string; digest: string }) =>
    ops.decideRequest({ request: r.id, operation: r.operation, digest: r.digest }, true);
  return {
    db,
    ops,
    ask,
    approve,
    advance: (ms: number) => {
      now += ms;
    },
    approved: (uses: string[]) => {
      const a = ask(uses);
      approve(a.r);
      return a;
    },
    audit: () => db.prepare("SELECT action, outcome, reason, subject, actor FROM audit_log ORDER BY id").all() as Array<Record<string, string>>,
    done: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("operations: a request is asked, approved for exactly what was shown, and each step runs once", () => {
  const t = setup();
  const { r, secret } = t.ask([CASE]);
  assert.equal(r.state, "pending");
  assert.deepEqual(r.uses, [{ name: CASE, label: "Case 2, attempt 1: both arms, four agent tasks" }]);
  assert.equal(JSON.stringify(t.ops.board(true)).includes(secret), false);
  refuses("request-pending", () => t.ops.step(r.id, secret, CASE, STEPS[0]));
  // A decision names the request, its operation and the digest the board showed.
  for (const wrong of [{ digest: hex(32) }, { operation: "r1-rehearsal" }, { digest: undefined }])
    refuses("scope-changed", () => t.ops.decideRequest({ request: r.id, operation: r.operation, digest: r.digest, ...wrong }, true));
  const approved = t.approve(r);
  assert.equal((approved.validUntil as number) - (approved.decidedAt as number), 75 * MINUTE);
  refuses("request-approved", () => t.approve(r));
  for (const step of STEPS) t.ops.step(r.id, secret, CASE, step);
  // A lost answer can't permit a second launch.
  refuses("step-already-recorded", () => t.ops.step(r.id, secret, CASE, STEPS[0]));
  refuses("unknown-step", () => t.ops.step(r.id, secret, CASE, "probe-run"));
  refuses("use-not-approved", () => t.ops.step(r.id, secret, "case-attempt.case-3.attempt-1", STEPS[0]));
  const views = t.audit().length;
  refuses("unknown-request", () => t.ops.own(r.id, hex(32)));
  assert.equal(t.audit().length, views + 1, "a wrong secret is recorded");
  refuses("scope-changed", () => t.ops.revoke({ ...shown(r), digest: hex(32) }));
  for (const bad of [hex(32), undefined, "", r.digest]) refuses("unknown-request", () => t.ops.step(r.id, bad, CASE, STEPS[0]));
  assert.deepEqual(
    t.ops.own(r.id, secret).steps.map((s) => s.step),
    STEPS,
  );
  assert.equal(t.ops.end(r.id, secret).state, "ended");
  refuses("request-ended", () => t.ops.step(r.id, secret, CASE, STEPS[0]));
  refuses("request-ended", () => t.ops.revoke(shown(r)));
  // A use is spent under any later request, revision or bundle.
  refuses("use-already-spent", () => t.ask([CASE], "r1-execution", { ...binds, revision: hex(20), bundle: hex(32) }));
  t.done();
});

test("operations: the registry decides what can be asked, and the requester can't add anything", () => {
  const t = setup();
  const h = hex(32);
  const good = { uses: [CASE], binds };
  for (const [code, operation, scope, secret] of [
    ["unknown-operation", "r1", good, h],
    ["unknown-operation", "constructor", good, h],
    ["scope-fields", "r1-execution", { ...good, validUntil: 9e15 }, h],
    ["scope-fields", "r1-execution", null, h],
    ["scope-binds", "r1-execution", { uses: [CASE], binds: { ...binds, billing: "any" } }, h],
    ["scope-binds", "r1-execution", { uses: [CASE], binds: { ...binds, revision: "main" } }, h],
    ["scope-uses", "r1-execution", { uses: [], binds }, h],
    ["scope-uses", "r1-execution", { uses: [CASE, "case-attempt.case-3.attempt-1"], binds }, h],
    ["scope-uses", "r1-execution", { uses: [PROBE, "probe.claude.reads.deletion"], binds }, h], // one, until the owner agrees to more
    ["unknown-use", "r1-execution", { uses: ["case-attempt.case-7.attempt-1"], binds }, h],
    ["unknown-use", "r1-execution", { uses: ["case-attempt.case-1.attempt-3"], binds }, h],
    ["unknown-use", "r1-execution", { uses: ["probe.codex.owner.approved"], binds }, h],
    ["unknown-use", "r1-execution", { uses: ["probe.codex.reads_scope"], binds }, h],
    ["unknown-use", "r1-execution", { uses: [`${CASE}\n`], binds }, h],
    ["unknown-use", "r1-execution", { uses: [`rehearsal.tasks.claude.${randomUUID()}`], binds }, h],
    ["unknown-use", "r1-rehearsal", { uses: [CASE], binds: { revision: binds.revision, cases: hex(32) } }, h],
    ["no-secret", "r1-execution", good, "short"],
  ] as const)
    refuses(code, () => t.ops.request(operation, scope, secret));
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM operation_requests").get()?.n, 0);
  assert.equal(
    t.audit().every((a) => a.outcome === "refused" && a.reason),
    true,
    "every refusal is recorded",
  );
  t.done();
});

test("operations: an approval never lasts over four hours, however long its uses are", () => {
  const HOUR = 60 * 60_000;
  const MARGIN = 15 * 60_000;
  assert.equal(MAX_APPROVAL_MS, 4 * HOUR);
  // No registered use is long enough to reach the limit, so these lengths are made up.
  const op: Operation = {
    title: "Test",
    summary: "",
    billing: "",
    binds: {},
    maxUses: 5,
    use: (name) => ({ steps: ["run"], ms: Number(name), label: name, group: "test" }),
  };
  const lasts = (...ms: number[]) => approvalMs(op, { uses: ms.map(String), binds: {} });
  assert.equal(lasts(HOUR), HOUR + MARGIN, "under the limit: the use's own length and the margin");
  assert.equal(lasts(4 * HOUR - MARGIN - 1), 4 * HOUR - 1);
  assert.equal(lasts(4 * HOUR - MARGIN), 4 * HOUR, "exactly at the limit");
  assert.equal(lasts(4 * HOUR - MARGIN + 1), 4 * HOUR, "a millisecond over is cut down");
  assert.equal(lasts(24 * HOUR), 4 * HOUR);
  assert.equal(lasts(2 * HOUR, 2 * HOUR + 1), 4 * HOUR, "several uses add up to the same limit");
});

test("operations: expiry, revocation and a clock set back all end an approval for good", () => {
  const t = setup();
  // An unanswered request expires.
  const late = t.ask([CASE]);
  t.advance(REQUEST_MS);
  refuses("request-expired", () => t.approve(late.r));
  // An approval ends at its time, to the millisecond, and nothing extends it.
  const short = t.approved([PROBE]);
  t.advance(35 * MINUTE - 1);
  assert.equal(t.ops.own(short.r.id, short.secret).state, "approved");
  t.advance(1);
  refuses("request-expired", () => t.ops.step(short.r.id, short.secret, PROBE, "probe-run"));
  refuses("request-expired", () => t.approve(short.r));
  // It wasn't used, so it can be asked for again. Revocation stops it at once.
  const again = t.approved([PROBE]);
  t.ops.revoke(shown(again.r));
  refuses("request-revoked", () => t.ops.step(again.r.id, again.secret, PROBE, "probe-run"));
  refuses("request-revoked", () => t.approve(again.r));
  const last = t.approved([PROBE]);
  // Any recorded time counts, a refusal's too, and a refusal for the clock is itself recorded.
  t.advance(5 * MINUTE);
  refuses("unknown-step", () => t.ops.step(last.r.id, last.secret, PROBE, "x"));
  t.advance(-1);
  refuses("clock-went-back", () => t.ops.step(last.r.id, last.secret, PROBE, "probe-run"));
  refuses("clock-went-back", () => t.ops.own(last.r.id, last.secret));
  assert.deepEqual(
    t
      .audit()
      .slice(-2)
      .map((a) => [a.action, a.reason]),
    [
      ["operation-step", "clock-went-back"],
      ["operation-view", "clock-went-back"],
    ],
  );
  t.advance(1);
  t.ops.step(last.r.id, last.secret, PROBE, "probe-run");
  t.done();
});

test("operations: one open request, interrupted uses stay spent, and a rerun needs its first attempt", () => {
  const t = setup();
  refuses("first-attempt-missing", () => t.ask([RERUN]));
  const first = t.ask([CASE]);
  refuses("another-request-is-open", () => t.ask([PROBE]));
  // A rehearsal is another operation, with its own records.
  const rehearsal = t.ask([`rehearsal.tasks.claude.${randomUUID()}`], "r1-rehearsal", { revision: binds.revision, cases: hex(32) });
  t.approve(rehearsal.r);
  refuses("use-not-approved", () => t.ops.step(rehearsal.r.id, rehearsal.secret, CASE, STEPS[0]));
  t.approve(first.r);
  refuses("unknown-request", () => t.ops.step(first.r.id, rehearsal.secret, CASE, STEPS[0]));
  t.ops.step(first.r.id, first.secret, CASE, STEPS[0]);
  t.ops.end(first.r.id, first.secret);
  refuses("use-already-spent", () => t.ask([CASE]));
  const rerun = t.ask([RERUN]);
  assert.equal(t.ops.end(rerun.r.id, rerun.secret).state, "withdrawn");
  refuses("request-withdrawn", () => t.approve(rerun.r));
  for (let i = 0; i < 18; i++) t.ops.end(...(Object.values((({ r, secret }) => ({ a: r.id, b: secret }))(t.ask([RERUN]))) as [string, string]));
  refuses("too-many-requests", () => t.ask([RERUN]));
  t.done();
});

test("operations: storage refuses what no code path may do", () => {
  const t = setup();
  const { r, secret } = t.approved([CASE]);
  t.ops.step(r.id, secret, CASE, STEPS[0]);
  const no = (sql: string, message: RegExp = /./) => assert.throws(() => t.db.exec(sql), message, sql);
  const step = (use: string, s: string, request: string, at: number) =>
    `INSERT OR REPLACE INTO operation_steps (operation, use, step, request, at) VALUES ('r1-execution', '${use}', '${s}', '${request}', ${at})`;
  no(`UPDATE operation_requests SET valid_until = valid_until + 1`, /asked for|closed/);
  no(`UPDATE operation_requests SET scope = '{}', state = 'ended'`, /asked for/);
  no(`UPDATE operation_requests SET secret_hash = 'x', state = 'ended'`, /asked for/);
  no(`UPDATE operation_requests SET state = 'pending'`, /closed/);
  no(`DELETE FROM operation_requests`, /kept/);
  no(`DELETE FROM operation_steps`, /kept/);
  no(`UPDATE operation_steps SET use = 'x'`, /never changes/);
  no(step(CASE, STEPS[0], r.id, 1_000_000_000), /once/);
  no(step(CASE, STEPS[1], r.id, 1_000_000_000 + 75 * MINUTE), /live approval/);
  no(step(CASE, STEPS[1], r.id, 999_999_999), /live approval/);
  no(step("case-attempt.case-3.attempt-1", STEPS[0], r.id, 1_000_000_000), /live approval/);
  no(
    `INSERT OR REPLACE INTO operation_steps (rowid, operation, use, step, request, at) SELECT rowid, operation, use, 'task.B.receiver', request, at FROM operation_steps`,
    /once/,
  );
  no(`UPDATE operation_requests SET id = NULL, state = 'ended', ended_at = 1000000000`, /asked for|NOT NULL/);
  no(`UPDATE operation_requests SET state = NULL`, /closed|NOT NULL/);
  // A request can't arrive approved, replace another, or be approved outside its window or for another length.
  const row = (id: string, state = "pending", plan = '[{"use":"u","step":"probe-run"}]', expires = 1_800_010) =>
    `INSERT OR REPLACE INTO operation_requests (id, operation, scope, digest, plan, approval_ms, secret_hash, state, created_at, expires_at) VALUES (${id}, 'r1-rehearsal', '{}', 'd', '${plan}', 1000, '${"0".repeat(64)}', '${state}', 10, ${expires})`;
  no(row("'new'", "approved"), /undecided/);
  no(row(`'${r.id}'`), /undecided/);
  no(row("NULL"), /NOT NULL/);
  no(row("'new'", "pending", "[]"), /CHECK/);
  for (const expires of [1_800_009, 1_800_011, 86_400_010]) no(row("'new'", "pending", undefined, expires), /CHECK/);
  t.db.exec(row("'new'"));
  no(`UPDATE operation_requests SET valid_until = 1015 WHERE id = 'new'`, /asked for/);
  no(row("'new2'").replace("expires_at)", "expires_at, valid_until)").replace("1800010)", "1800010, 1015)"), /CHECK/);
  no(row("'other'"), /kept|UNIQUE/);
  const approve = (decided: string, until: string) =>
    `UPDATE operation_requests SET state = 'approved', decided_at = ${decided}, valid_until = ${until} WHERE id = 'new'`;
  for (const [decided, until] of [
    ["1800010", "1801010"],
    ["9", "1009"],
    ["15", "1016"],
    ["15", "1014"],
    ["15", "NULL"],
    ["NULL", "1015"],
    ["NULL", "NULL"],
    ["15.5", "1015.5"],
  ])
    no(approve(decided, until), /CHECK/);
  t.db.exec(approve("15", "1015"));
  const rehearse = (use: string, s: string, at: number) =>
    `INSERT INTO operation_steps (operation, use, step, request, at) VALUES ('r1-rehearsal', '${use}', '${s}', 'new', ${at})`;
  no(rehearse("u", "task.B.receiver", 16), /live approval/);
  no(rehearse("v", "probe-run", 16), /live approval/);
  t.db.exec(rehearse("u", "probe-run", 16));
  const end = (at: number) => `UPDATE operation_requests SET state = 'revoked', ended_at = ${at} WHERE id = 'new'`;
  no(end(15), /asked for/);
  t.db.exec(end(16));
  t.ops.revoke(shown(r));
  no(step(CASE, STEPS[1], r.id, 1_000_000_000), /live approval/);
  no(`UPDATE operation_requests SET state = 'approved' WHERE id = '${r.id}'`, /closed/);
  t.done();
});

test("operations: the engine's routes keep asking, deciding and agents apart", () => {
  const id = randomUUID();
  assert.equal(audienceOf("POST", "/api/v1/operations/requests"), "hook");
  for (const a of ["view", "step", "end"]) assert.equal(audienceOf("POST", `/api/v1/operations/requests/${id}/${a}`), "hook");
  // Everything else, deciding included, is the workbench's.
  for (const p of ["", "/decisions", `/requests/${id}`, `/requests/${id}/approve`, `/requests/${id}/step/`, `/requests/${id}/view/../../decisions`])
    assert.equal(audienceOf("POST", `/api/v1/operations${p}`), "workbench", p);
  assert.equal(audienceOf("GET", "/api/v1/operations/requests"), "workbench");
  // No entry lets a requester choose the length or the billing rule.
  for (const op of Object.values(OPERATIONS))
    assert.equal(
      Object.keys(op.binds).some((b) => /bill|credit|time|until|expire/i.test(b)),
      false,
    );
});
