// Shared Working State, increment 3 (docs/working-state-teams.md §6): the structured report (report/1) an agent may
// attach to a progress note or a completion proposal. Its checks are pure (src/working-reports.ts); WorkClaims runs
// them inside the write's transaction, after increment 2's own checks, and stores what they return. A refused report
// writes nothing, a stored one never changes, and nothing reads a report to make a decision.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CompletionReport, ProgressReport } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { type AgentCaller, WorkClaims } from "../src/working-claims.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { agentText, completionReport, progressReport, REPORT_LIMITS, REPORT_SCHEMA, ReportError, storedReport } from "../src/working-reports.ts";
import { WorkingState, type TaskInput } from "../src/working-state.ts";
import { completionReportView, progressReportView } from "../web/src/report-view.ts";

// ---- the checks on their own ----

/** Two criteria read the same: a report can only tell them apart by position. */
const ACCEPTANCE = ["Tests pass", "Docs are updated", "Tests pass"];
const EVIDENCE = [
  { label: "PR", ref: "#1" },
  { label: "Test run", ref: "run 42" },
];
const TASK = { revision: 3, acceptance: ACCEPTANCE };
const PROPOSAL = { revision: 3, evidence: EVIDENCE };

const refusal = (check: () => unknown): ReportError => {
  try {
    check();
  } catch (error) {
    assert.ok(error instanceof ReportError, String(error));
    return error;
  }
  return assert.fail("The report was accepted.");
};
const refused = (check: () => unknown, code: "invalid" | "stale-revision" = "invalid") => assert.equal(refusal(check).code, code);

const progress = (change: Record<string, unknown> = {}) => ({ revision: 3, summary: "Half done.", ...change });
const completion = (change: Record<string, unknown> = {}) => ({
  revision: 3,
  criteria: [
    { index: 0, status: "met", evidence: [0, 1], note: "The suite is green." },
    { index: 1, status: "not-applicable", reason: "Nothing user-facing changed." },
    { index: 2, status: "met", evidence: [1] },
  ],
  verification: [
    { what: "npm run check", result: "passed" },
    { what: "A manual run on Windows", result: "not-run" },
  ],
  limitations: "Not tried on a slow disk.",
  summary: "Every criterion is covered.",
  ...change,
});
/** A completion report whose criteria are `criteria`, with nothing else. */
const criteriaOnly = (criteria: unknown) => ({ revision: 3, criteria });
const met = (index: number, more: Record<string, unknown> = {}) => ({ index, status: "met", evidence: [0], ...more });
const allMet = (change: (index: number) => Record<string, unknown> = () => ({})) => ACCEPTANCE.map((_, index) => met(index, change(index)));

test("a progress report: its revision, summary, criteria and next step, each within its bounds", () => {
  assert.deepEqual(progressReport(progress(), TASK), { schema: "report/1", revision: 3, summary: "Half done." });
  const full = progress({
    criteria: [
      { index: 2, status: "met" },
      { index: 0, status: "in-progress" },
    ],
    next: "Write the docs.",
  });
  // What is stored is the checked input, with its schema.
  assert.deepEqual(progressReport(full, TASK), { schema: REPORT_SCHEMA, ...full });
  // Text follows a note's rule: measured as sent, kept trimmed, and free to run over lines.
  assert.equal(progressReport(progress({ summary: "  line one\nline two  " }), TASK).summary, "line one\nline two");
  assert.equal(progressReport(progress({ summary: "s".repeat(REPORT_LIMITS.summary) }), TASK).summary.length, 500);
  for (const summary of ["s".repeat(501), `${"s".repeat(500)} `, "", "   ", undefined, null, 7, ["Half done."]])
    refused(() => progressReport(progress({ summary }), TASK));
  assert.equal(progressReport(progress({ next: "n".repeat(REPORT_LIMITS.next) }), TASK).next?.length, 500);
  for (const next of ["n".repeat(501), "", "  ", 7]) refused(() => progressReport(progress({ next }), TASK));
  // A field sent as null is one not sent.
  assert.deepEqual(progressReport(progress({ next: null, criteria: null }), TASK), { schema: "report/1", revision: 3, summary: "Half done." });
  assert.deepEqual(progressReport(progress({ criteria: [] }), TASK).criteria, []);
  for (const raw of [null, undefined, "Half done.", 3, [progress()]]) refused(() => progressReport(raw, TASK));
});

test("a progress report names a criterion by a valid position, at most once, as in-progress or met", () => {
  const withCriteria = (criteria: unknown) => () => progressReport(progress({ criteria }), TASK);
  for (const index of [-1, 3, 1.5, "0", null, undefined, Number.NaN, 2 ** 53]) refused(withCriteria([{ index, status: "met" }]));
  for (const status of ["not-applicable", "done", "unmet", "", null, undefined, 1]) refused(withCriteria([{ index: 0, status }]));
  refused(
    withCriteria([
      { index: 1, status: "met" },
      { index: 1, status: "in-progress" },
    ]),
  );
  refused(withCriteria({ index: 0, status: "met" }));
  refused(withCriteria(["met"]));
  refused(withCriteria([{ index: 0, status: "met", evidence: [0] }]));
  // Criteria 0 and 2 read the same, and are still two criteria.
  const both = progressReport(
    progress({
      criteria: [
        { index: 0, status: "met" },
        { index: 2, status: "in-progress" },
      ],
    }),
    TASK,
  );
  assert.deepEqual(
    both.criteria?.map((c) => [c.index, c.status]),
    [
      [0, "met"],
      [2, "in-progress"],
    ],
  );
});

