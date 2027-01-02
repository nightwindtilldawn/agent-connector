// What the page says about branches, checks, integrations and deployments (web/src/development-view.ts): that a result
// that no longer holds isn't shown as one that does, and that nothing unknown is given a name.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Deployment, PlanBody, Version } from "../src/deployment/types.ts";
import type { BranchView, DevelopmentView, FailureView, IntegrationView, OverlapView } from "../src/development/types.ts";
import {
  afterSave,
  branchSays,
  canGoBack,
  causeSays,
  correction,
  deployedBy,
  deploymentSays,
  downtime,
  excusedFailures,
  freshId,
  inputSays,
  integrationState,
  lasted,
  lossLines,
  meeting,
  overviewLines,
  planSays,
  quietSays,
  settingsProblem,
  silentSays,
  unheardSays,
  upgradeLines,
  wholeChecks,
  whose,
} from "../web/src/development-view.ts";

const named = (session: string) => ({ "claude:1": "Longer queue" })[session] ?? session;
const branch = (id: string, more: Partial<BranchView> = {}) =>
  ({ id, ref: id, session: "claude:1", source: "registered", state: "active", ci: null, uncommitted: null, ...more }) as BranchView;
const overlap = (more: Partial<OverlapView>) =>
  ({
    id: "o",
    kind: "conflict",
    one: "a",
    other: "b",
    paths: [],
    count: 1,
    uncommitted: false,
    first: "b",
    why: "its work is finished",
    ...more,
  }) as OverlapView;
const view = (more: Partial<DevelopmentView> = {}): DevelopmentView =>
  ({
    ...{ settings: { github: true }, target: { ref: "main", commit: "c" }, lookedAt: 1, trouble: null, leftOut: 0 },
    ...{ branches: [branch("a"), branch("b")], overlaps: [], failures: [], integrations: [], resolutions: [], ...more },
  }) as unknown as DevelopmentView;
const integration = (state: IntegrationView["state"], stale: string | null = null) => ({ state, stale }) as IntegrationView;
const says = (v: DevelopmentView) => overviewLines(v).map((l) => [l.value, l.tone]);

test("the overview tells what is known from what isn't, and an old result from a present one", () => {
  assert.deepEqual(says(view({ lookedAt: null })), [
    ["Not looked at yet", "off"],
    ["None yet", "off"],
    ["None yet", "off"],
  ]);
  const passed = { state: "passed", passed: 2, failed: 0, pending: 0, excused: 0 } as BranchView["ci"];
  const v = view({
    overlaps: [overlap({}), overlap({ kind: "overlap" })],
    branches: [branch("a", { ci: passed })],
    integrations: [integration("passed", "a moved on")],
  });
  assert.deepEqual(says(v), [
    ["1 conflict", "warning"],
    ["Passed", "success"],
    ["Outdated", "neutral"],
  ]);
  const failures = (["open", "verified", "excused", "escalated"] as const).map((state) => ({ state }) as FailureView);
  assert.deepEqual(says(view({ failures, integrations: [integration("checking")] })).slice(1), [
    ["2 failed", "danger"],
    ["Running checks", "info"],
  ]);
  assert.equal(says(view({ settings: { github: false } as DevelopmentView["settings"] }))[1]![0], "Not followed");
  assert.deepEqual([integrationState(integration("passed")).tone, integrationState(integration("interrupted")).label], ["success", "Interrupted"]);
});

