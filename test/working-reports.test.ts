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
import type { CompletionReport, NoteView, ProgressReport, ProposalView } from "../src/api-types.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { type AgentCaller, WorkClaims } from "../src/working-claims.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import {
  agentText,
  completionReport,
  isCompletionReport,
  isProgressReport,
  progressReport,
  REPORT_LIMITS,
  REPORT_SCHEMA,
  ReportError,
  storedCompletionReport,
  storedProgressReport,
} from "../src/working-reports.ts";
import { WorkingState, type TaskInput } from "../src/working-state.ts";
import { completionReportView, progressReportView } from "../web/src/report-view.ts";
import { freshLedger } from "./ledger.ts";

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

test("verification may identify a criterion or be exploratory, never both", () => {
  const verify = (extra: Record<string, unknown>) => () =>
    completionReport(completion({ verification: [{ what: "check", result: "failed", ...extra }] }), PROPOSAL, ACCEPTANCE);
  for (const invalid of [
    { criterion: 0, exploratory: true },
    { criterion: -1 },
    { criterion: ACCEPTANCE.length },
    { criterion: "0" },
    { exploratory: "true" },
    { exploratory: false },
    { exploratory: null },
  ])
    refused(verify(invalid));
  for (const fields of [{ criterion: 0 }, { exploratory: true }]) {
    const report = verify(fields)();
    assert.deepEqual(report.verification, [{ what: "check", result: "failed", ...fields }]);
    assert.deepEqual(storedCompletionReport(JSON.stringify(report)), report);
  }
  assert.equal(
    storedCompletionReport(JSON.stringify({ ...verify({})(), verification: [{ what: "check", result: "failed", criterion: 0, exploratory: true }] })),
    null,
  );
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
  assert.equal(storedProgressReport(null), null);
  assert.equal(storedCompletionReport(null), null);
  assert.equal(storedProgressReport('{"schema":"report/2","revision":1,"summary":"x"}'), null);
  assert.deepEqual(storedProgressReport('{"schema":"report/1","revision":1,"summary":"x"}'), { schema: "report/1", revision: 1, summary: "x" });
});

// ---- inside a write ----

const P = "C:\\work\\project";
const OTHER = "C:\\work\\other";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ac-reports-"));
  const db = freshLedger(join(dir, "ledger.db"));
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
    assert.deepEqual(s.claims.board(true).tasks.find((t) => t.id === "a")?.context?.criteriaByRevision, { 1: ACCEPTANCE });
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
    // What a schema can state plainly, it states: a met criterion's evidence is one or more positions, each once.
    const sentCriterion = sentCompletion.properties.criteria.items.properties;
    assert.deepEqual([sentCriterion.evidence.minItems, sentCriterion.evidence.uniqueItems], [1, true]);
    // What it can't, the descriptions say: which status needs which field, and the bound on a whole report.
    assert.match(sentCompletion.properties.criteria.description, /A met criterion needs evidence; a not-applicable one needs a reason/);
    assert.match(sentCriterion.evidence.description, /A met criterion needs this, and only a met one has it/);
    assert.match(sentCriterion.reason.description, /A not-applicable criterion needs this, and only a not-applicable one has it/);
    for (const text of [sentProgress.description, sentCompletion.description]) assert.match(text, /A whole report is at most 8 KiB/);
    // No keyword some clients refuse.
    assert.equal(/"(oneOf|anyOf|allOf|if|then|else|not)":/.test(JSON.stringify(tool.inputSchema)), false);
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
    const original = s.claims.board(true).tasks.find((t) => t.id === "a")?.context?.confirmed;
    assert.equal(original?.id, p.proposal);
    assert.deepEqual(original?.snapshot, ACCEPTANCE);
    assert.deepEqual(original?.evidence, EVIDENCE);
    assert.equal(original?.acceptedRevision, confirmed.task?.revision);
    assert.equal(original?.report?.limitations, "Probably broken.");
    assert.equal(s.claims.board().tasks[0].context, undefined);
    assert.equal(JSON.stringify(s.claims.view(s.caller("one"))).includes("Probably broken"), false);
    edit(s.ws, "a", { title: "Renamed", acceptance: ["Edited since completion"] });
    const renamed = s.claims.board(true).tasks.find((t) => t.id === "a")!;
    assert.deepEqual(renamed.context?.confirmed, original);
    s.db.prepare("UPDATE work_task_history SET schema='unknown' WHERE task='a' AND revision=1").run();
    const unavailable = s.claims.board(true).tasks.find((t) => t.id === "a")!.context!.confirmed!;
    assert.equal(unavailable.snapshot, null);
    assert.deepEqual(unavailable.report, original?.report);
    assert.deepEqual(unavailable.evidence, original?.evidence);
    s.db.prepare("UPDATE work_task_history SET schema=? WHERE task='a' AND revision=1").run(renamed.schema);
    assert.equal(renamed.reportedEvidence[0].proposal, p.proposal);
    edit(s.ws, "a", { title: "Changed again" });
    assert.deepEqual(s.claims.board(true).tasks[0].context?.confirmed, original);
    s.db.prepare("UPDATE work_task_history SET schema='unknown' WHERE task='a' AND revision=3").run();
    assert.equal(s.claims.board(true).tasks[0].context?.confirmed, null);
    s.db.prepare("UPDATE work_task_history SET schema=? WHERE task='a' AND revision=3").run(renamed.schema);
    edit(s.ws, "a", { status: "open", acceptance: ["Changed after confirmation"] });
    assert.equal(s.claims.board(true).tasks.find((t) => t.id === "a")?.context?.confirmed, null);
    edit(s.ws, "a", { status: "done" });
    assert.equal(s.claims.board(true).tasks.find((t) => t.id === "a")?.context?.confirmed, null);
    edit(s.ws, "a", { status: "open", acceptance: ACCEPTANCE });
    const next = s.claims.claim(s.caller("replacement"), "a") as unknown as { claim: string };
    const rev = s.ws.task("a")!.revision;
    const second = s.claims.report(s.caller("replacement"), {
      claim: next.claim,
      proposal: { revision: rev, evidence: EVIDENCE, report: completionAt(rev) },
    }) as unknown as { proposal: string };
    assert.equal(s.claims.decideProposal(second.proposal, true).state, "confirmed");
    const after = s.claims.board(true).tasks[0].context?.confirmed;
    assert.equal(after?.id, second.proposal);
    assert.equal(after?.reportedBy, "claude:replacement");
    assert.equal(after?.revision, rev);
    assert.equal(after?.acceptedRevision, rev + 1);
    // A proposal with no report is confirmed as before: no policy asks for one.
    s.ws.create([task("b")]);
    const b = (s.claims.claim(s.caller("two"), "b") as unknown as { claim: string }).claim;
    const plain = s.claims.report(s.caller("two"), { claim: b, proposal: { revision: 1, evidence: EVIDENCE } }) as unknown as { proposal: string };
    assert.equal(s.claims.decideProposal(plain.proposal, true).state, "confirmed");
    assert.equal(s.claims.board(true).tasks.find((t) => t.id === "b")?.context?.confirmed?.report, null);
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