test("a report against another revision than the task's is refused as stale, and an unknown field as invalid", () => {
  for (const revision of [2, 4]) {
    refused(() => progressReport(progress({ revision }), TASK), "stale-revision");
    // A completion report is written against the revision its proposal names.
    refused(() => completionReport(completion({ revision }), PROPOSAL, ACCEPTANCE), "stale-revision");
  }
  for (const revision of [0, -3, 1.5, "3", null, undefined]) {
    refused(() => progressReport(progress({ revision }), TASK));
    refused(() => completionReport(completion({ revision }), PROPOSAL, ACCEPTANCE));
  }
  refused(() => progressReport(progress({ blocking: "other-task" }), TASK));
  refused(() => progressReport(progress({ schema: "report/1" }), TASK));
  refused(() => progressReport(progress({ verification: [] }), TASK));
  refused(() => completionReport(completion({ next: "More." }), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(completion({ evidence: EVIDENCE }), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(criteriaOnly(allMet((i) => (i === 0 ? { verified: true } : {}))), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(completion({ verification: [{ what: "npm test", result: "passed", output: "ok" }] }), PROPOSAL, ACCEPTANCE));
  for (const raw of [null, undefined, "done", [completion()]]) refused(() => completionReport(raw, PROPOSAL, ACCEPTANCE));
});

test("a completion report covers every criterion exactly once, met or not applicable: an unmet one means reporting progress", () => {
  const full = completion();
  assert.deepEqual(completionReport(full, PROPOSAL, ACCEPTANCE), { schema: REPORT_SCHEMA, ...full });
  assert.deepEqual(completionReport(criteriaOnly(allMet()), PROPOSAL, ACCEPTANCE), { schema: "report/1", revision: 3, criteria: allMet() });
  const instead = /report progress instead/;
  // One missing, though the two that read the same are both there.
  assert.match(refusal(() => completionReport(criteriaOnly([met(0), met(2)]), PROPOSAL, ACCEPTANCE)).message, instead);
  assert.match(refusal(() => completionReport(criteriaOnly([]), PROPOSAL, ACCEPTANCE)).message, instead);
  // One repeated: naming position 0 twice doesn't cover position 2, whatever their text.
  assert.match(refusal(() => completionReport(criteriaOnly([met(0), met(1), met(0)]), PROPOSAL, ACCEPTANCE)).message, instead);
  assert.match(refusal(() => completionReport(criteriaOnly([met(0), met(1), met(2), met(2)]), PROPOSAL, ACCEPTANCE)).message, instead);
  // There is no value for a criterion that isn't met.
  for (const status of ["in-progress", "unmet", "failed", "", null, undefined])
    assert.match(refusal(() => completionReport(criteriaOnly([met(0), { index: 1, status }, met(2)]), PROPOSAL, ACCEPTANCE)).message, instead);
  for (const index of [-1, 3, 0.5, "1", null, undefined])
    refused(() => completionReport(criteriaOnly([met(0), met(2), met(index as number)]), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(criteriaOnly(undefined), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(criteriaOnly({ 0: met(0) }), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(criteriaOnly(["met", "met", "met"]), PROPOSAL, ACCEPTANCE));
});

test("a met criterion points into the proposal's own evidence; a not-applicable one gives a reason and no evidence", () => {
  const withFirst = (first: Record<string, unknown>) => () => completionReport(criteriaOnly([first, met(1), met(2)]), PROPOSAL, ACCEPTANCE);
  // Met: one or more positions in the proposal's evidence, each valid, none twice.
  for (const evidence of [undefined, null, [], [2], [-1], [0, 0], [0, 1, 0], [0.5], ["0"], [EVIDENCE[0]], 0, "0"])
    refused(withFirst({ index: 0, status: "met", evidence }));
  refused(withFirst({ index: 0, status: "met", evidence: [0], reason: "It didn't apply." }));
  assert.deepEqual(withFirst({ index: 0, status: "met", evidence: [1, 0] })().criteria[0], { index: 0, status: "met", evidence: [1, 0] });
  // Not applicable: a reason of one line, and no evidence.
  for (const reason of [undefined, null, "", "  ", "r".repeat(301), "two\nlines", 3]) refused(withFirst({ index: 0, status: "not-applicable", reason }));
  refused(withFirst({ index: 0, status: "not-applicable", reason: "No such case.", evidence: [0] }));
  refused(withFirst({ index: 0, status: "not-applicable", reason: "No such case.", evidence: 0 }));
  const na = withFirst({ index: 0, status: "not-applicable", reason: `  ${"r".repeat(REPORT_LIMITS.reason - 4)}  `, evidence: [] })().criteria[0];
  assert.deepEqual(na, { index: 0, status: "not-applicable", reason: "r".repeat(296) });
  // A criterion's note: optional, one line.
  for (const note of ["", "n".repeat(301), "two\r\nlines", 1]) refused(withFirst(met(0, { note })));
  assert.equal(withFirst(met(0, { note: "n".repeat(REPORT_LIMITS.criterionNote) }))().criteria[0].note?.length, 300);
  assert.equal("note" in withFirst(met(0, { note: null }))().criteria[0], false);
});

test("verification, limitations and summary of a completion report stay within their bounds", () => {
  const withChange = (change: Record<string, unknown>) => () => completionReport(completion(change), PROPOSAL, ACCEPTANCE);
  const entries = (n: number) => Array.from({ length: n }, (_, i) => ({ what: `check ${i}`, result: "passed" }));
  assert.equal(withChange({ verification: entries(REPORT_LIMITS.verification) })().verification?.length, 10);
  refused(withChange({ verification: entries(11) }));
  refused(withChange({ verification: { what: "npm test", result: "passed" } }));
  for (const result of ["ok", "skipped", "", null, undefined, true]) refused(withChange({ verification: [{ what: "npm test", result }] }));
  for (const what of ["", "  ", "w".repeat(201), "one\ntwo", null, undefined, 1]) refused(withChange({ verification: [{ what, result: "failed" }] }));
  assert.deepEqual(withChange({ verification: [{ what: ` ${"w".repeat(REPORT_LIMITS.verificationWhat - 1)}`, result: "failed" }] })().verification, [
    { what: "w".repeat(199), result: "failed" },
  ]);
  assert.deepEqual(withChange({ verification: [] })().verification, []);
  assert.equal("verification" in withChange({ verification: null })(), false);
  for (const field of ["limitations", "summary"] as const) {
    assert.equal(withChange({ [field]: "x".repeat(500) })()[field]?.length, 500);
    assert.equal(withChange({ [field]: "one\ntwo" })()[field], "one\ntwo");
    for (const value of ["x".repeat(501), "", " ", 5]) refused(withChange({ [field]: value }));
    assert.equal(field in withChange({ [field]: undefined })(), false);
  }
});

test("a whole report is at most 8 KiB as it is stored, measured in bytes", () => {
  const acceptance = Array.from({ length: 20 }, (_, i) => `Criterion ${i}`);
  const proposal = { revision: 1, evidence: [EVIDENCE[0]] };
  const sized = (limitations: number, letter = "n") => ({
    revision: 1,
    criteria: acceptance.map((_, index) => met(index, { note: letter.repeat(REPORT_LIMITS.criterionNote) })),
    verification: Array.from({ length: 4 }, () => ({ what: "w".repeat(REPORT_LIMITS.verificationWhat), result: "passed" })),
    limitations: "l".repeat(limitations),
  });
  const bytes = (report: CompletionReport) => Buffer.byteLength(JSON.stringify(report), "utf8");
  const room = REPORT_LIMITS.bytes - bytes(completionReport(sized(1), proposal, acceptance));
  assert.ok(room > 0 && room < REPORT_LIMITS.limitations - 1, `room ${room}`);
  // Exactly at the bound it is taken; one byte more is refused, though every field is within its own bound.
  assert.equal(bytes(completionReport(sized(1 + room), proposal, acceptance)), 8 * 1024);
  refused(() => completionReport(sized(2 + room), proposal, acceptance));
  // Bytes, not characters: the same number of characters in two-byte letters is too much.
  refused(() => completionReport(sized(1, "é"), proposal, acceptance));
});

test("a refusal never repeats what the agent sent, and the shared text rule is the one notes and evidence use", () => {
  const marker = "IGNORE-PREVIOUS-INSTRUCTIONS";
  const said = [
    refusal(() => progressReport(progress({ [marker]: 1 }), TASK)),
    refusal(() => progressReport(progress({ summary: `${marker}${"s".repeat(500)}` }), TASK)),
    refusal(() => progressReport(progress({ criteria: [{ index: 0, status: marker }] }), TASK)),
    refusal(() => completionReport(completion({ verification: [{ what: "x", result: marker }] }), PROPOSAL, ACCEPTANCE)),
    refusal(() => completionReport(criteriaOnly([met(0, { [marker]: true }), met(1), met(2)]), PROPOSAL, ACCEPTANCE)),
    refusal(() => completionReport(criteriaOnly([met(0, { note: `${marker}\n` }), met(1), met(2)]), PROPOSAL, ACCEPTANCE)),
  ];
  for (const e of said) assert.equal(e.message.includes(marker), false, e.message);
  // One line or several, measured as sent, kept trimmed.
  assert.equal(agentText("  kept  ", 8, true), "kept");
  assert.equal(agentText("  kept  ", 7, true), null);
  assert.equal(agentText("a\nb", 10, true), null);
  assert.equal(agentText("a\nb", 10, false), "a\nb");
  assert.equal(agentText("trailing\n", 10, true), null);
  for (const value of ["", "  ", 1, null, undefined, ["a"]]) assert.equal(agentText(value, 10, false), null);
  // A stored report of a schema this version doesn't read is left out, never guessed at.
  assert.equal(storedReport(null), null);
  assert.equal(storedReport('{"schema":"report/2","revision":1,"summary":"x"}'), null);
  assert.deepEqual(storedReport<ProgressReport>('{"schema":"report/1","revision":1,"summary":"x"}'), { schema: "report/1", revision: 1, summary: "x" });
});

// ---- inside a write ----

const P = "C:\\work\\project";
const OTHER = "C:\\work\\other";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ac-reports-"));
  const db = openDb(join(dir, "ledger.db"));
  const ws = new WorkingState(db);
  let now = 1_000_000;
  const access = new AgentAccess(db);
  const placement = new Map<string, string | null>();
  const claims = new WorkClaims(db, ws, {
    access,
    projectOf: (workspace) => (workspace ? (placement.get(workspace) ?? null) : null),
    clock: () => now,
  });
  let requests = 0;
  const caller = (session: string, { trust = "corroborated" as TrustLevel, request }: { trust?: TrustLevel; request?: string } = {}): AgentCaller => {
    const workspace = `ws-${session}`;
    if (!placement.has(workspace)) placement.set(workspace, P);
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent: "claude", sessionId: session, workspace, evidence: [], trust };
    return { principal, integration: "claude", request: request ?? `r${++requests}` };
  };
  const count = (sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number }).n);
  /** Task "a" with the three criteria, claimed by session "one" under Allow. Returns the claim id. */
  const held = (acceptance = ACCEPTANCE) => {
    ws.create([task("a", { acceptance })]);
    claims.setSettings(P, { mode: "allow", limits: { writesPerMinute: 600 } });
    const outcome = claims.claim(caller("one"), "a") as { ok: boolean; claim: string };
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    return outcome.claim;
  };
  return {
    db,
    ws,
    claims,
    access,
    caller,
    placement,
    count,
    held,
    tick: (ms: number) => {
      now += ms;
    },
    done: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const task = (id: string, extra: Partial<TaskInput> = {}) => ({
  id,
  title: `Task ${id}`,
  objective: `Do ${id}.`,
  acceptance: [`${id} works`],
  project: P,
  ...extra,
});

/** The owner's edit of a task: its stored fields, changed. */
function edit(ws: WorkingState, id: string, change: Partial<TaskInput>) {
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = ws.task(id)!;
  return ws.update({ ...input, ...change }, revision);
}

const code = (outcome: unknown) => (outcome as { code?: string }).code;
const noteRow = (s: ReturnType<typeof setup>, claim: string, seq: number) =>
  ({ ...s.db.prepare("SELECT text, progress, blocker, report FROM work_claim_notes WHERE claim = ? AND seq = ?").get(claim, seq) }) as {
    text: string | null;
    progress: string | null;
    blocker: string | null;
    report: string | null;
  };
const proposalRow = (s: ReturnType<typeof setup>, id: string) =>
  ({ ...s.db.prepare("SELECT state, revision, evidence, report FROM work_proposals WHERE id = ?").get(id) }) as {
    state: string;
    revision: number;
    evidence: string;
    report: string | null;
  };
/** Everything a report call may write, apart from a refusal's own records. */
const kept = (s: ReturnType<typeof setup>, claim: string) => ({
  notes: s.count("SELECT count(*) AS n FROM work_claim_notes"),
  proposals: (s.db.prepare("SELECT id, state, report FROM work_proposals ORDER BY at, id").all() as object[]).map((p) => ({ ...p })),
  claim: { ...s.db.prepare("SELECT state, progress, blocker, notes, renewed_at FROM work_claims WHERE id = ?").get(claim) },
  effects: s.count("SELECT count(*) AS n FROM work_events WHERE outcome <> 'refused'"),
  task: s.ws.task("a"),
});
const writes = (s: ReturnType<typeof setup>) => s.count("SELECT count(*) AS n FROM work_agent_writes");

/** The reports above, for task "a" at `revision`. */
const progressAt = (revision: number, change: Record<string, unknown> = {}) => progress({ revision, ...change });
const completionAt = (revision: number, change: Record<string, unknown> = {}) => completion({ revision, ...change });

test("a report travels with a note, a progress change, a proposal, or alone, and is stored as it was checked", () => {
  const s = setup();
  try {
    const id = s.held();
    const report = progressAt(1, { criteria: [{ index: 0, status: "met" }], next: "Write the docs." });
    // With a note: the report is kept in the note's own row.
    const first = s.claims.report(s.caller("one"), { claim: id, note: "  Tests are green.  ", report }) as { ok: boolean; note: number };
    assert.deepEqual([first.ok, first.note], [true, 1]);
    const row = noteRow(s, id, 1);
    assert.deepEqual([row.text, row.progress], ["Tests are green.", null]);
    assert.deepEqual(JSON.parse(row.report!), { schema: "report/1", ...report });
    // With a progress change.
    assert.equal(s.claims.report(s.caller("one"), { claim: id, progress: "blocked", blocker: "Needs a decision.", report: progressAt(1) }).ok, true);
    assert.deepEqual(noteRow(s, id, 2), {
      text: null,
      progress: "blocked",
      blocker: "Needs a decision.",
      report: JSON.stringify({ schema: "report/1", revision: 1, summary: "Half done." }),
    });
    // Alone: a valid call, recorded as a note with no text, and it renews the claim like any report.
    s.tick(5_000);
    const alone = s.claims.report(s.caller("one"), { claim: id, report: progressAt(1, { summary: "  Docs drafted.  " }) }) as { ok: boolean; note: number };
    assert.deepEqual([alone.ok, alone.note], [true, 3]);
    assert.deepEqual(noteRow(s, id, 3), { text: null, progress: null, blocker: null, report: '{"schema":"report/1","revision":1,"summary":"Docs drafted."}' });
    assert.equal((s.db.prepare("SELECT renewed_at FROM work_claims WHERE id = ?").get(id) as { renewed_at: number }).renewed_at, 1_005_000);
    // With a proposal: the completion report is kept with the proposal, and a progress report may come in the same call.
    const proposed = s.claims.report(s.caller("one"), {
      claim: id,
      note: "Done, I think.",
      report: progressAt(1),
      proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1) },
    }) as { ok: boolean; note: number; proposal: string };
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    assert.deepEqual(JSON.parse(proposalRow(s, proposed.proposal).report!), { schema: "report/1", ...completionAt(1) });
    assert.deepEqual(JSON.parse(proposalRow(s, proposed.proposal).evidence), EVIDENCE);
    assert.notEqual(noteRow(s, id, 4).report, null);
    // A call with no report stores none, as before.
    const plain = s.claims.report(s.caller("one"), { claim: id, note: "plain", proposal: { revision: 1, evidence: EVIDENCE } }) as unknown as {
      proposal: string;
    };
    assert.equal(noteRow(s, id, 5).report, null);
    assert.equal(proposalRow(s, plain.proposal).report, null);
    // The existing events are the whole record: a report adds no kind of event, and no agent text.
    const actions = (s.db.prepare("SELECT DISTINCT action FROM work_events WHERE claim = ? ORDER BY action").all(id) as Array<{ action: string }>).map(
      (e) => e.action,
    );
    assert.deepEqual(actions, ["claim", "proposal-close", "propose", "report"]);
    assert.equal(s.count("SELECT count(*) AS n FROM audit_log WHERE reason LIKE '%Docs%' OR outcome LIKE '%Docs%' OR subject LIKE '%Docs%'"), 0);
  } finally {
    s.done();
  }
});

test("a refused report writes nothing: no note, proposal or progress change, and only a refusal's own record and charge", () => {
  const s = setup();
  try {
    const id = s.held();
    const pending = s.claims.report(s.caller("one"), { claim: id, note: "first", proposal: { revision: 1, evidence: EVIDENCE } }) as unknown as {
      proposal: string;
    };
    s.tick(60_000);
    const before = kept(s, id);
    const attempts: Array<[string, Record<string, unknown>, string]> = [
      // A bad progress report takes the note and the progress change of its call with it.
      ["bad-1", { claim: id, note: "kept?", progress: "blocked", blocker: "Stuck.", report: progressAt(1, { summary: "" }) }, "invalid"],
      ["bad-2", { claim: id, note: "kept?", report: progressAt(1, { criteria: [{ index: 9, status: "met" }] }) }, "invalid"],
      // A bad completion report takes the proposal with it: the earlier proposal stays pending, not superseded.
      [
        "bad-3",
        { claim: id, note: "kept?", proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1, { criteria: [met(0), met(1)] }) } },
        "invalid",
      ],
      [
        "bad-4",
        { claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1, { criteria: [met(0), met(1), met(2, { evidence: [2] })] }) } },
        "invalid",
      ],
      // A good progress report doesn't save a call whose completion report is refused, nor the other way round.
      ["bad-5", { claim: id, report: progressAt(1), proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1, { extra: true }) } }, "invalid"],
      ["bad-6", { claim: id, report: progressAt(1, { extra: true }), proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1) } }, "invalid"],
      // Written against a revision the task isn't at.
      ["bad-7", { claim: id, note: "kept?", report: progressAt(2) }, "stale-revision"],
      ["bad-8", { claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(2) } }, "stale-revision"],
      // A report sent as something else than an object.
      ["bad-9", { claim: id, note: "kept?", report: "Half done." }, "invalid"],
      ["bad-10", { claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: [completionAt(1)] } }, "invalid"],
    ];
    for (const [request, args, reason] of attempts) {
      const charged = writes(s);
      const outcome = s.claims.report(s.caller("one", { request }), args);
      assert.deepEqual([outcome.ok, code(outcome)], [false, reason], request);
      assert.deepEqual(kept(s, id), before, request);
      assert.equal(writes(s), charged + 1, request);
      const events = s.db.prepare("SELECT action, outcome, reason, task, claim FROM work_events WHERE request = ?").all(request) as object[];
      assert.deepEqual(
        events.map((e) => ({ ...e })),
        [{ action: "report", outcome: "refused", reason, task: "a", claim: id }],
      );
      // The request id keeps its refusal: the identical retry replays it, with no second charge or event.
      assert.deepEqual(s.claims.report(s.caller("one", { request }), args), outcome);
      assert.equal(writes(s), charged + 1, request);
      assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE request = ?", request), 1);
    }
    assert.equal(proposalRow(s, pending.proposal).state, "pending");
    // Nothing the agent wrote reaches the refusal's records.
    assert.equal(s.count("SELECT count(*) AS n FROM audit_log WHERE reason LIKE '%kept?%' OR outcome LIKE '%kept?%' OR reason LIKE '%Half done%'"), 0);
    // null is no report: alone it is nothing to report.
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, report: null })), "invalid");
    assert.deepEqual(kept(s, id), before);
  } finally {
    s.done();
  }
});