// Both were reported by the third independent review.
test("a check that failed isn't shown as passed because no branch is the cause, and the target's checks aren't a branch's", () => {
  const ci = (state: string, more = {}) =>
    ({ state, commit: "a1", passed: 7, failed: 0, pending: 0, excused: 0, url: null, ...more }) as NonNullable<BranchView["ci"]>;
  const excused = branch("a", { commit: "a1", base: "m0", ci: ci("failed", { failed: 1, excused: 1 }) });
  const failure = { id: "f", branch: "a", commit: "a1", state: "excused" } as FailureView;
  const one = view({ branches: [excused], failures: [failure] });
  assert.deepEqual(
    [says(one)[1], quietSays(one)],
    [["1 failed, not because of a branch", "warning"], { value: "No conflicts. Checks: 1 failed, not because of a branch.", tone: "neutral" }],
  );
  assert.deepEqual([branchSays(excused).value, branchSays(excused).tone], ["In progress · 1 of 8 checks failed, not because of it", "warning"]);
  assert.deepEqual(excusedFailures(one), [failure]);
  assert.deepEqual(excusedFailures(view({ branches: [{ ...excused, commit: "a2", ci: null }], failures: [failure] })), [], "of a commit it has left");
  const open = view({ branches: [excused], failures: [failure, { state: "open" } as FailureView] });
  assert.deepEqual([says(open)[1], quietSays(open)], [["1 failed, and 1 not because of a branch", "danger"], null]);
  // Its log isn't read yet: that it failed is known, and whose it is isn't.
  const unread = view({ branches: [branch("a", { ci: ci("failed", { failed: 2 }) })] });
  assert.deepEqual([says(unread)[1], quietSays(unread)!.tone], [["2 failed", "danger"], "neutral"]);

  const begun = branch("b", { commit: "m0".repeat(4), base: "m0".repeat(4), ci: null, startsFrom: ci("passed") });
  assert.deepEqual([says(view({ branches: [begun] }))[1], quietSays(view({ branches: [begun] }))!.value], [["None yet", "off"], "No conflicts."]);
  assert.deepEqual(branchSays(begun), { value: "In progress · nothing committed yet", tone: "off", from: "starts from m0m0m0m0, where 7 checks passed" });
  assert.deepEqual(says(view({ branches: [begun, branch("c", { ci: ci("passed") })] }))[1], ["Passed", "success"]);
});

test("what is written in the settings while they are saved isn't lost", () => {
  const [sent, later] = [{ corrections: 3 }, { corrections: 4 }] as unknown as Array<DevelopmentView["settings"]>;
  assert.equal(afterSave({ from: 1, now: sent! }, sent!, 2), null);
  assert.deepEqual(afterSave({ from: 1, now: later! }, sent!, 2), { from: 2, now: later }, "it goes on from what was saved");
  assert.equal(afterSave(null, sent!, 2), null);
});

test("a check of the whole combination is told once, with what came of trying it again", () => {
  const ran = (check: string, passed: boolean | null, more = {}) => ({
    ...{ check, label: check, tree: "whole", of: [], passed, exit: null, ms: 3000, tail: passed === false ? `${check} fails` : "", reused: false },
    ...more,
  });
  const results = [
    ...[ran("types", true), ran("tests", false), ran("tests", false), ran("ui", false), ran("ui", true), ran("lint", true, { reused: true })],
    ...[ran("build", false), ran("build", null, { ms: null }), ran("types", false, { tree: "a part" })],
  ];
  assert.deepEqual(
    wholeChecks({ results, tree: "whole" }).map((c) => [c.check, c.tone, c.says, c.tail]),
    [
      ["types", "success", "Passed in 3 s", null],
      ["tests", "danger", "Failed twice", "tests fails"],
      ["ui", "warning", "Failed, then passed", "ui fails"],
      ["lint", "success", "Passed, from before", null],
      ["build", "info", "Failed, running again", "build fails"],
    ],
  );
  assert.deepEqual(wholeChecks({ results, tree: null }), []);
});