test("a ledger from before reports, with notes and proposals, upgrades: they read with no report, and take reports from then on", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    // The two version-1 base tables the migrations refer to; openDb makes them in a real ledger.
    db.exec("CREATE TABLE sessions(key TEXT PRIMARY KEY); CREATE TABLE files(agent TEXT, offset INTEGER, size INTEGER, mtime INTEGER, state TEXT)");
    // Every migration before the one that adds reports, found by what it says it adds, whatever its number.
    const reports = MIGRATIONS.find((m) => m.description.includes("report/1"));
    assert.ok(reports);
    const before = MIGRATIONS.filter((m) => m.version < reports.version);
    migrate(db, before);
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, Math.max(...before.map((m) => m.version)));
    const ws = new WorkingState(db);
    const placement = new Map([["ws-one", P]]);
    let now = 1_000_000;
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
    // The project's setting and two claims, then notes and proposals, as the code before reports wrote them: these
    // are its statements, with no report column to name. Today's engine reads tables a ledger that old doesn't have
    // yet, so it starts only once the ledger is upgraded, as it does on a real one.
    db.prepare("INSERT INTO work_project_settings(project, mode, acceptance, limits, updated_at) VALUES (?, 'allow', 'owner', '{}', ?)").run(P, now);
    const claim = db.prepare(
      `INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, card, state, progress, acquired_at, renewed_at)
       VALUES (?, ?, ?, 'claude:one', 'claude', ?, 'corroborated', 'allow-corroborated', NULL, 'active', 'in_progress', ?, ?)`,
    );
    const [a, b] = ["old-claim-a", "old-claim-b"];
    claim.run(a, "a", P, JSON.stringify(principal), now, now);
    claim.run(b, "b", P, JSON.stringify(principal), now, now);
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
    assert.ok(applied.length > 0 && applied.includes(reports.version) && applied.every((version) => version >= reports.version), String(applied));
    assert.deepEqual(migrate(db), [], "applied once");
    assert.ok(columns("work_claim_notes").includes("report") && columns("work_proposals").includes("report"));
    // Every existing row is still there, with no report.
    assert.equal(Number((db.prepare("SELECT count(*) AS n FROM work_claim_notes WHERE report IS NULL").get() as { n: number }).n), 3);
    assert.equal(Number((db.prepare("SELECT count(*) AS n FROM work_proposals WHERE report IS NULL").get() as { n: number }).n), 2);
    const claims = new WorkClaims(db, ws, { access: new AgentAccess(db), projectOf: (w) => (w ? (placement.get(w) ?? null) : null), clock: () => now });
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
    assert.deepEqual(onB.proposal, {
      id: "old-pending",
      claim: b,
      revision: 1,
      at: now,
      evidence: EVIDENCE,
      report: null,
      reviews: [],
      confirmationNeeds: null,
    });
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
  const shown = progressReportView(sent, current)!;
  assert.match(shown.heading, /agent's progress report, at revision 3/);
  assert.equal(shown.movedOn, null);
  // In the acceptance list's order. Two criteria read the same, so each of them is shown with its position.
  assert.deepEqual(
    shown.criteria.map((c) => [c.index, c.criterion, c.status]),
    [
      [0, "Tests pass (criterion 1 of 3)", "met"],
      [2, "Tests pass (criterion 3 of 3)", "in progress"],
    ],
  );
  // A criterion no other reads like is shown by its text alone.
  const alone = progressReportView(progressReport(progress({ criteria: [{ index: 1, status: "met" }] }), TASK), current)!;
  assert.deepEqual(
    alone.criteria.map((c) => c.criterion),
    ["Docs are updated"],
  );
  assert.deepEqual([shown.summary, shown.next], ["Half done.", "Write the docs."]);
  // The owner edited the task since: position 0 now reads something else, and the card doesn't claim it was met.
  const edited = { revision: 4, acceptance: ["Benchmarks run", "Docs are updated"] };
  const later = progressReportView(sent, edited)!;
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
  const shown = completionReportView(sent, { revision: 3, acceptance: ACCEPTANCE }, EVIDENCE)!;
  assert.match(shown.heading, /agent's completion report, at revision 3/);
  assert.deepEqual(
    shown.criteria.map((c) => [c.criterion, c.status, c.evidence.map((e) => `${e.label}: ${e.ref}`), c.reason, c.note]),
    [
      ["Tests pass (criterion 1 of 3)", "met", ["PR: #1", "Test run: run 42"], null, "The suite is green."],
      ["Docs are updated", "not applicable", [], "Nothing user-facing changed.", null],
      ["Tests pass (criterion 3 of 3)", "met", ["Test run: run 42"], null, null],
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
  const bare = completionReportView(completionReport(criteriaOnly(allMet()), PROPOSAL, ACCEPTANCE), { revision: 3, acceptance: ACCEPTANCE }, EVIDENCE)!;
  assert.deepEqual([bare.summary, bare.limitations, bare.next, bare.verification], [null, null, null, []]);
});

// ---- findings of the independent review of 03bb961 ----

// -- a report's texts are counted in characters; a note and an evidence link keep increment 2's measure --

const EMOJI = "😀";

test("a report's texts are bounded in characters, one per code point, as the tool's maxLength counts them", () => {
  assert.equal(EMOJI.length, 2);
  // 500 emoji are a 500-character summary, though 1000 UTF-16 units. One more is refused.
  const sent = progressReport(progress({ summary: EMOJI.repeat(500), next: EMOJI.repeat(500) }), TASK);
  assert.deepEqual([sent.summary.length, sent.next?.length], [1000, 1000]);
  refused(() => progressReport(progress({ summary: EMOJI.repeat(501) }), TASK));
  refused(() => progressReport(progress({ next: EMOJI.repeat(501) }), TASK));
  // The bound is on the count, wherever the pairs fall.
  assert.equal(progressReport(progress({ summary: `${"s".repeat(499)}${EMOJI}` }), TASK).summary.length, 501);
  assert.equal(progressReport(progress({ summary: `${EMOJI}${"s".repeat(499)}` }), TASK).summary.length, 501);
  refused(() => progressReport(progress({ summary: `${"s".repeat(500)}${EMOJI}` }), TASK));
  refused(() => progressReport(progress({ summary: `${EMOJI}${"s".repeat(500)}` }), TASK));
  // Measured as sent, like any agent text: space around it counts, though it isn't kept.
  refused(() => progressReport(progress({ summary: `${EMOJI.repeat(500)} ` }), TASK));
  assert.equal(progressReport(progress({ summary: ` ${EMOJI.repeat(499)}` }), TASK).summary, EMOJI.repeat(499));
  // Half a pair is one character too.
  assert.equal(progressReport(progress({ summary: "\ud83d".repeat(500) }), TASK).summary.length, 500);
  refused(() => progressReport(progress({ summary: "\ud83d".repeat(501) }), TASK));
  // Every text of a completion report is counted the same way.
  const withFirst = (first: Record<string, unknown>) => () => completionReport(criteriaOnly([first, met(1), met(2)]), PROPOSAL, ACCEPTANCE).criteria[0];
  const na = (reason: string) => ({ index: 0, status: "not-applicable", reason });
  assert.deepEqual(withFirst(na(EMOJI.repeat(REPORT_LIMITS.reason)))(), na(EMOJI.repeat(300)));
  refused(withFirst(na(EMOJI.repeat(301))));
  refused(withFirst(na(`${EMOJI.repeat(150)}\n${EMOJI.repeat(149)}`)));
  assert.equal(withFirst(met(0, { note: EMOJI.repeat(REPORT_LIMITS.criterionNote) }))().note, EMOJI.repeat(300));
  refused(withFirst(met(0, { note: EMOJI.repeat(301) })));
  const withChange = (change: Record<string, unknown>) => () => completionReport(completion(change), PROPOSAL, ACCEPTANCE);
  assert.equal(withChange({ verification: [{ what: EMOJI.repeat(REPORT_LIMITS.verificationWhat), result: "passed" }] })().verification?.[0].what.length, 400);
  refused(withChange({ verification: [{ what: EMOJI.repeat(201), result: "passed" }] }));
  for (const field of ["limitations", "summary"] as const) {
    assert.equal(withChange({ [field]: EMOJI.repeat(500) })()[field], EMOJI.repeat(500));
    refused(withChange({ [field]: EMOJI.repeat(501) }));
  }
  // The whole report is still bounded in bytes: every text within its own bound, and together too much.
  const heavy = {
    summary: EMOJI.repeat(500),
    limitations: EMOJI.repeat(500),
    criteria: allMet(() => ({ note: EMOJI.repeat(300) })),
    verification: Array.from({ length: 10 }, () => ({ what: EMOJI.repeat(200), result: "passed" })),
  };
  assert.match(refusal(withChange(heavy)).message, /8 KiB/);
  // A note and an evidence link are measured as before, in UTF-16 units: the shared rule didn't change.
  assert.equal(agentText(EMOJI.repeat(5), 10, false), EMOJI.repeat(5));
  assert.equal(agentText(EMOJI.repeat(5), 9, false), null);
});

test("a note and an evidence link keep increment 2's measure beside a report counted in characters", () => {
  const s = setup();
  try {
    const id = s.held();
    s.claims.setSettings(P, { limits: { noteChars: 100 } });
    const summary = EMOJI.repeat(500);
    // 51 emoji are 102 units: too long for a note of at most 100, as before, whatever the report beside it.
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, note: EMOJI.repeat(51), report: progressAt(1, { summary }) })), "invalid");
    assert.equal(s.claims.report(s.caller("one"), { claim: id, note: EMOJI.repeat(50), report: progressAt(1, { summary }) }).ok, true);
    assert.equal(JSON.parse(noteRow(s, id, 1).report!).summary, summary);
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ? AND length(report ->> '$.summary') = 500", id), 1);
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, report: progressAt(1, { summary: EMOJI.repeat(501) }) })), "invalid");
    // An evidence label is at most 120 units: 60 emoji, not 61.
    const proposal = (label: string) => ({ revision: 1, evidence: [{ label, ref: "#1" }], report: completionAt(1, { criteria: allMet(), summary }) });
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, proposal: proposal(EMOJI.repeat(61)) })), "invalid");
    assert.equal(s.claims.report(s.caller("one"), { claim: id, proposal: proposal(EMOJI.repeat(60)) }).ok, true);
    assert.equal(s.claims.board().tasks.find((t) => t.id === "a")!.proposal?.report?.summary, summary);
  } finally {
    s.done();
  }
});

// -- the report checks refuse a list longer than it can be without reading its entries --
//
// This is about the checks in src/working-reports.ts. Inside a write the request digest has walked the whole of the
// arguments before any check runs; what bounds that walk is the size of a request's body.

/** A list of `length` entries, none of which can be read: reading one throws something no check throws. */
function unreadable(length: number): unknown[] {
  const list: unknown[] = [];
  for (let i = 0; i < length; i++)
    Object.defineProperty(list, i, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error("An entry of an over-long list was read.");
      },
    });
  return list;
}