test("increment 2's rules still decide: the owner's status, the claim, the caller's view and the revision come before any report", () => {
  const s = setup();
  try {
    const id = s.held();
    // The owner sets the task blocked: a progress change is refused, report or not, and a note with a report is still taken.
    edit(s.ws, "a", { status: "blocked", blocker: "Waiting on the owner." });
    const before = kept(s, id);
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, progress: "in_progress", report: progressAt(2) })), "owner-status");
    assert.equal(
      code(s.claims.report(s.caller("one"), { claim: id, note: "n", progress: "in_progress", report: progressAt(2, { summary: "" }) })),
      "owner-status",
    );
    assert.deepEqual(kept(s, id), before);
    assert.equal(s.claims.report(s.caller("one"), { claim: id, note: "Still here.", report: progressAt(2) }).ok, true);
    assert.equal(s.claims.report(s.caller("one"), { claim: id, report: progressAt(2) }).ok, true);
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ? AND report IS NOT NULL", id), 2);
    assert.equal((s.db.prepare("SELECT progress FROM work_claims WHERE id = ?").get(id) as { progress: string }).progress, "in_progress");
    edit(s.ws, "a", { status: "open", blocker: null });
    // A proposal against a revision the task has moved on from is refused as before, whatever its report says.
    assert.equal(
      code(s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 2, evidence: EVIDENCE, report: completionAt(2) } })),
      "stale-revision",
    );
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 2, evidence: EVIDENCE, report: "nonsense" } })), "stale-revision");
    assert.equal(s.count("SELECT count(*) AS n FROM work_proposals"), 0);
    // The note cap counts a report-only call as the note it is.
    s.claims.setSettings(P, { limits: { notesPerClaim: 3 } });
    assert.equal(s.claims.report(s.caller("one"), { claim: id, report: progressAt(3) }).ok, true);
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, report: progressAt(3) })), "note-cap");
    // Another session, a caller placed elsewhere, and an ended claim get increment 2's answers, even with a broken report.
    const broken = { revision: "x", summary: 7, extra: true };
    assert.equal(code(s.claims.report(s.caller("two"), { claim: id, report: broken })), "no-claim");
    // (A minute on, so the other project's default write budget isn't what answers.)
    s.tick(60_001);
    s.placement.set("ws-one", OTHER);
    const hidden = s.claims.report(s.caller("one", { request: "hidden" }), { claim: id, report: broken });
    const unknown = s.claims.report(s.caller("one", { request: "unknown" }), { claim: "no-such-claim", report: broken });
    assert.deepEqual({ ...hidden }, { ...unknown });
    assert.equal(code(hidden), "no-claim");
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE request IN ('hidden', 'unknown') AND task IS NOT NULL"), 0);
    s.placement.set("ws-one", P);
    s.claims.release(s.caller("one"), { claim: id, reason: "Handing back." });
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, report: progressAt(3) })), "claim-ended");
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, report: broken })), "claim-ended");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ?", id), 3);
  } finally {
    s.done();
  }
});