test("where two branches meet, whose they are and what to do is said, and an unknown one isn't guessed", () => {
  const v = view();
  assert.deepEqual(meeting(v, overlap({ count: 2, uncommitted: true })), {
    title: "a and b",
    says: "Git can't merge 2 files, counting work that isn't committed yet.",
    advice: "Integrate b first: its work is finished.",
  });
  assert.equal(meeting(v, overlap({ other: null, first: null })).advice, "Merge main into a, and settle it there.");
  assert.match(meeting(v, overlap({ kind: "overlap" })).says, /Git merges that by itself/);
  assert.deepEqual(
    [branch("a"), branch("a", { source: "folder" }), branch("a", { session: null, source: "several" }), branch("a", { session: null, source: "unknown" })].map(
      (b) => whose(b, named),
    ),
    ["Longer queue", "Longer queue, by its folder", "Several sessions work in its folder", "No session known"],
  );
  assert.equal(whose(branch("a", { passedTo: "codex:2" }), named), "codex:2 got it with its task, Longer queue registered it");
  assert.equal(unheardSays({ kind: "ci-failed", branches: ["a"] }), "Failed check: a");
  assert.equal(unheardSays({ kind: "conflict", branches: ["a", "b"] }), "Conflict: a and b");
  assert.deepEqual(
    [
      silentSays({ ref: "a", running: 0, why: null }, "2 h ago"),
      silentSays({ ref: "a", running: 2, why: null }, "2 h ago"),
      silentSays({ ref: "a", running: 1, why: "gh: not signed in" }, "2 h ago"),
    ],
    ["a: finished 2 h ago, and no check has run.", "a: finished 2 h ago, and 2 checks still running.", "a: nobody could read its checks. That began 2 h ago."],
  );
  assert.match(correction({ state: "correcting", corrections: 1 } as FailureView, 3), /Correction 2 of 3/);
  assert.match(correction({ state: "escalated", corrections: 1 } as FailureView, 1), /told 1 time, and it still fails/);
  assert.match(correction({ state: "escalated", corrections: 0, class: "infrastructure" } as FailureView, 1), /^No change of the branch corrects this\./);
  assert.match(causeSays({ check: "c", cause: "together", refs: ["a", "b"] }, "main"), /^a and b pass alone and fail together\.$/);
  assert.equal(inputSays({ outcome: "conflict", against: null } as never, true).label, "Left out: conflicts with several of them together");
  // What a cut-short integration never came to isn't next: nothing goes on to it.
  assert.deepEqual(
    [true, false].map((going) => inputSays({ outcome: null } as never, going).label),
    ["Next", "Not reached"],
  );
});

const at = (commit: string | null, schema = 50): Version => ({ commit, tree: null, branch: null, schema });
const deployment = (more: Partial<Deployment>): Deployment =>
  ({
    ...{ kind: "deployment", state: "done", from: at("a".repeat(40)), to: at("b".repeat(40)), by: { kind: "unknown" }, authorization: { kind: "unknown" } },
    ...{ downFrom: null, downTo: null, checksAfter: [], ...more },
  }) as Deployment;

test("a deployment says who had it done only where that is on record", () => {
  const by = (more: Partial<Deployment>) => deployedBy(deployment(more), named);
  assert.equal(by({ kind: "outside" }), "Who did this and on whose word isn't known.");
  assert.equal(by({ kind: "first" }), "Who put it here isn't known.");
  assert.match(by({ by: { kind: "session", session: "claude:1" } }), /^Longer queue\. No approval is on record$/);
  const authorization = { kind: "approved", request: "r", digest: "d", at: 1 } as const;
  assert.equal(by({ by: { kind: "session", session: "claude:1" }, authorization }), "Longer queue, with your approval of this exact plan");
  assert.match(by({ kind: "outside", authorization: { kind: "stated", words: "I did it by hand", at: 1 } }), /^You said later: “I did it by hand”$/);
  assert.deepEqual(
    [deploymentSays(deployment({ kind: "outside" })), deploymentSays(deployment({ kind: "restoration", state: "undone" }))].map((s) => [s.title, s.label]),
    [
      ["Moved to bbbbbbbb outside Agent Connector", "Not recorded"],
      ["Back to bbbbbbbb", "Undone"],
    ],
  );
  const checksAfter = [{ name: "The version from before starts again", ok: false, detail: "No such port." }];
  assert.deepEqual(deploymentSays(deployment({ state: "undone", checksAfter })), {
    title: "Deployed bbbbbbbb",
    label: "Undone, checks failed",
    tone: "danger",
  });
  assert.deepEqual(
    [downtime(deployment({})), downtime(deployment({ downFrom: 0, downTo: 7400 })), downtime(deployment({ kind: "outside", downFrom: 0, downTo: 3_700_000 }))],
    [null, "7 s", "at most 1 h 1 min"],
  );
  assert.deepEqual([lasted(300), lasted(61_000)], ["under a second", "1 min 1 s"]);
});