test("the report checks refuse an over-long list without reading its entries: criteria, evidence positions and verification", () => {
  // The control: a list of a length that may be valid is read, and here reading it throws.
  assert.throws(() => progressReport(progress({ criteria: unreadable(3) }), TASK), /was read/);
  assert.throws(() => completionReport(criteriaOnly(unreadable(3)), PROPOSAL, ACCEPTANCE), /was read/);
  // One entry more than the task has criteria: the check refuses it as invalid, and reads no entry to do so.
  assert.match(refusal(() => progressReport(progress({ criteria: unreadable(4) }), TASK)).message, /at most as many as the task has: here 3/);
  assert.match(refusal(() => completionReport(criteriaOnly(unreadable(4)), PROPOSAL, ACCEPTANCE)).message, /more criteria than the task has/);
  // One position more than the proposal has links, and one verification entry more than ten.
  assert.throws(() => completionReport(criteriaOnly([met(0, { evidence: unreadable(2) }), met(1), met(2)]), PROPOSAL, ACCEPTANCE), /was read/);
  refused(() => completionReport(criteriaOnly([met(0, { evidence: unreadable(3) }), met(1), met(2)]), PROPOSAL, ACCEPTANCE));
  assert.throws(() => completionReport(completion({ verification: unreadable(10) }), PROPOSAL, ACCEPTANCE), /was read/);
  refused(() => completionReport(completion({ verification: unreadable(11) }), PROPOSAL, ACCEPTANCE));
  // Entries that are valid one by one don't save a list that is too long.
  const valid = [0, 1, 2, 0].map((index) => ({ index, status: "met" }));
  refused(() => progressReport(progress({ criteria: valid }), TASK));
  refused(() => completionReport(criteriaOnly([...allMet(), met(0)]), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(criteriaOnly([met(0, { evidence: [0, 1, 0] }), met(1), met(2)]), PROPOSAL, ACCEPTANCE));
  // Very long lists are refused the same way.
  const long = Array.from({ length: 200_000 }, (_, index) => ({ index, status: "met" }));
  refused(() => progressReport(progress({ criteria: long }), TASK));
  refused(() => completionReport(criteriaOnly(long), PROPOSAL, ACCEPTANCE));
  const positions = Array.from({ length: 200_000 }, (_, i) => i);
  refused(() => completionReport(criteriaOnly([met(0, { evidence: positions }), met(1), met(2)]), PROPOSAL, ACCEPTANCE));
  const runs = Array.from({ length: 200_000 }, () => ({ what: "x", result: "passed" }));
  refused(() => completionReport(completion({ verification: runs }), PROPOSAL, ACCEPTANCE));
  // A task with no criteria takes a progress report that names none.
  assert.deepEqual(progressReport(progress({ criteria: [] }), { revision: 3, acceptance: [] }).criteria, []);
  refused(() => progressReport(progress({ criteria: [{ index: 0, status: "met" }] }), { revision: 3, acceptance: [] }));
});

test("__proto__ and constructor are fields like any other: refused as unknown, in a report and in a criterion, and nothing is polluted", () => {
  // JSON.parse gives the object a field of its own named __proto__, as a call's arguments arrive.
  const parsed = (json: string) => JSON.parse(json) as Record<string, unknown>;
  const inherited = () => Object.getOwnPropertyNames(Object.prototype).sort().join();
  const before = inherited();
  const unknownFields = [
    () => progressReport(parsed('{"revision":3,"summary":"Half done.","__proto__":{"polluted":true}}'), TASK),
    () => progressReport(parsed('{"revision":3,"summary":"Half done.","constructor":{"prototype":{"polluted":true}}}'), TASK),
    () => progressReport(parsed('{"revision":3,"summary":"Half done.","criteria":[{"index":0,"status":"met","__proto__":{"polluted":true}}]}'), TASK),
    () => progressReport(parsed('{"revision":3,"summary":"Half done.","criteria":[{"index":0,"status":"met","constructor":"x"}]}'), TASK),
    // A report's own fields can't be supplied through __proto__ either: the field is refused, not read through.
    () => progressReport(parsed('{"__proto__":{"revision":3,"summary":"Half done."}}'), TASK),
    () => completionReport({ ...completion(), ...parsed('{"__proto__":{"polluted":true}}') }, PROPOSAL, ACCEPTANCE),
    () => completionReport({ ...completion(), constructor: { prototype: { polluted: true } } }, PROPOSAL, ACCEPTANCE),
    () =>
      completionReport(criteriaOnly([parsed('{"index":0,"status":"met","evidence":[0],"__proto__":{"polluted":true}}'), met(1), met(2)]), PROPOSAL, ACCEPTANCE),
    () => completionReport(criteriaOnly([met(0, { constructor: { prototype: { polluted: true } } }), met(1), met(2)]), PROPOSAL, ACCEPTANCE),
    () => completionReport(completion({ verification: [parsed('{"what":"npm test","result":"passed","__proto__":{"polluted":true}}')] }), PROPOSAL, ACCEPTANCE),
    () => completionReport(completion({ verification: [{ what: "npm test", result: "passed", constructor: "x" }] }), PROPOSAL, ACCEPTANCE),
  ];
  for (const [at, check] of unknownFields.entries()) {
    const e = refusal(check);
    assert.equal(e.code, "invalid", String(at));
    assert.match(e.message, /no other field/, String(at));
    assert.equal(/__proto__|constructor|polluted/.test(e.message), false, String(at));
  }
  // The controls: the field is the object's own, and a spread carries it over as one.
  assert.equal(Object.keys(parsed('{"__proto__":{"polluted":true}}')).join(), "__proto__");
  assert.equal(Object.keys({ ...completion(), ...parsed('{"__proto__":{"polluted":true}}') }).includes("__proto__"), true);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.equal(([] as { polluted?: boolean }).polluted, undefined);
  assert.equal(inherited(), before);
  // Inside a write: refused, recorded like any refusal, and nothing written. The digest takes such a field as data too.
  const s = setup();
  try {
    const id = s.held();
    const kind = kept(s, id);
    const calls = [
      { claim: id, note: "kept?", report: parsed('{"revision":1,"summary":"Half done.","__proto__":{"polluted":true}}') },
      { claim: id, note: "kept?", report: parsed('{"revision":1,"summary":"Half done.","criteria":[{"index":0,"status":"met","constructor":{"x":1}}]}') },
      { claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: { ...completionAt(1), ...parsed('{"__proto__":{"polluted":true}}') } } },
      {
        claim: id,
        proposal: {
          revision: 1,
          evidence: EVIDENCE,
          report: { revision: 1, criteria: [met(0), met(1), parsed('{"index":2,"status":"met","evidence":[0],"__proto__":[]}')] },
        },
      },
      { claim: id, proposal: { revision: 1, evidence: EVIDENCE, ...parsed('{"__proto__":{"report":1}}') } },
    ];
    for (const [at, args] of calls.entries()) {
      const request = `proto-${at}`;
      const outcome = s.claims.report(s.caller("one", { request }), args);
      assert.deepEqual([outcome.ok, code(outcome)], [false, "invalid"], request);
      assert.deepEqual(s.claims.report(s.caller("one", { request }), args), outcome, request);
      assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE request = ? AND outcome = 'refused' AND reason = 'invalid'", request), 1);
    }
    assert.deepEqual(kept(s, id), kind);
    assert.equal(({} as { polluted?: boolean }).polluted, undefined);
    assert.equal(inherited(), before);
  } finally {
    s.done();
  }
});

// -- a stored record that isn't a report this version reads shows no report, and breaks nothing --

/** Records the column's CHECK takes and that are no progress report: most of the current schema, a few of none. */
const NOT_PROGRESS = [
  '{"schema":"report/1"}',
  '{"schema":"report/1","revision":1}',
  '{"schema":"report/1","summary":"x"}',
  '{"schema":"report/1","revision":"1","summary":"x"}',
  '{"schema":"report/1","revision":0,"summary":"x"}',
  '{"schema":"report/1","revision":1.5,"summary":"x"}',
  '{"schema":"report/1","revision":1,"summary":7}',
  '{"schema":"report/1","revision":1,"summary":null}',
  '{"schema":"report/1","revision":1,"summary":["x"]}',
  '{"schema":"report/1","revision":1,"summary":"x","next":7}',
  '{"schema":"report/1","revision":1,"summary":"x","next":null}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":null}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":{"0":{"index":0,"status":"met"}}}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":"met"}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[null]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":["met"]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[[0,"met"]]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"status":"met"}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0,"status":"done"}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0,"status":"not-applicable"}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0,"status":7}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0.5,"status":"met"}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":"0","status":"met"}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":-1,"status":"met"}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":1e300,"status":"met"}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0,"status":"met","evidence":[0]}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0,"status":"met"},7]}',
  '{"schema":"report/1","revision":1,"summary":"x","verification":[]}',
  '{"schema":"report/1","revision":1,"summary":"x","__proto__":{"criteria":[]}}',
  // What no write could have stored, whatever the task: a criterion named twice, a text with nothing in it.
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0,"status":"met"},{"index":0,"status":"met"}]}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":1,"status":"met"},{"index":0,"status":"met"},{"index":1,"status":"in-progress"}]}',
  '{"schema":"report/1","revision":1,"summary":""}',
  '{"schema":"report/1","revision":1,"summary":"  \\n "}',
  '{"schema":"report/1","revision":1,"summary":"x","next":""}',
  // A completion report isn't a progress report.
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[0]}]}',
  // Of another schema, or of none.
  '{"schema":"report/2","revision":1,"summary":"x"}',
  '{"schema":1,"revision":1,"summary":"x"}',
  '{"revision":1,"summary":"x"}',
  "{}",
];
const NOT_COMPLETION = [
  '{"schema":"report/1"}',
  '{"schema":"report/1","revision":1}',
  '{"schema":"report/1","criteria":[]}',
  '{"schema":"report/1","revision":"1","criteria":[]}',
  '{"schema":"report/1","revision":0,"criteria":[]}',
  '{"schema":"report/1","revision":1,"criteria":null}',
  '{"schema":"report/1","revision":1,"criteria":{"length":1}}',
  '{"schema":"report/1","revision":1,"criteria":"all met"}',
  '{"schema":"report/1","revision":1,"criteria":[null]}',
  '{"schema":"report/1","revision":1,"criteria":["met"]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"in-progress"}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"done","evidence":[0]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met"}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":0}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":{"0":0}}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":["0"]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[0.5]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[-1]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[{"label":"PR","ref":"#1"}]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[0],"reason":"x"}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[0],"note":7}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0.5,"status":"met","evidence":[0]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":"0","status":"met","evidence":[0]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"status":"met","evidence":[0]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"not-applicable"}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"not-applicable","reason":7}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"not-applicable","reason":"x","evidence":[]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[0]},{"index":1}]}',
  '{"schema":"report/1","revision":1,"criteria":[],"verification":{"what":"x","result":"passed"}}',
  '{"schema":"report/1","revision":1,"criteria":[],"verification":["npm test"]}',
  '{"schema":"report/1","revision":1,"criteria":[],"verification":[{"what":"x"}]}',
  '{"schema":"report/1","revision":1,"criteria":[],"verification":[{"what":"x","result":"ok"}]}',
  '{"schema":"report/1","revision":1,"criteria":[],"verification":[{"what":7,"result":"passed"}]}',
  '{"schema":"report/1","revision":1,"criteria":[],"verification":[{"what":"x","result":"passed","output":"ok"}]}',
  '{"schema":"report/1","revision":1,"criteria":[],"limitations":7}',
  '{"schema":"report/1","revision":1,"criteria":[],"summary":["x"]}',
  '{"schema":"report/1","revision":1,"criteria":[],"next":"x"}',
  // What no write could have stored, whatever the task: a criterion named twice, a met one with no evidence or with
  // one link twice, a not-applicable one with no reason, a text with nothing in it.
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[0]},{"index":0,"status":"met","evidence":[1]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":1,"status":"met","evidence":[0]},{"index":1,"status":"not-applicable","reason":"x"}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[0]},{"index":1,"status":"met","evidence":[]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[1,1]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[0,1,0]}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"not-applicable","reason":""}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"not-applicable","reason":"   "}]}',
  '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[0],"note":""}]}',
  '{"schema":"report/1","revision":1,"criteria":[],"verification":[{"what":" ","result":"passed"}]}',
  '{"schema":"report/1","revision":1,"criteria":[],"limitations":""}',
  '{"schema":"report/1","revision":1,"criteria":[],"summary":" "}',
  // A progress report isn't a completion report.
  '{"schema":"report/1","revision":1,"summary":"x"}',
  '{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0,"status":"met"}]}',
  '{"schema":"report/2","revision":1,"criteria":[]}',
  "{}",
];