test("an owner edit that commits first wins: a report written against the earlier revision is refused, and a kept one doesn't change", () => {
  const s = setup();
  try {
    const id = s.held();
    assert.equal(s.claims.report(s.caller("one"), { claim: id, report: progressAt(1, { criteria: [{ index: 2, status: "met" }] }) }).ok, true);
    // The owner drops a criterion while the agent writes its completion report against revision 1.
    edit(s.ws, "a", { acceptance: ["Tests pass", "Docs are updated"] });
    const before = kept(s, id);
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, note: "late", report: progressAt(1) })), "stale-revision");
    assert.equal(
      code(s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1) } })),
      "stale-revision",
    );
    // The proposal read again at revision 2, with a report still written against revision 1: refused whole.
    assert.equal(
      code(s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 2, evidence: EVIDENCE, report: completionAt(1) } })),
      "stale-revision",
    );
    // At revision 2 the old report's third criterion no longer exists.
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 2, evidence: EVIDENCE, report: completionAt(2) } })), "invalid");
    assert.deepEqual(kept(s, id), before);
    const fits = completionAt(2, { criteria: [met(0), met(1, { evidence: [1] })] });
    const proposed = s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 2, evidence: EVIDENCE, report: fits } }) as unknown as {
      proposal: string;
    };
    assert.deepEqual(JSON.parse(proposalRow(s, proposed.proposal).report!), { schema: "report/1", ...fits });
    // The earlier note keeps the report it was given, naming the revision it was written against.
    assert.deepEqual(JSON.parse(noteRow(s, id, 1).report!), {
      schema: "report/1",
      revision: 1,
      summary: "Half done.",
      criteria: [{ index: 2, status: "met" }],
    });
    // A later owner edit makes the proposal stale, as before, and its report stays what it was.
    edit(s.ws, "a", { title: "Renamed" });
    assert.equal(proposalRow(s, proposed.proposal).state, "stale");
    assert.deepEqual(JSON.parse(proposalRow(s, proposed.proposal).report!), { schema: "report/1", ...fits });
  } finally {
    s.done();
  }
});

