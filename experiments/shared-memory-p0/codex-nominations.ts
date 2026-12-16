// Controller-side preparation only. Source prose, independence, visibility and cutoff
// require independent inspection. No reader, account or model is created here.
import { prepareEvidence, type Scope, type Endpoint, type Link, type Check } from "./evidence.ts";
import { preflightLookup, prepareExecution } from "./codex-execution.ts";
import type { CodexStudy } from "./codex-trial.ts";
import { trialDigest } from "./trial.ts";

export type StudyDraft = Omit<CodexStudy, "seed" | "cases"> & {
  cases: readonly Omit<CodexStudy["cases"][number], "nominations">[];
};
export interface Nomination {
  key: string;
  revisions: readonly string[];
  selectionMs: number;
}
type Roles = { selector: string; reviewers: readonly [string, string] };
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid nomination package");
}
function only(value: object, fields: string) {
  const names = fields.split(" ");
  check(!!value && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).every((key) => names.includes(key)));
}

const text = (v: unknown) => typeof v === "string" && !!v.trim() && v.isWellFormed();
const optional = (v: unknown) => v === undefined || text(v);
function range(v: unknown) {
  return Array.isArray(v) && v.length === 2 && Number.isSafeInteger(v[0]) && Number.isSafeInteger(v[1]) && v[0] < v[1];
}
function scope(s: Scope) {
  only(s, "environment versions time dependency");
  check(optional(s.environment) && optional(s.dependency));
  for (const v of [s.time, s.versions]) check(v === undefined || v === "*" || range(v));
}
function endpoint(e: Endpoint) {
  only(e, "revision claim");
  check(text(e.revision) && text(e.claim));
}
function annotation(a: Link | Check) {
  check(text(a.id) && a.visible === true && Array.isArray(a.basis) && a.basis.every(text));
}

function project(c: StudyDraft["cases"][number]) {
  const { objective, task, taskRevision, sources } = c;
  only(task, "at version dependency environment");
  check(optional(task.environment) && optional(task.dependency) && (task.version === undefined || Number.isSafeInteger(task.version)));
  check(Number.isSafeInteger(task.at) && task.at > 0 && text(objective) && text(taskRevision));
  preflightLookup({ ...c, nominations: [] });
  for (const row of sources.rows) {
    check(optional(row.predecessor) && (row.claims === undefined || Array.isArray(row.claims)));
    for (const claim of row.claims ?? []) {
      only(claim, "id key value scope required");
      check([claim.id, claim.key, claim.value].every(text));
      const length = [...row.body].length;
      check(Array.isArray(claim.required) && claim.required.every((span: readonly number[]) => range(span) && span[0] >= 0 && span[1] <= length));
      scope(claim.scope);
    }
  }
  for (const link of sources.links ?? []) {
    only(link, "id visible basis left right");
    annotation(link);
    endpoint(link.left);
    endpoint(link.right);
  }
  for (const link of sources.resolutions ?? []) {
    only(link, "id visible basis left right winner scope");
    annotation(link);
    endpoint(link.left);
    endpoint(link.right);
    check(text(link.winner));
    scope(link.scope);
  }
  for (const entry of sources.checks ?? []) {
    only(entry, "id visible basis target scope at reviewer method result");
    annotation(entry);
    endpoint(entry.target);
    scope(entry.scope);
    check([entry.method, entry.reviewer].every(text) && ["supported", "refuted"].includes(entry.result));
  }
  const material = { objective, task, taskRevision, sources };
  return { key: trialDigest(material), ...material };
}

// Send only items to the independent selector. No private labels, rubric,
// proposed answer, allocation sequence, budget signals or human grades.
export function nominationPackage(draft: StudyDraft, roles: Roles) {
  const snapshot = structuredClone(draft);
  only(snapshot, "runtime cases tokenLimit toolLimit humanMsLimit");
  only(roles, "selector reviewers");
  check(Array.isArray(roles.reviewers));
  const people = [roles.selector, ...roles.reviewers];
  check(people.length === 3 && people.every((p) => typeof p === "string" && p.trim() === p && p) && new Set(people).size === 3);
  const items = snapshot.cases
    .map((c) => {
      only(c, "id kind risk useful rubricDigest task objective taskRevision workspaceSnapshotDigest sources");
      return project(c);
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  check(items.length === 12 && new Set(items.map((x) => x.key)).size === items.length);
  return { items, digest: trialDigest({ draft: snapshot, roles, items }) };
}

// Archive this commitment BEFORE drawing the seed. Empty nominations remain explicit.
export function freezeSelections(draft: StudyDraft, roles: Roles, retainedPackage: string, choices: readonly Nomination[]) {
  ({ draft, roles } = structuredClone({ draft, roles }));
  const { digest } = nominationPackage(draft, roles);
  const rows = structuredClone(choices);
  check(digest === retainedPackage && rows.length === draft.cases.length && new Set(rows.map((r) => r.key)).size === rows.length);
  const selection: { caseId: string; selectionMs: number }[] = [];
  const cases = draft.cases.map((c) => {
    const row = rows.find((r) => r.key === project(c).key);
    check(row && Number.isSafeInteger(row.selectionMs) && row.selectionMs > 0);
    only(row, "key revisions selectionMs");
    const current = new Set(prepareEvidence(c.sources, c.task).visible.map((r) => r.revision));
    check(Array.isArray(row.revisions) && new Set(row.revisions).size === row.revisions.length && row.revisions.every((id) => current.has(id)));
    selection.push({ caseId: c.id, selectionMs: row.selectionMs });
    return { ...c, nominations: row.revisions };
  });
  const data = structuredClone({ input: { ...draft, cases }, roles, selection, packageDigest: digest });
  return { ...data, digest: trialDigest(data) };
}

// The independent controller supplies a single fresh 256-bit draw after retention.
// A digest cannot prove who drew it or prevent a second draw outside this process.
export function allocateStudy(frozen: ReturnType<typeof freezeSelections>, retained: string, seed: string) {
  const { digest, ...data } = structuredClone(frozen);
  check(retained === digest && trialDigest(data) === retained && /^[0-9a-f]{64}$/.test(seed));
  const draft = { ...data.input, cases: data.input.cases.map(({ nominations: _n, ...c }) => c) };
  const choices = draft.cases.map((c, i) => ({
    key: project(c).key,
    revisions: data.input.cases[i].nominations,
    selectionMs: data.selection[i].selectionMs,
  }));
  check(freezeSelections(draft, data.roles, data.packageDigest, choices).digest === retained);
  return {
    ...prepareExecution({ ...data.input, seed }),
    selection: data.selection,
    reviewers: data.roles.reviewers,
    selector: data.roles.selector,
    frozenDigest: retained,
  };
}