test("a stored record is read back as a report only when every field has its type and shape, and a write could have stored it", () => {
  for (const json of NOT_PROGRESS) {
    assert.equal(storedProgressReport(json), null, json);
    assert.equal(isProgressReport(JSON.parse(json)), false, json);
  }
  for (const json of NOT_COMPLETION) {
    assert.equal(storedCompletionReport(json), null, json);
    assert.equal(isCompletionReport(JSON.parse(json)), false, json);
  }
  // What isn't an object, or isn't JSON at all, is no report either. (The column's CHECK lets neither in.)
  for (const json of ["null", "7", '"report/1"', "[]", '[{"schema":"report/1","revision":1,"summary":"x"}]', "", "{", "not json"]) {
    assert.equal(storedProgressReport(json), null, json);
    assert.equal(storedCompletionReport(json), null, json);
  }
  for (const value of [null, undefined, 7, "report/1", [], () => 1]) assert.deepEqual([isProgressReport(value), isCompletionReport(value)], [false, false]);
  // Everything the checks write is read back as it was written.
  const written: ProgressReport[] = [
    progressReport(progress(), TASK),
    progressReport(progress({ criteria: [{ index: 1, status: "in-progress" }] }), TASK),
    progressReport(
      progress({
        criteria: [
          { index: 2, status: "met" },
          { index: 0, status: "in-progress" },
        ],
        next: "Write the docs.",
      }),
      TASK,
    ),
    progressReport(progress({ summary: EMOJI.repeat(500) }), TASK),
  ];
  for (const report of written) {
    assert.deepEqual(storedProgressReport(JSON.stringify(report)), report);
    assert.equal(storedCompletionReport(JSON.stringify(report)), null);
  }
  const proposed: CompletionReport[] = [
    completionReport(completion(), PROPOSAL, ACCEPTANCE),
    completionReport(criteriaOnly(allMet()), PROPOSAL, ACCEPTANCE),
    completionReport(completion({ verification: [] }), PROPOSAL, ACCEPTANCE),
    completionReport({ revision: 3, criteria: [], limitations: "The task lists no criteria." }, PROPOSAL, []),
  ];
  for (const report of proposed) {
    assert.deepEqual(storedCompletionReport(JSON.stringify(report)), report);
    assert.equal(storedProgressReport(JSON.stringify(report)), null);
  }
  // The two forms share one shape: a summary with an empty list of criteria. Which it is, is where it is stored.
  const either = progressReport(progress({ criteria: [] }), TASK);
  assert.deepEqual(storedProgressReport(JSON.stringify(either)), either);
  assert.deepEqual(storedCompletionReport(JSON.stringify(either)), either);
  // Each of those is one fault away from a record that is read: the same criteria named once each, with evidence.
  assert.notEqual(
    storedProgressReport('{"schema":"report/1","revision":1,"summary":"x","criteria":[{"index":0,"status":"met"},{"index":1,"status":"met"}]}'),
    null,
  );
  assert.notEqual(
    storedCompletionReport(
      '{"schema":"report/1","revision":1,"criteria":[{"index":0,"status":"met","evidence":[1,0]},{"index":1,"status":"not-applicable","reason":"x"}]}',
    ),
    null,
  );
  // No task is needed, and none is consulted: a position past any list is still a well-formed report.
  assert.notEqual(storedProgressReport('{"schema":"report/1","revision":9,"summary":"x","criteria":[{"index":40,"status":"met"}]}'), null);
});

test("malformed records of the current schema on a note and on a proposal: the board, ended claims and the card show no report", () => {
  const s = setup();
  try {
    const id = s.held();
    const good = '{"schema":"report/1","revision":1,"summary":"Written by hand."}';
    const onBoard = (taskId: string) => s.claims.board().tasks.find((t) => t.id === taskId)!;
    const reportsOf = (notes: Array<{ seq: number; report: unknown }>) => notes.map((n) => [n.seq, n.report]);
    const insert = s.db.prepare("INSERT INTO work_claim_notes(claim, seq, at, text, report) VALUES (?, ?, 0, ?, ?)");
    // The board shows a claim's last five notes. So each claim here gets four malformed records and a well-formed one
    // as the control, written past the engine, and is then released: the same notes are read as an ended claim's.
    let read = 0;
    for (let from = 0, round = 0; from < NOT_PROGRESS.length; from += 4, round++) {
      const records = [...NOT_PROGRESS.slice(from, from + 4), good];
      const taskId = `n${round}`;
      s.ws.create([task(taskId)]);
      const claim = (s.claims.claim(s.caller(`s${round}`), taskId) as unknown as { claim: string }).claim;
      s.db.prepare("UPDATE work_claims SET notes = ? WHERE id = ?").run(records.length, claim);
      for (const [at, json] of records.entries()) insert.run(claim, at + 1, `note ${at + 1}`, json);
      const expected = records.map((json, at) => [at + 1, json === good ? JSON.parse(good) : null]).reverse();
      assert.deepEqual(reportsOf(onBoard(taskId).notes), expected, records.join(" "));
      // An agent's own calls still work on a claim with such notes, and its view of the board still loads.
      assert.equal(
        s.claims.view(s.caller(`s${round}`)).tasks.some((t) => t.id === taskId),
        true,
      );
      assert.equal(s.claims.release(s.caller(`s${round}`), { claim, reason: "Handing back." }).ok, true);
      const ended = onBoard(taskId);
      assert.deepEqual([ended.claim, ended.notes], [null, []]);
      assert.deepEqual(reportsOf(ended.endedClaims[0].notes), expected, records.join(" "));
      read += records.length - 1;
    }
    assert.equal(read, NOT_PROGRESS.length);
    const shown = () => onBoard("a");
    // On a proposal: each malformed record in turn is the pending proposal's report. The proposal is still shown, with no report.
    const propose = s.db.prepare(
      "INSERT INTO work_proposals(id, claim, task, revision, evidence, state, at, report) VALUES (?, ?, 'a', 1, ?, 'pending', 0, ?)",
    );
    const supersede = s.db.prepare("UPDATE work_proposals SET state = 'superseded', decided_at = 0 WHERE id = ?");
    for (const [at, json] of NOT_COMPLETION.entries()) {
      propose.run(`p-${at}`, id, JSON.stringify(EVIDENCE), json);
      const proposal = shown().proposal;
      assert.deepEqual([proposal?.id, proposal?.evidence, proposal?.report], [`p-${at}`, EVIDENCE, null], json);
      supersede.run(`p-${at}`);
    }
    const whole = JSON.stringify(completionReport(completionAt(1), { revision: 1, evidence: EVIDENCE }, ACCEPTANCE));
    propose.run("p-good", id, JSON.stringify(EVIDENCE), whole);
    assert.deepEqual(shown().proposal?.report, JSON.parse(whole));
    // The owner can still decide a proposal whose report can't be read: nothing reads a report to decide.
    supersede.run("p-good");
    propose.run("p-bad", id, JSON.stringify(EVIDENCE), '{"schema":"report/1"}');
    assert.equal(s.claims.decideProposal("p-bad", false).state, "declined");
    assert.equal(s.claims.report(s.caller("one"), { claim: id, note: "Still here.", report: progressAt(1) }).ok, true);
  } finally {
    s.done();
  }
});