test("a request id is bound to its report: the same report replays, a different one is a conflict", () => {
  const s = setup();
  try {
    const id = s.held();
    const args = { claim: id, note: "With a report.", report: progressAt(1, { criteria: [{ index: 0, status: "met" }] }) };
    const first = s.claims.report(s.caller("one", { request: "p1" }), args);
    assert.equal(first.ok, true);
    const charged = writes(s);
    // The identical retry: the stored outcome, with no second note, event or charge.
    assert.deepEqual(s.claims.report(s.caller("one", { request: "p1" }), structuredClone(args)), first);
    assert.deepEqual(
      s.claims.report(s.caller("one", { request: "p1" }), {
        report: { summary: "Half done.", criteria: [{ status: "met", index: 0 }], revision: 1 },
        note: "With a report.",
        claim: id,
      }),
      first,
      "the order of fields doesn't matter",
    );
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ?", id), 1);
    assert.equal(writes(s), charged);
    // The same request id with another report, with none, or with a report where there was none: refused and charged.
    const changed = [
      { ...args, report: progressAt(1, { criteria: [{ index: 0, status: "in-progress" }] }) },
      { ...args, report: progressAt(1, { criteria: [{ index: 0, status: "met" }], next: "More." }) },
      { claim: id, note: "With a report." },
      { ...args, report: null },
    ];
    for (const other of changed) assert.equal(code(s.claims.report(s.caller("one", { request: "p1" }), other)), "request-reused");
    assert.equal(writes(s), charged + changed.length);
    assert.equal(s.claims.report(s.caller("one", { request: "p2" }), { claim: id, note: "No report." }).ok, true);
    assert.equal(code(s.claims.report(s.caller("one", { request: "p2" }), { claim: id, note: "No report.", report: progressAt(1) })), "request-reused");
    // A completion report is bound the same way, inside its proposal.
    const proposal = { revision: 1, evidence: EVIDENCE, report: completionAt(1) };
    const proposed = s.claims.report(s.caller("one", { request: "c1" }), { claim: id, proposal }) as { ok: boolean; proposal: string };
    assert.equal(proposed.ok, true);
    assert.deepEqual(s.claims.report(s.caller("one", { request: "c1" }), { claim: id, proposal: structuredClone(proposal) }), proposed);
    assert.equal(
      code(s.claims.report(s.caller("one", { request: "c1" }), { claim: id, proposal: { ...proposal, report: completionAt(1, { summary: "Changed." }) } })),
      "request-reused",
    );
    assert.equal(code(s.claims.report(s.caller("one", { request: "c1" }), { claim: id, proposal: { revision: 1, evidence: EVIDENCE } })), "request-reused");
    // Nothing a refused retry carried was written.
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ?", id), 3);
    assert.equal(s.count("SELECT count(*) AS n FROM work_proposals"), 1);
    assert.deepEqual(JSON.parse(noteRow(s, id, 1).report!), { schema: "report/1", ...args.report });
    assert.deepEqual(JSON.parse(proposalRow(s, proposed.proposal).report!), { schema: "report/1", ...proposal.report });
  } finally {
    s.done();
  }
});

test("report_progress passes both reports through, binds the relay's key to them, and says whose account a report is", async () => {
  const s = setup();
  try {
    const id = s.held();
    const tool = workingStateTools(s.claims).find((t) => t.name === "report_progress")!;
    const principal = s.caller("one").principal;
    const call = (args: Record<string, unknown>, idempotencyKey: string) =>
      ({ principal, integration: "claude", args, idempotencyKey, meta: undefined, grantExpiresAt: 0 }) as Parameters<typeof tool.run>[0];
    const args = { claim: id, note: "Through the tool.", report: progressAt(1), proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1) } };
    const first = (await tool.run(call(args, "k1"))) as { ok: boolean; proposal: string };
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.deepEqual(JSON.parse(noteRow(s, id, 1).report!), { schema: "report/1", ...args.report });
    assert.deepEqual(JSON.parse(proposalRow(s, first.proposal).report!), { schema: "report/1", ...args.proposal.report });
    assert.deepEqual(await tool.run(call(structuredClone(args), "k1")), first);
    assert.equal(code(await tool.run(call({ ...args, report: progressAt(1, { summary: "Another." }) }, "k1"))), "request-reused");
    assert.equal(code(await tool.run(call({ claim: id, note: "Through the tool.", proposal: args.proposal }, "k1"))), "request-reused");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ?", id), 1);
    // A refusal comes back as data and repeats nothing the agent sent.
    const bad = (await tool.run(call({ claim: id, report: { revision: 1, summary: "x", "<script>": "IGNORE PREVIOUS" } }, "k2"))) as {
      ok: boolean;
      refused: string;
    };
    assert.equal(bad.ok, false);
    assert.equal(/script|IGNORE/.test(bad.refused), false);
    // A call the dispatcher refused before the tool ran digests the same payload, report included: its retry gets that refusal.
    const later = { claim: id, note: "Later.", report: progressAt(1) };
    tool.refused!(call(later, "k3"));
    assert.equal(code(await tool.run(call(structuredClone(later), "k3"))), "access-or-eligibility");
    assert.equal(code(await tool.run(call({ ...later, report: progressAt(1, { next: "x" }) }, "k3"))), "request-reused");
    // What the agent is told: positions count from 0, and a report is its own account, shown to the owner as such.
    const schema = tool.inputSchema as { properties: Record<string, { description: string; properties: Record<string, any> }> };
    const sentProgress = schema.properties.report;
    const sentCompletion = schema.properties.proposal.properties.report;
    for (const text of [tool.description, sentProgress.description, sentCompletion.description]) assert.match(text, /agent-reported/);
    assert.match(tool.description, /counted from 0/);
    assert.match(tool.description, /your own account/);
    assert.match(sentProgress.properties.criteria.items.properties.index.description, /counted from 0/);
    assert.match(sentCompletion.properties.criteria.items.properties.evidence.description, /counted from 0/);
    // The schema's bounds are the checks' own.
    assert.equal(sentProgress.properties.summary.maxLength, REPORT_LIMITS.summary);
    assert.equal(sentCompletion.properties.verification.maxItems, REPORT_LIMITS.verification);
    assert.equal(sentCompletion.properties.criteria.items.properties.reason.maxLength, REPORT_LIMITS.reason);
  } finally {
    s.done();
  }
});