test("the way back is offered for the deployment that brought the installed version, also after another was taken back", () => {
  const of = (...all: Array<Partial<Deployment>>) => canGoBack([...all.map((d) => deployment(d)), deployment({ id: "first", kind: "first", state: "seen" })]);
  const [one, two] = [{ id: "one" }, { id: "two" }];
  const back = (of: string, more: Partial<Deployment> = {}) => ({ id: `back-${of}`, kind: "restoration", restores: of, ...more }) as const;
  assert.equal(of(), null);
  assert.equal(of(two, one), "two");
  assert.equal(of({ ...two, state: "failed" }, one), "two", "a version whose checks failed is installed");
  assert.equal(of({ ...two, state: "undone" }, one), "one", "nothing came of the second");
  assert.equal(of(back("two"), two, one), "one");
  assert.equal(of(back("one"), back("two"), two, one), null);
  assert.equal(of(back("two", { state: "undone" }), two, one), "two");
  assert.equal(of(back("two", { state: "failed" }), two, one), null, "what is installed is looked at first");
  assert.equal(of({ ...two, state: "running" }, one), null);
  assert.equal(of({ id: "hand", kind: "outside" }, two, one), null);
});

test("what a plan loses, rewrites or keeps aside is said, and that a ledger stays isn't said to lose nothing", () => {
  const row = { added: 0, changed: 0, removed: 0, again: false, ongoing: false };
  assert.deepEqual(
    lossLines([
      { ...row, what: "Sessions and usage", added: 1200, again: true },
      { ...row, what: "Turns and what they changed", added: 3, ongoing: true },
      { ...row, what: "Nothing of these" },
      { ...row, what: "Workstreams", changed: 1, removed: 2 },
    ]).map((l) => `${l.what}: ${l.says}`),
    [
      "Turns and what they changed: 3 made since, and whatever agents add until it stops",
      "Workstreams: 1 changed since, 2 deleted since would be back",
      "Sessions and usage: 1,200 made since",
    ],
  );
  assert.deepEqual(
    lossLines([{ ...row, what: "Turns", ongoing: true }]).map((l) => l.says),
    ["whatever agents add until it stops"],
    "said also where nothing has come yet",
  );
  assert.deepEqual(
    upgradeLines([
      { what: "Team runs", gone: 1, changed: 2, rows: "r", ongoing: false },
      { what: "Turns", gone: 0, changed: 1, rows: "r", ongoing: true },
    ]).map((u) => u.says),
    ["1 no longer there, 2 rewritten", "1 rewritten, and those that come until it stops"],
  );
  const body = {
    from: at("a".repeat(40)),
    to: at("b".repeat(40)),
    schema: { now: 52, after: 50 },
    packages: false,
    settings: [],
    aside: {},
  } as unknown as PlanBody;
  const lines = planSays("restoration", { ...body, mode: "code-and-data", settings: ["a.json"], aside: { "Development coordination": 1204 } }).join("\n");
  assert.match(lines, /goes back too.*\n.*from 52 to 50.*\n.*settings files go back too: a\.json.*\n.*no place for.*Development coordination \(1,204\)/);
  assert.doesNotMatch(planSays("restoration", { ...body, mode: "code" }).join(" "), /nothing is lost/);
});

test("settings are checked before they are sent, and a new check gets an id nobody has", () => {
  const check = { id: "tests", label: "Tests", command: "npm test", minutes: 5 };
  const settings = (checks: (typeof check)[]) => ({ checks, setup: null }) as unknown as DevelopmentView["settings"];
  assert.deepEqual(
    [settings([check]), settings([{ ...check, command: " " }]), settings([check, check])].map((s) => settingsProblem(s) === null),
    [true, false, false],
  );
  assert.deepEqual(
    [freshId("Web build!", new Set()), freshId("Tests", new Set(["tests", "tests-2"])), freshId("…", new Set())],
    ["web-build", "tests-3", "check"],
  );
});