test("the card's model never fails on what is typed as a report: it shows none for a malformed one", () => {
  const current = { revision: 1, acceptance: ACCEPTANCE };
  // Whatever is stored, each model either shows nothing or was handed a report of its own kind.
  for (const json of [...NOT_PROGRESS, ...NOT_COMPLETION]) {
    const stored = JSON.parse(json);
    assert.equal(progressReportView(stored as ProgressReport, current) !== null, isProgressReport(stored), json);
    assert.equal(completionReportView(stored as CompletionReport, current, EVIDENCE) !== null, isCompletionReport(stored), json);
  }
  for (const json of NOT_PROGRESS) assert.equal(progressReportView(JSON.parse(json) as ProgressReport, current), null, json);
  for (const json of NOT_COMPLETION) assert.equal(completionReportView(JSON.parse(json) as CompletionReport, current, EVIDENCE), null, json);
  for (const value of [null, undefined, 7, "report/1", []]) {
    assert.equal(progressReportView(value as unknown as ProgressReport, current), null);
    assert.equal(completionReportView(value as unknown as CompletionReport, current, EVIDENCE), null);
  }
  // A well-formed report that doesn't fit the task it is shown on is still shown, without failing: a position the
  // task doesn't have is named by its number, and one the proposal has no link for shows no link.
  const beyond = progressReportView({ schema: "report/1", revision: 1, summary: "x", criteria: [{ index: 7, status: "met" }] }, current)!;
  assert.deepEqual(
    beyond.criteria.map((c) => c.criterion),
    ["Criterion 8 of revision 1"],
  );
  const unlinked = completionReportView({ schema: "report/1", revision: 1, criteria: [{ index: 7, status: "met", evidence: [0, 9] }] }, current, EVIDENCE)!;
  assert.deepEqual(
    unlinked.criteria.map((c) => [c.criterion, c.evidence.map((e) => e.position)]),
    [["Criterion 8 of revision 1", [0]]],
  );
  assert.deepEqual(completionReportView({ schema: "report/1", revision: 1, criteria: [] }, { revision: 1, acceptance: [] }, [])?.criteria, []);
});

test("a board from an engine started before reports existed has no report field at all: the card shows none, and doesn't fail", () => {
  // The page is served from disk, so a rebuilt page can meet an engine that was running before this feature: its notes
  // and proposals are in the previous shape, with no `report` key. (JSON has no undefined: the key is absent.)
  const board = JSON.parse(
    '{"note":{"seq":1,"at":0,"text":"Tests are green.","progress":null},"proposal":{"id":"p1","claim":"c1","revision":1,"at":0,"evidence":[{"label":"PR","ref":"#1"}]}}',
  ) as { note: NoteView; proposal: ProposalView };
  assert.deepEqual(["report" in board.note, "report" in board.proposal], [false, false]);
  const current = { revision: 1, acceptance: ACCEPTANCE };
  // The board shows a report only when there is one, and the card's models show none for what isn't one.
  assert.deepEqual([Boolean(board.note.report), Boolean(board.proposal.report)], [false, false]);
  assert.equal(progressReportView(board.note.report as unknown as ProgressReport, current), null);
  assert.equal(completionReportView(board.proposal.report as unknown as CompletionReport, current, board.proposal.evidence), null);
  // The rest of the note and the proposal is what it was.
  assert.deepEqual(board.note, { seq: 1, at: 0, text: "Tests are green.", progress: null });
  assert.deepEqual(board.proposal.evidence, [{ label: "PR", ref: "#1" }]);
});

// -- the request digest, at any depth --
//
// Increment 2 computed it by recursion over the arguments, before any check had run: arguments nested deeply enough
// overflowed the stack, and the call was never refused or recorded. It is now written with a stack of its own, to the
// same bytes for every call the old one could take, and to a digest of its own for every other.

/** The digest as increment 2 computed it, by recursion: kept here, and only here, as the reference. */
function digestBefore(operation: string, args: unknown): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
      );
    return value;
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical([operation, args])))
    .digest("hex");
}
const digestOfRequest = (s: ReturnType<typeof setup>, request: string) =>
  (s.db.prepare("SELECT digest FROM work_agent_requests WHERE request = ?").get(request) as { digest: string } | undefined)?.digest;

/** A value nested `levels` deep, as objects or as lists, built in a loop. */
function nested(levels: number, list: boolean, leaf: unknown = "leaf"): unknown {
  let value = leaf;
  for (let i = 0; i < levels; i++) value = list ? [value] : { inner: value };
  return value;
}
/** How deep a value nests, counted without recursion: the test's own measure. */
function depthOf(value: unknown): number {
  let deepest = 0;
  const open: Array<[unknown, number]> = [[value, 1]];
  for (let next = open.pop(); next; next = open.pop()) {
    const [v, depth] = next;
    if (!v || typeof v !== "object") continue;
    deepest = Math.max(deepest, depth);
    for (const child of Object.values(v)) open.push([child, depth + 1]);
  }
  return deepest;
}

/** Values of every JSON kind and a few JavaScript ones, nested a few levels, from a seeded generator. */
function generated(seed: number, moreKeys: readonly string[] = []) {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)];
  const TEXTS = [
    "",
    "a",
    "claim",
    "Half done.",
    "é",
    "日本語",
    EMOJI,
    "\ud83d",
    "\udc00x",
    'quote " and \\ slash',
    "line\nbreak\ttab",
    "\u2028\u2029",
    "\u0000",
    "__proto__",
  ];
  const NUMBERS = [
    0,
    -0,
    1,
    -1,
    1.5,
    -2.25,
    0.1 + 0.2,
    1e21,
    1e-7,
    2 ** 53,
    -(2 ** 53),
    Number.MAX_VALUE,
    Number.MIN_VALUE,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ];
  const KEYS = ["claim", "note", "report", "proposal", "b", "a", "10", "9", "é", EMOJI, "", "__proto__", "constructor", "A", "aa", ...moreKeys];
  const value = (room: number): unknown => {
    // While there is room, more often a container than not, so the values do nest.
    const kind = room > 0 && random() < 0.6 ? 6 + Math.floor(random() * 3) : Math.floor(random() * 6);
    if (kind === 0) return null;
    if (kind === 1) return undefined;
    if (kind === 2) return random() < 0.5;
    if (kind === 3) return pick(NUMBERS);
    if (kind === 4) return random() * 2000 - 1000;
    if (kind === 5) return pick(TEXTS);
    const size = Math.floor(random() * 5);
    if (kind === 6) return Array.from({ length: size }, () => value(room - 1));
    const made: Record<string, unknown> = {};
    // Fields of its own, in the order they are drawn, so the same names arrive in many orders.
    for (let i = 0; i < size; i++) Object.defineProperty(made, pick(KEYS), { value: value(room - 1), enumerable: true, writable: true, configurable: true });
    return made;
  };
  return { value, random };
}

type Written = "report" | "claim" | "release" | "dispatch";