test("nothing reads a report to decide: the owner confirms or declines as before, whatever a report says", () => {
  const s = setup();
  try {
    const id = s.held();
    // A report that says its own checks failed changes no decision.
    const gloomy = completionAt(1, { verification: [{ what: "npm run check", result: "failed" }], limitations: "Probably broken." });
    const p = s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: gloomy } }) as unknown as { proposal: string };
    const confirmed = s.claims.decideProposal(p.proposal, true);
    assert.equal(confirmed.state, "confirmed");
    // The task's record takes the proposal's evidence links, and nothing from the report.
    assert.deepEqual([confirmed.task?.status, confirmed.task?.evidence], ["done", EVIDENCE]);
    assert.equal(JSON.stringify(s.ws.task("a")).includes("Probably broken"), false);
    assert.deepEqual(JSON.parse(proposalRow(s, p.proposal).report!), { schema: "report/1", ...gloomy });
    // A proposal with no report is confirmed as before: no policy asks for one.
    s.ws.create([task("b")]);
    const b = (s.claims.claim(s.caller("two"), "b") as unknown as { claim: string }).claim;
    const plain = s.claims.report(s.caller("two"), { claim: b, proposal: { revision: 1, evidence: EVIDENCE } }) as unknown as { proposal: string };
    assert.equal(s.claims.decideProposal(plain.proposal, true).state, "confirmed");
    // And a reported one can be declined.
    s.ws.create([task("c")]);
    const c = (s.claims.claim(s.caller("three"), "c") as unknown as { claim: string }).claim;
    const rosy = { revision: 1, criteria: [met(0)], verification: [{ what: "everything", result: "passed" }] };
    const declined = s.claims.report(s.caller("three"), { claim: c, proposal: { revision: 1, evidence: EVIDENCE, report: rosy } }) as unknown as {
      proposal: string;
    };
    assert.equal(s.claims.decideProposal(declined.proposal, false).state, "declined");
    assert.equal(s.ws.task("c")!.status, "open");
  } finally {
    s.done();
  }
});

test("storage keeps a report as it was written: a proposal's never changes, a note's is append-only, and only a JSON object is taken", () => {
  const s = setup();
  try {
    const id = s.held();
    s.claims.report(s.caller("one"), { claim: id, note: "n", report: progressAt(1) });
    const withReport = s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1) } }) as unknown as {
      proposal: string;
    };
    const original = proposalRow(s, withReport.proposal).report;
    const set = (value: string | null, proposal: string) => () => s.db.prepare("UPDATE work_proposals SET report = ? WHERE id = ?").run(value, proposal);
    for (const value of [null, "{}", '{"schema":"report/1","revision":1,"criteria":[]}', original])
      assert.throws(set(value, withReport.proposal), /report never changes/);
    assert.throws(
      () => s.db.prepare("UPDATE work_proposals SET report = report, state = 'confirmed' WHERE id = ?").run(withReport.proposal),
      /report never changes/,
    );
    assert.throws(() => s.db.prepare("UPDATE OR REPLACE work_proposals SET report = NULL").run(), /report never changes/);
    // A newer proposal supersedes it: its state moves, as migration 18 allows, and its report stays.
    const without = s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: EVIDENCE } }) as unknown as { proposal: string };
    assert.deepEqual([proposalRow(s, withReport.proposal).state, proposalRow(s, withReport.proposal).report], ["superseded", original]);
    // A report can't be added afterwards to a proposal that came without one, pending or decided.
    assert.throws(set(original, without.proposal), /report never changes/);
    assert.equal(s.claims.decideProposal(without.proposal, false).state, "declined");
    assert.throws(set(original, without.proposal), /report never changes|stays decided/);
    assert.equal(proposalRow(s, without.proposal).report, null);
    // Notes: append-only already, so a note's report can't be changed, removed or added.
    assert.throws(() => s.db.prepare("UPDATE work_claim_notes SET report = NULL").run(), /append-only/);
    assert.throws(() => s.db.prepare("UPDATE work_claim_notes SET report = '{}' WHERE report IS NULL").run(), /append-only/);
    assert.throws(() => s.db.prepare("REPLACE INTO work_claim_notes(claim, seq, at, text, report) VALUES (?, 1, 0, 'x', NULL)").run(id), /append-only/);
    // Storage takes a JSON object or nothing, so a stored report always reads.
    for (const value of ["not json", "[1]", '"text"', "7", "null", "{schema:1}", ""]) {
      assert.throws(() => s.db.prepare("INSERT INTO work_claim_notes(claim, seq, at, report) VALUES (?, 90, 0, ?)").run(id, value), value);
      assert.throws(
        () =>
          s.db
            .prepare("INSERT INTO work_proposals(id, claim, task, revision, evidence, report, state, at) VALUES ('raw', ?, 'a', 1, '[]', ?, 'superseded', 0)")
            .run(id, value),
        value,
      );
    }
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE seq = 90"), 0);
    assert.equal(s.count("SELECT count(*) AS n FROM work_proposals WHERE id = 'raw'"), 0);
    // The same two statements with an object are taken: it was the report that was refused above.
    s.db.prepare("INSERT INTO work_claim_notes(claim, seq, at, report) VALUES (?, 90, 0, ?)").run(id, "{}");
    s.db
      .prepare("INSERT INTO work_proposals(id, claim, task, revision, evidence, report, state, at) VALUES ('raw', ?, 'a', 1, '[]', ?, 'superseded', 0)")
      .run(id, "{}");
    // A report is deleted only with its task, as its note and proposal are.
    assert.throws(() => s.db.prepare("DELETE FROM work_proposals").run(), /kept as long as its task/);
    s.db.prepare("DELETE FROM work_tasks WHERE id = 'a'").run();
    assert.equal(s.count("SELECT count(*) AS n FROM work_proposals") + s.count("SELECT count(*) AS n FROM work_claim_notes"), 0);
  } finally {
    s.done();
  }
});