test("every digest is what it was: the same as the recursive one over values of every kind, key order and shape", () => {
  const s = setup();
  try {
    const id = s.held();
    let requests = 0;
    /** The digest the engine records for a call, read from its request record. It is recorded whatever the outcome. */
    const recorded = (operation: Written, args: Record<string, unknown>) => {
      const request = `eq-${++requests}`;
      const caller = s.caller("gen", { request });
      if (operation === "report") s.claims.report(caller, args);
      else if (operation === "claim") s.claims.claim(caller, args.task);
      else if (operation === "release") s.claims.release(caller, args);
      else s.claims.dispatchRefused(caller, "report", args);
      const digest = digestOfRequest(s, request);
      assert.ok(digest, `request ${request} has a record`);
      return digest;
    };
    /** What the engine digests for each operation: the arguments as its method passes them on. */
    const digested = (operation: Written, args: Record<string, unknown>): [string, Record<string, unknown>] =>
      operation === "claim" ? ["claim", { task: args.task }] : [operation === "dispatch" ? "report" : operation, args];
    const same = (operation: Written, args: Record<string, unknown>) => {
      const [name, sent] = digested(operation, args);
      assert.equal(recorded(operation, args), digestBefore(name, sent), `${operation} ${JSON.stringify(sent)}`);
    };
    // Chosen by hand: each kind of value the old digest treated in its own way.
    const chosen: Array<Record<string, unknown>> = [
      {},
      { claim: id },
      { claim: id, note: "first" },
      { note: "first", claim: id },
      { claim: id, note: undefined, progress: undefined, blocker: undefined, proposal: undefined, report: undefined },
      { claim: id, report: null },
      { claim: id, report: {} },
      { claim: id, report: [] },
      { claim: id, report: [[], {}, [[]], [{}], { a: [] }] },
      { claim: id, report: [undefined, null, undefined] },
      { claim: id, report: { a: undefined, b: [undefined], c: { d: undefined } } },
      { claim: id, report: [0, -0, 1.5, -1e21, 1e-7, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY] },
      { claim: id, report: { zero: 0 } },
      { claim: id, report: { zero: -0 } },
      { claim: id, note: 'é 日本語 😀 \ud83d \u2028 " \\ \n' },
      { claim: id, report: { "10": 1, "9": 2, b: 3, a: 4, é: 5, "": 6 } },
      { claim: id, report: JSON.parse('{"__proto__":{"x":1},"constructor":{"y":[2]}}') },
      { claim: id, report: Object.assign(new Array(4), { 1: "one", 3: "three" }) },
      { claim: id, note: 7, progress: true, blocker: ["x"], proposal: "p" },
      { claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: completionAt(1) }, report: progressAt(1) },
      { claim: id, proposal: { report: completionAt(1), evidence: EVIDENCE.map(({ label, ref }) => ({ ref, label })), revision: 1 } },
      { task: "a" },
      { task: { id: "a" } },
      { claim: "no-such-claim", reason: "Handing back?" },
      // Keys an object lists by number before its other keys, wherever they were added: the old digest sorted the keys
      // as text and then wrote them in that order, so "9" comes before "10" and both before "a".
      { claim: id, report: { "10": 1, "9": 2, a: 3, "0": 4, "2": 5, "1": 6 } },
      {
        claim: id,
        report: { b: 1, "4294967294": 2, "4294967295": 3, "4294967296": 4, "9007199254740991": 5, "4294967293": 6, "999999999": 7, "1000000000": 8, a: 9 },
      },
      { claim: id, report: { "00": 1, "01": 2, "-0": 3, "-1": 4, "1.5": 5, "1e3": 6, " 1": 7, "1 ": 8, "+1": 9, "0x10": 10, "1": 11, "0": 12, "": 13 } },
      { claim: id, report: { "3": { "20": [{ "7": 1, "07": 2, "70": 3 }], "100": { z: 1, "5": 2 } }, "12": [{ "1": { "0": null } }], x: { "2": 1, "10": 2 } } },
      { "7": "seven", "10": "ten", claim: id, "1": [1], report: { "0": "zero" } },
      // Values JSON has no text for, in an object and in a list, and objects that aren't plain ones.
      { claim: id, report: { f: () => 1, s: Symbol("s"), u: undefined, kept: 1 }, note: () => "note" },
      { claim: id, report: [() => 1, Symbol("s"), undefined, 1] },
      {
        claim: id,
        report: {
          when: new Date(0),
          map: new Map([["a", 1]]),
          set: new Set([1]),
          text: Object("ab"),
          n: Object(5),
          bytes: new Uint8Array([3, 1, 2]),
          re: /x/g,
        },
      },
      { claim: id, report: Object.assign([1, 2], { extra: "not an entry" }) },
      { claim: id, report: Object.assign(Object.create({ inherited: 1 }), { own: 2 }) },
      // Text long enough to reach the hash in several pieces, with a pair of surrogates at every offset.
      { claim: id, note: `x${EMOJI.repeat(40_000)}`, report: Array.from({ length: 300 }, (_, i) => `${"y".repeat(i % 7)}${EMOJI.repeat(200)}`) },
    ];
    assert.equal(chosen.length, 35);
    for (const args of chosen) for (const operation of ["report", "dispatch", "claim"] as const) same(operation, args);
    for (const args of chosen) same("release", { claim: "no-such-claim", reason: args.reason ?? args.report });
    // -0 and 0, and one object in two key orders, digest alike, as before; another value doesn't.
    assert.equal(digestBefore("report", { n: -0 }), digestBefore("report", { n: 0 }));
    const forward = recorded("report", { claim: id, report: { a: 1, b: { c: 2, d: 3 } } });
    assert.equal(recorded("report", { report: { b: { d: 3, c: 2 }, a: 1 }, claim: id }), forward);
    assert.notEqual(recorded("report", { claim: id, report: { a: 1, b: { c: 2, d: 4 } } }), forward);
    // Generated: four hundred calls, each with values nested up to five levels inside its arguments.
    const { value, random } = generated(20261212);
    const operations = ["report", "dispatch", "release", "claim"] as const;
    let deepest = 0;
    const before = requests;
    for (let i = 0; i < 400; i++) {
      const operation = operations[i % operations.length];
      const args =
        operation === "claim"
          ? { task: value(5) }
          : { claim: random() < 0.5 ? "no-such-claim" : value(2), note: value(1), progress: value(1), blocker: value(1), proposal: value(5), report: value(5) };
      deepest = Math.max(deepest, depthOf(args));
      same(operation, args);
    }
    assert.equal(requests - before, 400);
    assert.equal(deepest, 6, "the generated arguments nest as deep as a tool's own");
    // Generated again, with keys an object lists by number among those drawn.
    const indexed = generated(1212, ["0", "1", "2", "7", "07", "42", "100", "4294967294", "4294967295", "-1", "1.5"]);
    for (let i = 0; i < 200; i++) {
      const operation = operations[i % operations.length];
      same(operation, operation === "claim" ? { task: indexed.value(5) } : { claim: indexed.value(2), proposal: indexed.value(4), report: indexed.value(5) });
    }
    // What threw before throws as it did, and leaves no record: a BigInt has no JSON, and arguments that contain
    // themselves have no end.
    const big = () => ({ claim: id, report: { n: 10n } });
    assert.throws(() => digestBefore("report", big()), TypeError);
    assert.throws(() => s.claims.report(s.caller("gen", { request: "big" }), big()), TypeError);
    const loop = () => {
      const args: Record<string, unknown> = { claim: id };
      args.report = { list: [{ back: args }] };
      return args;
    };
    assert.throws(() => digestBefore("report", loop()), RangeError);
    assert.throws(() => s.claims.report(s.caller("gen", { request: "loop" }), loop()), RangeError);
    assert.throws(() => s.claims.dispatchRefused(s.caller("gen", { request: "loop" }), "report", loop()), RangeError);
    assert.deepEqual([digestOfRequest(s, "big"), digestOfRequest(s, "loop")], [undefined, undefined]);
    // The same object twice, not inside itself, is two values.
    const twice = { index: 0, status: "met" };
    same("report", { claim: id, report: { criteria: [twice, twice], again: { twice } } });
    // The one difference: a function stored under toJSON was called by the old digest, and is now left out like any
    // other function. No value of parsed JSON is a function.
    const called = { claim: id, report: { toJSON: () => "called", kept: 1 } };
    assert.equal(recorded("report", called), digestBefore("report", { claim: id, report: { kept: 1 } }));
    assert.notEqual(digestBefore("report", called), digestBefore("report", { claim: id, report: { kept: 1 } }));
    // None of it was more than a refused call: the claim is as it was, with no note.
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes"), 0);
    assert.equal((s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(id) as { state: string }).state, "active");
    assert.equal(({} as { x?: number }).x, undefined);
  } finally {
    s.done();
  }
});

/** The text increment 2 hashed for `nested(levels, list, leaf)`, written out directly: no walk of the value. */
const nestedText = (levels: number, list: boolean, leaf = "leaf") =>
  `${(list ? "[" : '{"inner":').repeat(levels)}${JSON.stringify(leaf)}${(list ? "]" : "}").repeat(levels)}`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const eventsOf = (s: ReturnType<typeof setup>, request: string) =>
  (s.db.prepare("SELECT action, outcome, reason, task, claim FROM work_events WHERE request = ?").all(request) as Array<Record<string, unknown>>).map((e) => ({
    ...e,
  }));
const reasonsOf = (s: ReturnType<typeof setup>, request: string) =>
  eventsOf(s, request)
    .map((e) => String(e.reason))
    .sort();

test("a call the recursive digest could take keeps its digest however deep it nests: a retry across the upgrade replays", () => {
  const s = setup();
  try {
    const id = s.held();
    s.tick(5_000);
    const before = kept(s, id);
    for (const levels of [31, 32, 33, 100, 1_000]) {
      for (const list of [false, true]) {
        const args = () => ({ claim: id, note: "kept?", report: nested(levels, list) });
        const digest = digestBefore("report", args());
        // The text written out by hand is the text that was hashed: the deeper tests below rely on it.
        assert.equal(digest, sha256(`["report",{"claim":${JSON.stringify(id)},"note":"kept?","report":${nestedText(levels, list)}}]`));
        // A record as the code before wrote it, for a request this code has never seen: the same call replays it.
        const request = `old-${levels}-${list}`;
        const outcome = { ok: false, code: "invalid", refused: "As it was refused then." };
        s.db
          .prepare("INSERT INTO work_agent_requests(session, request, operation, digest, task, outcome, at) VALUES ('claude:one', ?, 'report', ?, 'a', ?, 0)")
          .run(request, digest, JSON.stringify(outcome));
        const charged = writes(s);
        assert.deepEqual(s.claims.report(s.caller("one", { request }), args()), outcome, request);
        assert.equal(writes(s), charged, request);
        assert.equal(eventsOf(s, request).length, 0, request);
        // As a new request the call records that same digest, and gets the report's own refusal.
        const fresh = s.claims.report(s.caller("one", { request: `new-${levels}-${list}` }), args()) as { ok: boolean; code: string; refused: string };
        assert.equal(fresh.code, "invalid", request);
        assert.match(fresh.refused, /A progress report has/, request);
        assert.equal(digestOfRequest(s, `new-${levels}-${list}`), digest, request);
      }
      // The other writes, with the answer each gave before: a task that isn't an id is not in view, at any depth.
      const task = () => nested(levels, true, "a");
      assert.equal(code(s.claims.claim(s.caller("one", { request: `claim-${levels}` }), task())), "not-in-view");
      assert.equal(digestOfRequest(s, `claim-${levels}`), digestBefore("claim", { task: task() }));
      const release = () => ({ claim: id, reason: nested(levels, false) });
      assert.equal(code(s.claims.release(s.caller("one", { request: `release-${levels}` }), release())), "invalid");
      assert.equal(digestOfRequest(s, `release-${levels}`), digestBefore("release", release()));
      s.claims.dispatchRefused(s.caller("one", { request: `dispatch-${levels}` }), "report", release());
      assert.equal(digestOfRequest(s, `dispatch-${levels}`), digestBefore("report", release()));
    }
    assert.deepEqual(kept(s, id), before);
  } finally {
    s.done();
  }
});

const DEEP = 60_000;

test("arguments nested 60,000 deep get the answer their operation gives: recorded, charged once and replayed, and a different payload is a conflict", async () => {
  const s = setup();
  try {
    const id = s.held();
    const tools = workingStateTools(s.claims);
    const tool = (name: string) => tools.find((t) => t.name === name)!;
    const principal = s.caller("one").principal;
    const call = (args: Record<string, unknown>, idempotencyKey: string) =>
      ({ principal, integration: "claude", args, idempotencyKey, meta: undefined, grantExpiresAt: 0 }) as Parameters<(typeof tools)[number]["run"]>[0];
    const pending = s.claims.report(s.caller("one"), { claim: id, note: "first", proposal: { revision: 1, evidence: EVIDENCE } }) as unknown as {
      proposal: string;
    };
    // A later moment, so a renewal would show.
    s.tick(5_000);
    const before = kept(s, id);
    const claimText = JSON.stringify(id);
    const evidenceText = JSON.stringify(EVIDENCE);
    /**
     * A call: its tool, its arguments (built anew each time, with `leaf` at the bottom, so two payloads can differ
     * only there), the answer the operation itself gives, whether the refusal is linked to the claim's task, and for
     * some the text its digest is the hash of, as the tool passes the arguments on.
     */
    interface Deep {
      name: string;
      tool: "report_progress" | "claim_task" | "release_task";
      args: (leaf: string) => Record<string, unknown>;
      code: string;
      says: RegExp;
      linked: boolean;
      text?: (leaf: string) => string;
    }
    const proposal = (report: unknown) => ({ revision: 1, evidence: EVIDENCE, report });
    const cases: Deep[] = [
      {
        name: "progress-next",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, note: "kept?", progress: "blocked", blocker: "Stuck.", report: progressAt(1, { next: nested(DEEP, false, leaf) }) }),
        code: "invalid",
        says: /A progress report's next step/,
        linked: true,
      },
      {
        name: "progress-criteria",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, note: "kept?", report: progressAt(1, { criteria: nested(DEEP, true, leaf) }) }),
        code: "invalid",
        says: /Each criterion in a progress report/,
        linked: true,
      },
      {
        name: "progress-itself",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, note: "kept?", progress: "blocked", blocker: "Stuck.", report: nested(DEEP, false, leaf) }),
        code: "invalid",
        says: /A progress report has/,
        linked: true,
        text: (leaf) => `["report",{"blocker":"Stuck.","claim":${claimText},"note":"kept?","progress":"blocked","report":${nestedText(DEEP, false, leaf)}}]`,
      },
      {
        name: "completion-limitations",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, note: "kept?", proposal: proposal(completionAt(1, { limitations: nested(DEEP, false, leaf) })) }),
        code: "invalid",
        says: /Limitations are text/,
        linked: true,
      },
      {
        name: "completion-verification",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, proposal: proposal(completionAt(1, { verification: nested(DEEP, true, leaf) })) }),
        code: "invalid",
        says: /Each verification entry/,
        linked: true,
      },
      {
        name: "completion-evidence",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, proposal: proposal({ revision: 1, criteria: [met(0, { evidence: nested(DEEP, true, leaf) }), met(1), met(2)] }) }),
        code: "invalid",
        says: /A met criterion lists its evidence/,
        linked: true,
      },
      {
        name: "completion-itself",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, note: "kept?", proposal: proposal(nested(DEEP, true, leaf)) }),
        code: "invalid",
        says: /A completion report has/,
        linked: true,
        text: (leaf) =>
          `["report",{"claim":${claimText},"note":"kept?","proposal":{"evidence":${evidenceText},"report":${nestedText(DEEP, true, leaf)},"revision":1}}]`,
      },
      {
        name: "note",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, note: nested(DEEP, false, leaf), report: progressAt(1) }),
        code: "invalid",
        says: /A note is text/,
        linked: true,
      },
      // Increment 2's own arguments, each with the answer it always gave.
      {
        name: "progress",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, note: "kept?", progress: nested(DEEP, true, leaf) }),
        code: "invalid",
        says: /progress is in_progress or blocked/,
        linked: true,
      },
      {
        name: "blocker",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, progress: "blocked", blocker: nested(DEEP, false, leaf) }),
        code: "invalid",
        says: /Blocked progress needs a blocker/,
        linked: true,
      },
      {
        name: "proposal-itself",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, note: "kept?", proposal: nested(DEEP, false, leaf) }),
        code: "invalid",
        says: /A proposal has only/,
        linked: true,
      },
      {
        name: "proposal-revision",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, proposal: { revision: nested(DEEP, true, leaf), evidence: EVIDENCE } }),
        code: "invalid",
        says: /A proposal names the task revision/,
        linked: true,
      },
      {
        name: "proposal-evidence",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, proposal: { revision: 1, evidence: nested(DEEP, true, leaf) } }),
        code: "invalid",
        says: /Each evidence link has a label and a ref/,
        linked: true,
      },
      {
        name: "evidence-label",
        tool: "report_progress",
        args: (leaf) => ({ claim: id, proposal: { revision: 1, evidence: [{ label: nested(DEEP, false, leaf), ref: "#1" }] } }),
        code: "invalid",
        says: /Each evidence label is one line/,
        linked: true,
      },
      {
        name: "claim-id",
        tool: "report_progress",
        args: (leaf) => ({ claim: nested(DEEP, true, leaf), note: "kept?" }),
        code: "no-claim",
        says: /holds no claim/,
        linked: false,
      },
      {
        name: "task",
        tool: "claim_task",
        args: (leaf) => ({ task: nested(DEEP, true, leaf) }),
        code: "not-in-view",
        says: /No task with that id/,
        linked: false,
        text: (leaf) => `["claim",{"task":${nestedText(DEEP, true, leaf)}}]`,
      },
      {
        name: "reason",
        tool: "release_task",
        args: (leaf) => ({ claim: id, reason: nested(DEEP, false, leaf) }),
        code: "invalid",
        says: /A reason of at most/,
        linked: true,
        text: (leaf) => `["release",{"claim":${claimText},"reason":${nestedText(DEEP, false, leaf)}}]`,
      },
    ];
    const action = { report_progress: "report", claim_task: "claim", release_task: "release" };
    // The control: this is input the recursive digest couldn't take, as objects or as lists.
    assert.throws(() => digestBefore("report", cases[0].args("leaf")), RangeError);
    assert.throws(() => digestBefore("report", cases[1].args("leaf")), RangeError);
    for (const c of cases) {
      const run = (leaf: string, request: string) => tool(c.tool).run(call(c.args(leaf), request));
      const link = { task: c.linked ? "a" : null, claim: c.linked ? id : null };
      const charged = writes(s);
      // The answer is the operation's own, as for the same mistake one level deep: no check was added before it.
      const outcome = (await run("leaf", c.name)) as { ok: boolean; code: string; refused: string };
      assert.deepEqual([outcome.ok, outcome.code], [false, c.code], c.name);
      assert.match(outcome.refused, c.says, c.name);
      assert.deepEqual(kept(s, id), before, c.name);
      assert.equal(writes(s), charged + 1, c.name);
      assert.deepEqual(eventsOf(s, c.name), [{ action: action[c.tool], outcome: "refused", reason: c.code, ...link }], c.name);
      if (c.text) assert.equal(digestOfRequest(s, c.name), sha256(c.text("leaf")), c.name);
      // The identical retry replays the refusal: no second charge or event.
      assert.deepEqual(await run("leaf", c.name), outcome, c.name);
      assert.equal(writes(s), charged + 1, c.name);
      assert.equal(eventsOf(s, c.name).length, 1, c.name);
      // A payload that differs only 60,000 levels down, under the same request id, is a different request: a conflict,
      // recorded and charged.
      assert.equal(code(await run("other", c.name)), "request-reused", c.name);
      assert.equal(writes(s), charged + 2, c.name);
      assert.deepEqual(reasonsOf(s, c.name), [c.code, "request-reused"].sort(), c.name);
      assert.deepEqual(
        eventsOf(s, c.name).map(({ task, claim }) => ({ task, claim })),
        [link, link],
        c.name,
      );
      // Under a request id of its own it is its own request, with its own digest and the operation's answer.
      assert.equal(code(await run("other", `${c.name}-other`)), c.code, c.name);
      assert.equal(writes(s), charged + 3, c.name);
      assert.notEqual(digestOfRequest(s, `${c.name}-other`), digestOfRequest(s, c.name), c.name);
      if (c.text) assert.equal(digestOfRequest(s, `${c.name}-other`), sha256(c.text("other")), c.name);
      assert.deepEqual(kept(s, id), before, c.name);
    }
    // One level more or less is another payload too, and a request id used for an ordinary call doesn't take a deep one.
    const depths = [DEEP - 1, DEEP, DEEP + 1].map((levels, at) => {
      s.claims.report(s.caller("one", { request: `depth-${at}` }), { claim: id, report: nested(levels, at % 2 === 0) });
      return digestOfRequest(s, `depth-${at}`);
    });
    assert.equal(new Set(depths).size, 3);
    assert.deepEqual(kept(s, id), before);
    assert.equal(s.claims.report(s.caller("one", { request: "ordinary" }), { claim: id, note: "An ordinary note." }).ok, true);
    assert.equal(code(s.claims.report(s.caller("one", { request: "ordinary" }), cases[0].args("leaf"))), "request-reused");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ?", id), 2);
    assert.equal(proposalRow(s, pending.proposal).state, "pending");
    assert.equal((s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(id) as { state: string }).state, "active");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 1);
    // Nothing of what was sent reaches a record.
    assert.equal(
      s.count("SELECT count(*) AS n FROM audit_log WHERE reason LIKE '%kept?%' OR outcome LIKE '%kept?%' OR reason LIKE '%leaf%' OR outcome LIKE '%leaf%'"),
      0,
    );
  } finally {
    s.done();
  }
});