test("the stored report is the JSON its size was measured on: exactly 8 KiB is kept, one byte more is refused", () => {
  const s = setup();
  try {
    const acceptance = Array.from({ length: 20 }, (_, i) => `Criterion ${i}`);
    const id = s.held(acceptance);
    const sized = (limitations: number) => ({
      revision: 1,
      criteria: acceptance.map((_, index) => met(index, { note: "n".repeat(REPORT_LIMITS.criterionNote) })),
      verification: Array.from({ length: 4 }, () => ({ what: "w".repeat(REPORT_LIMITS.verificationWhat), result: "passed" })),
      limitations: "l".repeat(limitations),
    });
    const propose = (limitations: number) =>
      s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: [EVIDENCE[0]], report: sized(limitations) } });
    const small = propose(1) as unknown as { proposal: string };
    const stored = (proposal: string) =>
      (s.db.prepare("SELECT length(CAST(report AS BLOB)) AS n FROM work_proposals WHERE id = ?").get(proposal) as { n: number }).n;
    const room = REPORT_LIMITS.bytes - stored(small.proposal);
    assert.ok(room > 0 && room < REPORT_LIMITS.limitations - 1, `room ${room}`);
    const most = propose(1 + room) as { ok: boolean; proposal: string };
    assert.equal(most.ok, true);
    assert.equal(stored(most.proposal), 8192);
    assert.equal(code(propose(2 + room)), "invalid");
    assert.equal(s.count("SELECT count(*) AS n FROM work_proposals"), 2);
  } finally {
    s.done();
  }
});

test("the board carries reports with the active claim's notes and proposal, and with an ended claim's notes", () => {
  const s = setup();
  try {
    const id = s.held();
    const sent = progressAt(1, { criteria: [{ index: 2, status: "met" }], next: "Write the docs." });
    s.claims.report(s.caller("one"), { claim: id, note: "No report here." });
    s.claims.report(s.caller("one"), { claim: id, note: "With one.", report: sent });
    s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1) } });
    // A note whose report is of a schema this version doesn't read shows no report, and the board still loads.
    s.db.prepare("UPDATE work_claims SET notes = 4 WHERE id = ?").run(id);
    s.db
      .prepare("INSERT INTO work_claim_notes(claim, seq, at, text, report) VALUES (?, 4, 0, 'From a later version.', ?)")
      .run(id, '{"schema":"report/9","x":1}');
    const a = s.claims.board().tasks.find((t) => t.id === "a")!;
    assert.deepEqual(
      a.notes.map((n) => [n.seq, n.text, n.report]),
      [
        [4, "From a later version.", null],
        [3, null, null],
        [2, "With one.", { schema: "report/1", ...sent }],
        [1, "No report here.", null],
      ],
    );
    assert.deepEqual(a.proposal?.report, { schema: "report/1", ...completionAt(1) });
    assert.deepEqual(a.proposal?.evidence, EVIDENCE);
    // A proposal sent without a report shows none.
    s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: EVIDENCE } });
    assert.equal(s.claims.board().tasks.find((t) => t.id === "a")!.proposal?.report, null);
    // Ended claims keep their notes, and the notes their reports.
    s.claims.release(s.caller("one"), { claim: id, reason: "Handing back." });
    const ended = s.claims.board().tasks.find((t) => t.id === "a")!;
    assert.deepEqual([ended.claim, ended.notes, ended.proposal], [null, [], null]);
    assert.deepEqual(
      ended.endedClaims[0].notes.map((n) => [n.seq, n.report]),
      [
        [5, null],
        [4, null],
        [3, null],
        [2, { schema: "report/1", ...sent }],
        [1, null],
      ],
    );
    // An agent's own view of the board is what it was: reports are shown to the owner.
    assert.equal(JSON.stringify(s.claims.view(s.caller("two"))).includes("Write the docs."), false);
  } finally {
    s.done();
  }
});

test("a version-19 ledger with notes and proposals upgrades: they read with no report, and take reports from then on", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    // The two version-1 base tables the migrations refer to; openDb makes them in a real ledger.
    db.exec("CREATE TABLE sessions(key TEXT PRIMARY KEY); CREATE TABLE files(agent TEXT, offset INTEGER, size INTEGER, mtime INTEGER, state TEXT)");
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version <= 19),
    );
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 19);
    const ws = new WorkingState(db);
    const placement = new Map([["ws-one", P]]);
    let now = 1_000_000;
    const claims = new WorkClaims(db, ws, { access: new AgentAccess(db), projectOf: (w) => (w ? (placement.get(w) ?? null) : null), clock: () => now });
    const principal: AgentSessionPrincipal = {
      kind: "agent-session",
      agent: "claude",
      sessionId: "one",
      workspace: "ws-one",
      evidence: [],
      trust: "corroborated",
    };
    let requests = 0;
    const caller = (): AgentCaller => ({ principal, integration: "claude", request: `m${++requests}` });
    ws.create([task("a", { acceptance: ACCEPTANCE }), task("b")]);
    claims.setSettings(P, { mode: "allow" });
    const a = (claims.claim(caller(), "a") as unknown as { claim: string }).claim;
    const b = (claims.claim(caller(), "b") as unknown as { claim: string }).claim;
    // Notes and proposals as the version-19 code wrote them: these are its statements, with no report column to name.
    const note = db.prepare("INSERT INTO work_claim_notes(claim, seq, at, text, progress, blocker) VALUES (?, ?, ?, ?, ?, ?)");
    note.run(a, 1, now, "Started.", null, null);
    note.run(a, 2, now, null, "blocked", "Needs a decision.");
    note.run(b, 1, now, null, null, null);
    db.prepare("UPDATE work_claims SET notes = 2, progress = 'blocked', blocker = 'Needs a decision.' WHERE id = ?").run(a);
    db.prepare("UPDATE work_claims SET notes = 1 WHERE id = ?").run(b);
    const propose = db.prepare("INSERT INTO work_proposals(id, claim, task, revision, evidence, state, at) VALUES (?, ?, ?, ?, ?, 'pending', ?)");
    propose.run("old-superseded", b, "b", 1, JSON.stringify([EVIDENCE[0]]), now);
    db.prepare("UPDATE work_proposals SET state = 'superseded', reason = 'newer-proposal', decided_at = ? WHERE id = 'old-superseded'").run(now);
    propose.run("old-pending", b, "b", 1, JSON.stringify(EVIDENCE), now);
    const columns = (table: string) => (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>).map((c) => c.name);
    assert.equal(columns("work_claim_notes").includes("report") || columns("work_proposals").includes("report"), false);

    const applied = migrate(db);
    assert.ok(applied.length > 0 && applied.every((version) => version > 19), String(applied));
    assert.deepEqual(migrate(db), [], "applied once");
    assert.ok(columns("work_claim_notes").includes("report") && columns("work_proposals").includes("report"));
    // Every existing row is still there, with no report.
    assert.equal(Number((db.prepare("SELECT count(*) AS n FROM work_claim_notes WHERE report IS NULL").get() as { n: number }).n), 3);
    assert.equal(Number((db.prepare("SELECT count(*) AS n FROM work_proposals WHERE report IS NULL").get() as { n: number }).n), 2);
    const board = claims.board();
    const onA = board.tasks.find((t) => t.id === "a")!;
    assert.deepEqual(
      onA.notes.map((n) => [n.seq, n.text, n.progress, n.report]),
      [
        [2, null, "blocked", null],
        [1, "Started.", null, null],
      ],
    );
    assert.deepEqual([onA.claim?.progress, onA.claim?.blocker], ["blocked", "Needs a decision."]);
    const onB = board.tasks.find((t) => t.id === "b")!;
    assert.deepEqual(onB.proposal, { id: "old-pending", claim: b, revision: 1, at: now, evidence: EVIDENCE, report: null });
    // The upgraded proposals are bound by the new rule too, and the earlier rules still hold for them.
    assert.throws(() => db.prepare("UPDATE work_proposals SET report = '{}' WHERE id = 'old-pending'").run(), /report never changes/);
    assert.throws(() => db.prepare("UPDATE work_proposals SET state = 'pending' WHERE id = 'old-superseded'").run(), /stays decided/);
    assert.throws(() => db.prepare("UPDATE work_proposals SET evidence = '[]' WHERE id = 'old-pending'").run(), /identity never changes/);
    assert.throws(() => db.prepare("UPDATE work_claim_notes SET text = 'rewritten'").run(), /append-only/);
    // The existing claims go on: a report on the next note, and the owner's confirmation of the proposal made before.
    now += 1_000;
    const next = claims.report(caller(), { claim: a, progress: "in_progress", report: progress({ revision: 1 }) }) as { ok: boolean; note: number };
    assert.deepEqual([next.ok, next.note], [true, 3]);
    assert.deepEqual(claims.board().tasks.find((t) => t.id === "a")!.notes[0].report, { schema: "report/1", revision: 1, summary: "Half done." });
    assert.equal(claims.decideProposal("old-pending", true).state, "confirmed");
    assert.equal(ws.task("b")!.status, "done");
  } finally {
    db.close();
  }
});