test("a call the dispatcher refused, nested 60,000 deep: recorded under its own digest, charged once and replayed, and a different payload is a conflict", async () => {
  const s = setup();
  try {
    const id = s.held();
    const tool = workingStateTools(s.claims).find((t) => t.name === "report_progress")!;
    const principal = s.caller("one").principal;
    const call = (args: Record<string, unknown>, idempotencyKey: string) =>
      ({ principal, integration: "claude", args, idempotencyKey, meta: undefined, grantExpiresAt: 0 }) as Parameters<typeof tool.run>[0];
    s.tick(5_000);
    const before = kept(s, id);
    const claimText = JSON.stringify(id);
    const sent: Array<{ request: string; args: (leaf: string) => Record<string, unknown>; text: (leaf: string) => string }> = [
      {
        request: "refused-progress",
        args: (leaf) => ({ claim: id, note: "kept?", report: nested(DEEP, false, leaf) }),
        text: (leaf) => `["report",{"claim":${claimText},"note":"kept?","report":${nestedText(DEEP, false, leaf)}}]`,
      },
      {
        request: "refused-completion",
        args: (leaf) => ({ claim: id, proposal: { revision: 1, evidence: EVIDENCE, report: nested(DEEP, true, leaf) } }),
        text: (leaf) =>
          `["report",{"claim":${claimText},"proposal":{"evidence":${JSON.stringify(EVIDENCE)},"report":${nestedText(DEEP, true, leaf)},"revision":1}}]`,
      },
    ];
    for (const { request, args, text } of sent) {
      const charged = writes(s);
      tool.refused!(call(args("leaf"), request));
      assert.equal(writes(s), charged + 1, request);
      // As for any call the dispatcher refused: linked to no task, since its access couldn't be established.
      assert.deepEqual(eventsOf(s, request), [{ action: "report", outcome: "refused", reason: "access-or-eligibility", task: null, claim: null }], request);
      assert.equal(digestOfRequest(s, request), sha256(text("leaf")), request);
      // Its retry, once the session may act again, is the same request to the write itself: it gets that refusal,
      // with no second charge or event, and nothing is written.
      assert.equal(code(await tool.run(call(args("leaf"), request))), "access-or-eligibility", request);
      assert.equal(writes(s), charged + 1, request);
      assert.equal(eventsOf(s, request).length, 1, request);
      // A payload that differs only at the bottom, under that request id, is a conflict: recorded and charged.
      assert.equal(code(await tool.run(call(args("other"), request))), "request-reused", request);
      assert.equal(writes(s), charged + 2, request);
      assert.deepEqual(reasonsOf(s, request), ["access-or-eligibility", "request-reused"], request);
      // The dispatcher refusing another payload under that request id records and charges that refusal too. The
      // request's own record stays the first, as a request record never changes.
      tool.refused!(call(args("third"), request));
      assert.equal(writes(s), charged + 3, request);
      assert.deepEqual(reasonsOf(s, request), ["access-or-eligibility", "access-or-eligibility", "request-reused"], request);
      assert.equal(s.count("SELECT count(*) AS n FROM work_agent_requests WHERE request = ?", request), 1, request);
      assert.equal(digestOfRequest(s, request), sha256(text("leaf")), request);
      // Under request ids of their own, the other payload has its own digest, the same on both write paths.
      tool.refused!(call(args("other"), `${request}-other`));
      assert.equal(digestOfRequest(s, `${request}-other`), sha256(text("other")), request);
      assert.notEqual(sha256(text("other")), sha256(text("leaf")));
      assert.equal(code(await tool.run(call(args("other"), `${request}-written`))), "invalid", request);
      assert.equal(digestOfRequest(s, `${request}-written`), sha256(text("other")), request);
      assert.deepEqual(kept(s, id), before, request);
    }
    // Called directly, with arguments that are nothing but depth.
    assert.doesNotThrow(() => s.claims.dispatchRefused(s.caller("one", { request: "bare" }), "report", nested(DEEP, false) as Record<string, unknown>));
    assert.equal(digestOfRequest(s, "bare"), sha256(`["report",${nestedText(DEEP, false)}]`));
    assert.deepEqual(kept(s, id), before);
  } finally {
    s.done();
  }
});

// -- a list with a position left empty --

/** A list of `length` positions with only `entries` filled: JSON has no such list, JavaScript does. */
const sparse = <T>(length: number, entries: Record<number, T>): T[] => Object.assign(new Array<T>(length), entries);

test("a position a list leaves empty is an entry that fails: no report is complete by its length alone", () => {
  // The control: the lists do have empty positions, which `map` passes over.
  assert.equal(1 in sparse(3, { 0: met(0), 2: met(2) }), false);
  assert.equal(sparse(3, { 0: met(0), 2: met(2) }).length, 3);
  // Three positions for three criteria, one of them empty: not every criterion, whatever the length says.
  refused(() => completionReport(criteriaOnly(sparse(3, { 0: met(0), 2: met(2) })), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(criteriaOnly(sparse(3, {})), PROPOSAL, ACCEPTANCE));
  refused(() => progressReport(progress({ criteria: sparse(2, { 1: { index: 0, status: "met" } }) }), TASK));
  refused(() => progressReport(progress({ criteria: sparse(1, {}) }), TASK));
  refused(() => completionReport(criteriaOnly([met(0, { evidence: sparse(2, { 0: 0 }) }), met(1), met(2)]), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(criteriaOnly([met(0, { evidence: sparse(1, {}) }), met(1), met(2)]), PROPOSAL, ACCEPTANCE));
  refused(() => completionReport(completion({ verification: sparse(2, { 1: { what: "npm test", result: "passed" } }) }), PROPOSAL, ACCEPTANCE));
  // Read back, such a list is no report's either, and the card shows none.
  const current = { revision: 1, acceptance: ACCEPTANCE };
  const holedProgress = { schema: "report/1", revision: 1, summary: "x", criteria: sparse(2, { 0: { index: 0, status: "met" } }) };
  const holedCompletion = { schema: "report/1", revision: 1, criteria: sparse(2, { 1: { index: 0, status: "met", evidence: [0] } }) };
  const holedEvidence = { schema: "report/1", revision: 1, criteria: [{ index: 0, status: "met", evidence: sparse(2, { 0: 0 }) }] };
  const holedVerification = { schema: "report/1", revision: 1, criteria: [], verification: sparse(1, {}) };
  assert.equal(isProgressReport(holedProgress), false);
  assert.equal(progressReportView(holedProgress as unknown as ProgressReport, current), null);
  for (const report of [holedCompletion, holedEvidence, holedVerification]) {
    assert.equal(isCompletionReport(report), false);
    assert.equal(completionReportView(report as unknown as CompletionReport, current, EVIDENCE), null);
  }
  // Inside a write: refused as invalid and recorded like any refusal, under the digest such a list always had (an
  // empty position digests as null), and nothing is written.
  const s = setup();
  try {
    const id = s.held();
    const before = kept(s, id);
    const proposal = (report: unknown) => ({ revision: 1, evidence: EVIDENCE, report });
    const calls: Array<() => Record<string, unknown>> = [
      () => ({ claim: id, note: "kept?", proposal: proposal({ revision: 1, criteria: sparse(3, { 0: met(0), 2: met(2) }) }) }),
      () => ({ claim: id, note: "kept?", report: progressAt(1, { criteria: sparse(2, { 1: { index: 0, status: "met" } }) }) }),
      () => ({ claim: id, proposal: proposal({ revision: 1, criteria: [met(0, { evidence: sparse(2, { 1: 1 }) }), met(1), met(2)] }) }),
      () => ({ claim: id, proposal: proposal(completionAt(1, { verification: sparse(3, { 0: { what: "npm test", result: "passed" } }) })) }),
    ];
    for (const [at, args] of calls.entries()) {
      const request = `sparse-${at}`;
      const charged = writes(s);
      const outcome = s.claims.report(s.caller("one", { request }), args());
      assert.deepEqual([outcome.ok, code(outcome)], [false, "invalid"], request);
      assert.equal(digestOfRequest(s, request), digestBefore("report", args()), request);
      assert.deepEqual(s.claims.report(s.caller("one", { request }), args()), outcome, request);
      assert.equal(writes(s), charged + 1, request);
      assert.deepEqual(eventsOf(s, request), [{ action: "report", outcome: "refused", reason: "invalid", task: "a", claim: id }], request);
    }
    assert.deepEqual(kept(s, id), before);
    assert.equal(s.count("SELECT count(*) AS n FROM work_proposals"), 0);
  } finally {
    s.done();
  }
});