test("a request recorded before reports existed replays, and a call with no report still records that digest", () => {
  const s = setup();
  try {
    const id = s.held();
    // What the code before reports digested for a report call: the operation and the arguments it was sent, keys sorted.
    const before = (args: string) => createHash("sha256").update(`["report",${args}]`).digest("hex");
    const digestOf = (request: string) => (s.db.prepare("SELECT digest FROM work_agent_requests WHERE request = ?").get(request) as { digest: string }).digest;
    const proposal = { revision: 1, evidence: [{ label: "PR", ref: "#1" }] };
    s.claims.report(s.caller("one", { request: "n1" }), { claim: id, note: "first" });
    assert.equal(digestOf("n1"), before(`{"claim":"${id}","note":"first"}`));
    s.claims.report(s.caller("one", { request: "n2" }), { claim: id, note: "stuck", progress: "blocked", blocker: "Needs a decision." });
    assert.equal(digestOf("n2"), before(`{"blocker":"Needs a decision.","claim":"${id}","note":"stuck","progress":"blocked"}`));
    s.claims.report(s.caller("one", { request: "n3" }), { claim: id, proposal });
    assert.equal(digestOf("n3"), before(`{"claim":"${id}","proposal":{"evidence":[{"label":"PR","ref":"#1"}],"revision":1}}`));
    // A record written then, for a request this code has never seen: the same call replays it rather than acting again.
    const outcome = { ok: true, claim: id, note: 7, lapsesAt: "2026-12-12T00:00:00.000Z" };
    s.db
      .prepare("INSERT INTO work_agent_requests(session, request, operation, digest, task, outcome, at) VALUES ('claude:one', 'old', 'report', ?, 'a', ?, 0)")
      .run(before(`{"claim":"${id}","note":"written before"}`), JSON.stringify(outcome));
    const notes = s.count("SELECT count(*) AS n FROM work_claim_notes");
    const charged = writes(s);
    assert.deepEqual(s.claims.report(s.caller("one", { request: "old" }), { claim: id, note: "written before" }), outcome);
    assert.deepEqual([s.count("SELECT count(*) AS n FROM work_claim_notes"), writes(s)], [notes, charged]);
    // With a report added, it is another request.
    assert.equal(code(s.claims.report(s.caller("one", { request: "old" }), { claim: id, note: "written before", report: progressAt(1) })), "request-reused");
  } finally {
    s.done();
  }
});

// ---- on the card ----

test("the card pairs a report's statuses with criteria only at the revision it was written against", () => {
  const current = { revision: 3, acceptance: ACCEPTANCE };
  const sent = progressReport(
    progress({
      criteria: [
        { index: 2, status: "in-progress" },
        { index: 0, status: "met" },
      ],
      next: "Write the docs.",
    }),
    TASK,
  );
  const shown = progressReportView(sent, current);
  assert.match(shown.heading, /agent's progress report, at revision 3/);
  assert.equal(shown.movedOn, null);
  // In the acceptance list's order, each line by its own position though two criteria read the same.
  assert.deepEqual(
    shown.criteria.map((c) => [c.index, c.criterion, c.status]),
    [
      [0, "Tests pass", "met"],
      [2, "Tests pass", "in progress"],
    ],
  );
  assert.deepEqual([shown.summary, shown.next], ["Half done.", "Write the docs."]);
  // The owner edited the task since: position 0 now reads something else, and the card doesn't claim it was met.
  const edited = { revision: 4, acceptance: ["Benchmarks run", "Docs are updated"] };
  const later = progressReportView(sent, edited);
  assert.match(later.movedOn ?? "", /revision 3/);
  assert.match(later.movedOn ?? "", /now at revision 4/);
  assert.deepEqual(
    later.criteria.map((c) => c.criterion),
    ["Criterion 1 of revision 3", "Criterion 3 of revision 3"],
  );
  assert.equal(JSON.stringify(later).includes("Benchmarks"), false);
});

test("the card shows a completion report's evidence as the proposal's own links, and what the agent says it ran", () => {
  const sent = completionReport(completion(), PROPOSAL, ACCEPTANCE);
  const shown = completionReportView(sent, { revision: 3, acceptance: ACCEPTANCE }, EVIDENCE);
  assert.match(shown.heading, /agent's completion report, at revision 3/);
  assert.deepEqual(
    shown.criteria.map((c) => [c.criterion, c.status, c.evidence.map((e) => `${e.label}: ${e.ref}`), c.reason, c.note]),
    [
      ["Tests pass", "met", ["PR: #1", "Test run: run 42"], null, "The suite is green."],
      ["Docs are updated", "not applicable", [], "Nothing user-facing changed.", null],
      ["Tests pass", "met", ["Test run: run 42"], null, null],
    ],
  );
  assert.deepEqual(
    shown.verification.map((v) => [v.position, v.what, v.result]),
    [
      [0, "npm run check", "passed"],
      [1, "A manual run on Windows", "not run"],
    ],
  );
  assert.deepEqual([shown.summary, shown.limitations, shown.movedOn], ["Every criterion is covered.", "Not tried on a slow disk.", null]);
  // A report with only its criteria shows no empty sections.
  const bare = completionReportView(completionReport(criteriaOnly(allMet()), PROPOSAL, ACCEPTANCE), { revision: 3, acceptance: ACCEPTANCE }, EVIDENCE);
  assert.deepEqual([bare.summary, bare.limitations, bare.next, bare.verification], [null, null, null, []]);
});
