// What the Team page says of a run's autonomy (web/src/team-autonomy-view.ts; docs/team-autonomy.md): how it stands,
// what it allows, what was done under it, and the one write the form asks for. It reads the engine's view and decides
// nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ADOPTION_DISPUTES,
  AUTONOMY_ACTS,
  type AutonomyAct,
  type AutonomyPolicy,
  type AutonomyView,
  type LeaderAdoption,
  type LeaderHandoff,
  type LeadershipRequirement,
  type LeadershipView,
  REVIEWER_RULES,
  SUCCESSION_RULES,
} from "../src/api-types.ts";
import { AUTONOMY_LIMITS, autonomyFor } from "../src/team-autonomy.ts";
import {
  ALLOWED_FOR_ANOTHER,
  type AllowedFor,
  allowedForGoal,
  allowedForStands,
  allowedKept,
  AUTONOMY_FORM,
  AUTONOMY_UNREAD,
  type AutonomyReading,
  autonomyActs,
  autonomyAllows,
  autonomyKept,
  autonomyRead,
  autonomyState,
  autonomyStatus,
  autonomyTitle,
  draftOf,
  draftStays,
  firstPolicy,
  handoffLines,
  leaderAdoptions,
  leadershipSays,
  leftOut,
  policyStands,
  REVIEWER_RULE,
  successionLines,
  writeOf,
} from "../web/src/team-autonomy-view.ts";

const HOUR = 3_600_000;
const policy = (more: Partial<AutonomyPolicy> = {}): AutonomyPolicy => ({
  run: "r1",
  revision: 2,
  writtenAt: 0,
  until: 10 * HOUR,
  workers: ["codex:spare"],
  reviewers: "prefer-cross-provider",
  standby: [],
  succession: "listed",
  workstreamHandoff: null,
  endGoneClaims: true,
  replaceStopped: false,
  graceMs: 600_000,
  actsMax: 40,
  reviewRounds: 0,
  coordinatorWakes: 0,
  arbiterWakes: 0,
  adoption: false,
  withdrawnAt: null,
  ...more,
});
const view = (more: Partial<AutonomyView> = {}): AutonomyView => ({ run: "r1", policy: policy(), stands: true, why: null, actsUsed: 3, acts: [], ...more });
const time = (at: number) => `t${at / HOUR}`;
const name = (s: string) => s.toUpperCase();
const panel = readFileSync(new URL("../web/src/TeamAutonomy.tsx", import.meta.url), "utf8");

test("how it stands is one line: until when and how much is used, or why nothing is allowed", () => {
  assert.deepEqual(autonomyStatus(view(), time), { tone: "info", text: "Allowed until t10. 3 of 40 steps taken without asking." });
  const off = (why: AutonomyView["why"]) => autonomyStatus(view({ stands: false, why }), time);
  assert.deepEqual(off("none").tone, "neutral");
  assert.match(off("none").text, /Nothing is allowed without asking/);
  assert.deepEqual([off("expired").tone, off("withdrawn").tone, off("paused").tone, off("acts-used").tone], ["warning", "warning", "warning", "warning"]);
  assert.match(off("expired").text, /time you allowed has passed/);
  assert.match(off("paused").text, /until you resume it/);
  assert.deepEqual(off("run-ended"), { tone: "neutral", text: "The run has ended." });
  // A view that stands with no reason, and one with no policy at all, both read as something.
  assert.match(autonomyStatus(view({ policy: null, stands: false, why: null }), time).text, /Nothing is allowed/);
});

test("what a policy allows is said a line for each thing, and what it doesn't allow is said too", () => {
  assert.deepEqual(autonomyAllows(policy(), name), [
    "A worker that is gone can be replaced by: CODEX:SPARE. Its claim is ended first.",
    "Reviewers appointed without asking: a reviewer from another provider where there is one.",
    "If the leader is gone, the run waits for you.",
    "Two change requests in a row wait for you.",
    "A session that is there but has stopped keeps its place: after a usage limit or its provider's errors it is asked again by itself.",
    "The leader adopts no task: work under way outside the run stays outside it.",
    "A session counts as gone after 10 minutes. At most 40 steps are taken without asking.",
  ]);
  // Adoption by the leader is said with what stays the owner's: the completion, and whatever is disputed.
  assert.equal(
    autonomyAllows(policy({ adoption: true }), name)[5],
    "The leader can bring a task that is already under way into the run, as it is. You confirm its completion, and a disputed task waits for you.",
  );
  // Review rounds the leader manages are said with the owner's number, and with what follows it.
  assert.equal(
    autonomyAllows(policy({ reviewRounds: 3 }), name)[3],
    "The leader manages review rounds. After 3 in a row without progress a task is held, and the leader may ask an arbiter.",
  );
  assert.deepEqual(
    autonomyAllows(policy({ workers: [], reviewers: "off", standby: ["claude:b"], endGoneClaims: false, graceMs: 3_600_000, actsMax: 1 }), name),
    [
      "A worker that is gone isn't replaced.",
      "Reviewers appointed without asking: nobody: a task without a reviewer waits for you.",
      "If the leader is gone, leading passes to: CLAUDE:B.",
      "Two change requests in a row wait for you.",
      "A session that is there but has stopped keeps its place: after a usage limit or its provider's errors it is asked again by itself.",
      "The leader adopts no task: work under way outside the run stays outside it.",
      "A session counts as gone after 60 minutes. At most 1 steps are taken without asking.",
    ],
  );
  assert.match(autonomyAllows(policy({ replaceStopped: true }), name)[4]!, /^A worker or leader that is there but has stopped counts as gone: a usage limit/);
  // Where nobody may take a place, that it counts as gone would promise what can't happen.
  const nobody = { replaceStopped: true, workers: [], standby: [], succession: "listed" as const };
  assert.match(autonomyAllows(policy(nobody), name)[4]!, /has stopped would count as gone, but you allowed no session to take its place, so none does\.$/);
  assert.match(autonomyAllows(policy({ ...nobody, standby: ["claude:b"] }), name)[4]!, /counts as gone: a usage limit/);
  assert.match(autonomyAllows(policy({ endGoneClaims: false }), name)[0], /Not while it still holds the task\.$/);
  // Whether a session the owner didn't list may lead is said in so many words, after the listed ones or by itself.
  assert.equal(
    autonomyAllows(policy({ standby: ["claude:b"], succession: "familiar" }), name)[2],
    "If the leader is gone, leading passes to: CLAUDE:B, then to a session that knows the run's work.",
  );
  assert.equal(autonomyAllows(policy({ succession: "familiar" }), name)[2], "If the leader is gone, leading passes to a session that knows the run's work.");
  // A workstream's run is handed on only where the policy says so for it: a list of standbys alone is said to allow
  // nothing there, and where it is allowed the role and what ends with the leader's are named.
  const scoped = { workstream: "ws1", role: "lead-role", label: "Workstream leader", actions: ["propose", "offer"] };
  const listed = policy({ standby: ["claude:b"] });
  assert.equal(autonomyAllows(listed, name, scoped)[2], "If the leader is gone, the run waits for you: you haven't allowed handing this workstream's run on.");
  assert.equal(autonomyAllows(listed, name, scoped).length, 8, "nothing more of the handoff: the other lines are as for any run, and one on the coordinator");
  const terms = (endOpen: boolean, actions = ["offer", "propose"]) =>
    policy({ standby: ["claude:b"], workstreamHandoff: { role: "lead-role", actions, endOpen } });
  assert.deepEqual(autonomyAllows(terms(false), name, scoped).slice(2, 4), [
    "If the leader is gone, leading passes to: CLAUDE:B.",
    "Its successor leads this workstream as Workstream leader, and the gone leader's role for it ends. While offers or undecided reviews are open under that leader, the run waits for you instead.",
  ]);
  assert.match(autonomyAllows(terms(true), name, scoped)[3], /The offers and undecided reviews open under that leader end with it\.$/);
  // Allowed for a role that isn't the leader's now, or that has other actions since: said, and nothing passes.
  assert.match(autonomyAllows(terms(true, ["propose"]), name, scoped)[3], /role has changed since you allowed handing this run on/);
  assert.match(autonomyAllows(terms(true), name, { ...scoped, role: "another" })[3], /role has changed since/);
  // Every rule and every kind of act the engine has is worded here.
  assert.deepEqual(Object.keys(REVIEWER_RULE), [...REVIEWER_RULES]);
  for (const kind of AUTONOMY_ACTS) {
    const [line] = autonomyActs([{ seq: 1, run: "r1", revision: 1, kind, task: null, detail: {}, reason: "x", at: 0 }]);
    assert.notEqual(line.what, kind, kind);
  }
  // A run's turn limit is the owner's own, set on the run: no policy and no act is about it, and the form has no
  // field for it.
  assert.equal((AUTONOMY_ACTS as readonly string[]).includes("raise-limit"), false);
  assert.equal(autonomyAllows(policy(), name).join(" ").includes("turn limit"), false);
  assert.doesNotMatch(panel, /unit="turns"/);
});

test("what was done is listed newest first, in Agent Connector's own words, and a reader is named no session it isn't told of", () => {
  const act = (seq: number, more: Partial<AutonomyAct>): AutonomyAct => ({
    seq,
    run: "r1",
    revision: 2,
    kind: "replace-worker",
    task: null,
    detail: {},
    reason: "",
    at: seq * 10,
    ...more,
  });
  assert.deepEqual(
    autonomyActs([
      act(1, { kind: "appoint-reviewer", task: "t-b", reason: "A proposal waited for a review and the task named no reviewer." }),
      act(2, { task: "t-c", reason: "The named worker's session is gone, and the task waited for it." }),
    ]),
    [
      { seq: 2, what: "Worker replaced", at: 20, reason: "The named worker's session is gone, and the task waited for it." },
      { seq: 1, what: "Reviewer appointed", at: 10, reason: "A proposal waited for a review and the task named no reviewer." },
    ],
  );
  // Every step is the engine's own and the panel says so: there is no other author to tell apart.
  assert.match(panel, /\{a\.what\} · Agent Connector: \{a\.reason\}/);
  assert.doesNotMatch(panel, /leader's reason/i);

  // A reader that isn't told of every session (a browser): one it isn't told of is in no list of the policy and in
  // nothing an act recorded.
  const hidden = "x:desktop-only";
  const whole = view({
    policy: policy({ workers: ["codex:spare", hidden], standby: [hidden] }),
    acts: [
      act(1, { task: "t-c", detail: { from: "codex:spare", to: hidden }, reason: "fixed words" }),
      act(2, { kind: "failover", detail: { from: hidden, to: "claude:b", fromDesignation: "d1" }, reason: "fixed words" }),
      act(3, { kind: "appoint-reviewer", detail: { from: null, to: "claude:b", crossProvider: true }, reason: "fixed words" }),
    ],
  });
  const browsers = autonomyFor(whole, (s) => s !== hidden);
  assert.equal(JSON.stringify(browsers).includes("desktop-only"), false);
  assert.deepEqual([browsers.policy?.workers, browsers.policy?.standby], [["codex:spare"], []]);
  assert.deepEqual(
    browsers.acts.map((a) => a.detail),
    [
      { from: "codex:spare", to: null },
      { from: null, to: "claude:b", fromDesignation: "d1" },
      { from: null, to: "claude:b", crossProvider: true },
    ],
  );
  // The desktop owner's read is the view itself.
  assert.equal(
    autonomyFor(whole, () => true),
    whole,
  );
  // It is drawn from the shared components alone: no element of its own that takes a press or text.
  assert.doesNotMatch(panel, /<(button|input|select|textarea)\b/);
});

test("what the leader adopted is said with who, when and under which revision, and what it left waits for the owner with why", () => {
  const adoption = (more: Partial<LeaderAdoption>): LeaderAdoption => ({
    outcome: "adopted",
    task: "t-old",
    title: "Finish the old report",
    session: "claude:lead",
    revision: 2,
    at: 3 * HOUR,
    reasons: [],
    waits: false,
    ...more,
  });
  const left = adoption({
    outcome: "left",
    task: "t-other",
    title: "Somebody else's",
    at: 4 * HOUR,
    reasons: ["holder-outside", "changes-requested"],
    waits: true,
  });
  // One that was left and waits no more (it joined a run, isn't open, or the run ended) is in neither list.
  const over = adoption({ outcome: "left", task: "t-over", reasons: ["request-open"], waits: false });
  assert.deepEqual(leaderAdoptions([adoption({}), left, over], name, time), {
    adopted: [
      {
        task: "t-old",
        title: "Finish the old report",
        at: 3 * HOUR,
        says: "CLAUDE:LEAD adopted it at t3, under what you allowed as revision 2. It kept its holder and its reviews.",
      },
    ],
    waiting: [
      {
        task: "t-other",
        title: "Somebody else's",
        at: 4 * HOUR,
        says: "CLAUDE:LEAD asked to adopt it at t4. It stays where it is: its holder isn't a session this run names; a review asked for changes.",
      },
    ],
  });
  assert.deepEqual(leaderAdoptions(undefined, name, time), { adopted: [], waiting: [] });
  // A task that is gone is said by its id, and a leader this reader isn't told of by no name.
  const [gone] = leaderAdoptions([adoption({ title: null, session: null })], name, time).adopted;
  assert.deepEqual([gone?.title, gone?.says.startsWith("The run's leader adopted it")], ["t-old", true]);
  // Every reason the engine has is worded: none is shown as its code.
  for (const reason of ADOPTION_DISPUTES) {
    const [line] = leaderAdoptions([adoption({ outcome: "left", reasons: [reason], waits: true })], name, time).waiting;
    assert.equal(line?.says.endsWith(`: ${reason}.`), false, reason);
  }
  // A reader that isn't told of every session isn't told which leader it was.
  const hidden = "x:desktop-only";
  const browsers = autonomyFor(view({ adoptions: [adoption({ session: hidden }), left] }), (s) => s !== hidden);
  assert.equal(JSON.stringify(browsers).includes("desktop-only"), false);
  assert.deepEqual(
    browsers.adoptions?.map((a) => a.session),
    [null, "claude:lead"],
  );
  // The panel shows both, what waits as the one notice of its section.
  assert.match(panel, /adoptions\.waiting\.length > 0 && \(/);
  assert.match(panel, /<Notice tone="warning" live=\{false\} title="Work the leader asked to adopt waits for you">/);
  assert.match(panel, /<strong>Adopted by the leader<\/strong>/);
});

test("what a list leaves out is said with its number, and reads right when it is one", () => {
  assert.equal(leftOut(1, "earlier step", "earlier steps", "in the project's report"), "1 earlier step is in the project's report.");
  assert.equal(leftOut(4, "earlier step", "earlier steps", "in the project's report"), "4 earlier steps are in the project's report.");
  assert.equal(leftOut(1, "more", "more", "in the project's report"), "1 more is in the project's report.");
  assert.equal(leftOut(2, "more", "more", "in the project's report"), "2 more are in the project's report.");
  assert.equal(leftOut(1, "earlier one", "earlier ones", "among the run's tasks"), "1 earlier one is among the run's tasks.");
  // Each of the panel's three lists says what it leaves out this way, and none writes "are" after a number of its own.
  assert.equal(panel.match(/<CardHelp>\{leftOut\(/g)?.length, 3);
  assert.doesNotMatch(panel, /ACTS_SHOWN\} [a-z ]+ are /);
});

test("choices that weren't saved stay over a plain re-read, and never over a change of the policy, of whether it stands, or of the role a handoff would give", () => {
  const scoped = { workstream: "ws1", role: "lead-role", label: "Workstream leader", actions: ["propose", "offer"] };
  const before = view({ scoped });
  assert.equal(draftStays(before, view({ scoped: { ...scoped, actions: ["offer", "propose"] }, actsUsed: 4 })), true, "the same role, and one more step taken");
  assert.equal(draftStays(view(), view()), true, "a run of no workstream");
  for (const [after, says] of [
    [view({ scoped, policy: policy({ revision: 3 }) }), "another revision"],
    [view({ scoped, policy: null }), "no policy"],
    [view({ scoped, stands: false, why: "paused" }), "it no longer stands"],
    [view({ scoped: { ...scoped, role: "another" } }), "another role"],
    [view({ scoped: { ...scoped, actions: ["propose", "offer", "assign"] } }), "a wider role"],
    [view({ scoped: { ...scoped, actions: ["propose"] } }), "a narrower role"],
    [view(), "no role to hand on"],
  ] as const)
    assert.equal(draftStays(before, after), false, says);
  assert.equal(draftStays(undefined, view({ scoped })), false, "nothing was read before");
  assert.match(panel, /if \(changed \|\| !draftStays\(view, next\)\) setDraft\(undefined\);/);
});

test("a handoff that waits is said with who is gone and what each session passed over lacks, and a reader is named no session it isn't told of", () => {
  const lacks = (id: LeadershipRequirement["id"], says: string): LeadershipRequirement => ({ id, state: "missing", says });
  const handoff = (more: Partial<LeaderHandoff> = {}): LeaderHandoff => ({
    leader: "claude:a",
    since: 2 * HOUR,
    readAt: 3 * HOUR,
    state: "no-successor",
    passedOver: [
      { session: "claude:b", listed: true, lacks: [lacks("apart", "It reviews this run's work.")] },
      { session: "codex:spare", listed: false, lacks: [lacks("identity", "Its calls are identified only by what they say of themselves.")] },
      { session: "codex:c", listed: true, lacks: [] },
    ],
    fresh: "not-authorized",
    ...more,
  });
  assert.deepEqual(handoffLines(handoff({ state: "grace", passedOver: [] }), name, time), {
    title: "CLAUDE:A leads and has been gone since t2.",
    lines: ["Nobody is named in its place before the time you set has passed."],
  });
  assert.deepEqual(handoffLines(handoff(), name, time), {
    title: "CLAUDE:A leads and has been gone since t2. Nobody could be named in its place: the run waits for you.",
    lines: [
      "CLAUDE:B: It reviews this run's work.",
      "CODEX:SPARE (knows the work): Its calls are identified only by what they say of themselves.",
      "CODEX:C: Naming it was refused, as it would be if you named it now.",
      "Agent Connector doesn't create a session to lead. Name a leader yourself, or wait for this one to return.",
    ],
  });
  // A workstream's run that is held whoever would be named says why, and lists nobody: nobody was considered.
  assert.deepEqual(handoffLines(handoff({ passedOver: [], held: "open-work" }), name, time), {
    title: "CLAUDE:A leads and has been gone since t2. The run waits for you.",
    lines: ["Offers or undecided reviews are open under it. Handing the run on would end them, and you didn't allow that."],
  });
  assert.match(handoffLines(handoff({ passedOver: [], held: "role-changed" }), name, time).lines[0], /isn't the one you allowed handing this run on for/);
  // A reader that isn't told of a session passed over isn't told of it here. One that isn't told of the leader that
  // is gone isn't told of the handoff at all.
  const whole = view({ handoff: handoff() });
  assert.equal(
    autonomyFor(whole, () => true),
    whole,
  );
  const part = autonomyFor(whole, (s) => s !== "codex:spare");
  assert.deepEqual(
    part.handoff?.passedOver.map((p) => p.session),
    ["claude:b", "codex:c"],
  );
  assert.equal(JSON.stringify(part).includes("codex:spare"), false);
  const none = autonomyFor(whole, (s) => s !== "claude:a");
  assert.deepEqual(["handoff" in none, JSON.stringify(none).includes("claude:a")], [false, false]);
  // The panel says it where the owner reads what is allowed, from the shared notice.
  assert.match(panel, /<Notice tone=\{view\.handoff\?\.state === "grace" \? "info" : "warning"\} title=\{waits\.title\}>/);
});

test("how what is allowed stands has one word for each state, and what the owner took back is never the word for a pause or a limit", () => {
  const said = (why: AutonomyView["why"] | undefined) => autonomyState(why)?.label;
  assert.deepEqual(([null, "none", "paused", "acts-used", "expired", "withdrawn", "run-ended"] as const).map(said), [
    "Allowed",
    "Off",
    "Paused",
    "Used up",
    "Time passed",
    "Withdrawn",
    "Run ended",
  ]);
  assert.equal(said(undefined), undefined, "an engine that doesn't say is not said to be off");
});

test("what was read of a policy is marked once a read after it failed, with its time, and the mark goes with the next answer", () => {
  const title = (r: AutonomyReading) => autonomyTitle(autonomyState(r.view?.why), r);
  // Nothing was read yet: a failure has nothing to mark.
  let reading = autonomyRead(AUTONOMY_UNREAD, null);
  assert.deepEqual([title(reading), autonomyKept(reading, time)], ["Not read yet", null]);
  reading = autonomyRead(reading, { view: view(), at: 2 * HOUR });
  assert.deepEqual([title(reading), autonomyKept(reading, time)], ["Allowed", null]);
  reading = autonomyRead(reading, null);
  assert.equal(title(reading), "Allowed · not updated");
  assert.match(autonomyKept(reading, time) ?? "", /read at t2 and may no longer be so/);
  // It fails again: still as of when it was read.
  assert.match(autonomyKept(autonomyRead(reading, null), time) ?? "", /read at t2/);
  reading = autonomyRead(reading, { view: view({ stands: false, why: "withdrawn" }), at: 3 * HOUR });
  assert.deepEqual([title(reading), autonomyKept(reading, time)], ["Withdrawn", null]);
  // The panel marks a read by itself that failed, shows both, and asks again until one is answered.
  assert.match(panel, /if \(!next\) setReading\(\(last\) => autonomyRead\(last, null\)\)/);
  assert.match(panel, /meta=\{autonomyTitle\(state, reading\)\}/);
  assert.match(panel, /unread \? askAgain\(/);
});

test("whom a run would pass to is said in the engine's order with what each lacks, and a reader is named no session it isn't told of", () => {
  const order = [
    {
      session: "claude:b",
      listed: true,
      presence: "here" as const,
      lacks: [{ id: "apart" as const, state: "missing" as const, says: "It reviews this run's work." }],
    },
    { session: "codex:spare", listed: true, presence: "here" as const, lacks: [] },
    { session: "codex:c", listed: false, presence: "gone" as const, lacks: [] },
  ];
  const whole = view({
    leads: { session: "claude:a", designation: "d1", presence: "gone", readAt: HOUR },
    succession: { readAt: HOUR, off: null, held: null, order },
  });
  assert.deepEqual(successionLines(whole, name), [
    "CLAUDE:B: It reviews this run's work.",
    "CODEX:SPARE: could lead now.",
    "CODEX:C (knows the work): It is closed now.",
  ]);
  assert.equal(successionLines(view(), name), null);
  assert.equal(
    autonomyFor(whole, () => true),
    whole,
  );
  const part = autonomyFor(whole, (s) => s !== "codex:c");
  assert.deepEqual([part.leads?.session, part.succession?.order.map((c) => c.session)], ["claude:a", ["claude:b", "codex:spare"]]);
  assert.equal(JSON.stringify(part).includes("codex:c"), false);
  // Who leads is left out where it can't be told, and never said to be nobody.
  const none = autonomyFor(whole, (s) => s !== "claude:a");
  assert.deepEqual(["leads" in none, JSON.stringify(none).includes("claude:a")], [false, false]);
});

test("under a choice of who leads, what the session lacks and who could instead is said in the engine's words, and nothing of one that can lead", () => {
  const requirement = (id: LeadershipRequirement["id"], state: LeadershipRequirement["state"], says = ""): LeadershipRequirement => ({ id, state, says });
  const reading = (requirements: LeadershipRequirement[], alternatives: LeadershipView["alternatives"] = []): LeadershipView => ({
    project: "p",
    scope: null,
    run: "r1",
    asked: { session: "codex:w", eligible: requirements.every((r) => r.state === "met"), requirements },
    alternatives,
  });
  assert.equal(leadershipSays(reading([requirement("open", "met"), requirement("tools", "met")]), name), null);
  assert.equal(leadershipSays({ ...reading([]), asked: null }, name), null);
  const others = [
    { session: "claude:b", title: "B", familiar: true },
    { session: "claude:c", title: null, familiar: false },
  ];
  // Something is missing: a warning, with every missing thing and who could lead now.
  assert.deepEqual(
    leadershipSays(
      reading(
        [requirement("open", "met"), requirement("identity", "missing", "Its calls aren't identified."), requirement("tools", "unknown", "Not told.")],
        others,
      ),
      name,
    ),
    { tone: "warning", text: "CODEX:W couldn't lead this now. Its calls aren't identified. Could lead now: CLAUDE:B (knows the work), CLAUDE:C." },
  );
  // Nothing is missing, and something can't be told: a note, since the owner may name it and it is checked then.
  assert.deepEqual(leadershipSays(reading([requirement("identity", "unknown", "It hasn't called lately.")]), name), {
    tone: "info",
    text: "Agent Connector can't tell whether CODEX:W could lead this now. It hasn't called lately. No other session in this project could lead now.",
  });
  // The page asks for the session about to be named, in the run or the part of the project it would lead, and for
  // each standby the form would send. It is shown from the shared field message, and takes no press.
  const page = readFileSync(new URL("../web/src/TeamPage.tsx", import.meta.url), "utf8");
  assert.match(page, /of=\{runOpen\(data\) && data\.run \? \{ run: data\.run\.id \} : \{ project: data\.project, scope: lane \}\}/);
  assert.match(panel, /form\.standby\.map\(\(s\) => \(\s*<CanLead key=\{`can:\$\{s\}`\} of=\{\{ run: run\.id \}\} session=\{s\} nameOf=\{nameOf\} \/>/);
  assert.match(panel, /return said && <FieldMessage tone=\{said\.tone\}>\{said\.text\}<\/FieldMessage>;/);
});

test("waking an arbiter is off until the owner ticks it, only with review rounds the leader manages, within the engine's own limits", () => {
  const sent = (draft: ReturnType<typeof draftOf>) => {
    const write = writeOf(draft, { id: "r1" }, 2, true);
    return "body" in write ? write.body.arbiterWakes : write.error;
  };
  assert.deepEqual({ ...AUTONOMY_FORM.arbiterWakes }, { ...AUTONOMY_LIMITS.arbiterWakes });
  assert.deepEqual([draftOf(null, 0).wakeArbiter, draftOf(policy(), 0).wakeArbiter, sent(draftOf(policy(), 0))], [false, false, 0]);
  // What stands is shown and sent back as it is. Without the leader's rounds nobody asks an arbiter, and off is sent.
  const on = draftOf(policy({ reviewRounds: 2, arbiterWakes: 4 }), 0);
  assert.deepEqual([on.wakeArbiter, on.arbiterWakes, sent({ ...on, acts: "12" })], [true, "4", 4]);
  assert.deepEqual([sent({ ...on, wakeArbiter: false }), sent({ ...on, leaderRounds: false })], [0, 0]);
  for (const arbiterWakes of ["", "0", "21", "1.5"]) assert.match(String(sent({ ...on, arbiterWakes })), /1 to 20 wake-ups of an arbiter/);
  assert.equal(draftOf(policy({ reviewRounds: 2, arbiterWakes: 4, withdrawnAt: 5 }), 0).wakeArbiter, false);
  const says = (more: Partial<AutonomyPolicy>) => autonomyAllows(policy(more), name).join(" ");
  assert.match(says({ reviewRounds: 2, arbiterWakes: 4 }), /arbiter the leader asks is woken for it: at most 4 times, each for one of this run's turns/);
  assert.match(says({ reviewRounds: 2 }), /isn't woken for it/);
  assert.doesNotMatch(says({ arbiterWakes: 4 }), /arbiter/);
  // The tick is the panel's own, shown with the leader's rounds and in no other case.
  assert.match(panel, /\{form\.leaderRounds && \(\s*<Checkbox\s+label="Wake an arbiter the leader asks"/);
  assert.match(panel, /\{form\.leaderRounds && form\.wakeArbiter && \(\s*<NumberField\s+label="Wake arbiters, at most"/);
});

test("waking the coordinator is off until the owner ticks it, for a workstream's run alone, within the engine's own limits", () => {
  const scoped = { workstream: "w1", role: "team-leader", label: "Team leader", actions: ["offer", "propose"] };
  const sent = (draft: ReturnType<typeof draftOf>) => {
    const write = writeOf(draft, { id: "r1" }, 2, true, scoped);
    return "body" in write ? write.body.coordinatorWakes : write.error;
  };
  assert.deepEqual({ ...AUTONOMY_FORM.wakes }, { ...AUTONOMY_LIMITS.coordinatorWakes });
  assert.deepEqual([draftOf(null, 0).wakeCoordinator, draftOf(policy(), 0, scoped).wakeCoordinator, sent(draftOf(policy(), 0, scoped))], [false, false, 0]);
  // What stands is shown and sent back as it is, so changing something else changes nothing here.
  const on = draftOf(policy({ coordinatorWakes: 3 }), 0, scoped);
  assert.deepEqual([on.wakeCoordinator, on.wakes, sent({ ...on, acts: "12" })], [true, "3", 3]);
  assert.equal(sent({ ...on, wakeCoordinator: false }), 0);
  // A project that runs one run at a time has no coordinator: the form offers it nothing, and sends off.
  const single = writeOf(on, { id: "r1" }, 2, true);
  assert.equal("body" in single && single.body.coordinatorWakes, 0);
  for (const wakes of ["", "0", "21", "1.5"]) assert.match(String(sent({ ...on, wakes })), /1 to 20 wake-ups of the coordinator/);
  // One withdrawn or over is offered back as nothing.
  assert.equal(draftOf(policy({ coordinatorWakes: 3, withdrawnAt: 5 }), 0, scoped).wakeCoordinator, false);
  // What stands says who pays, and that it is off where it is.
  assert.match(autonomyAllows(policy({ coordinatorWakes: 3 }), name, scoped).join(" "), /at most 3 times, each for one of this run's turns/);
  assert.match(autonomyAllows(policy(), name, scoped).join(" "), /isn't woken for this run/);
  assert.doesNotMatch(autonomyAllows(policy({ coordinatorWakes: 3 }), name).join(" "), /coordinator/);
});

test("the form opens on what stands, and asks for one write the engine's own limits allow", () => {
  const nothing = {
    hours: "10",
    reviewers: "off",
    workers: [],
    standby: [],
    familiar: false,
    handOn: false,
    endOpen: false,
    endGoneClaims: false,
    replaceStopped: false,
    grace: "10",
    acts: "40",
    leaderRounds: false,
    rounds: "2",
    wakeArbiter: false,
    arbiterWakes: "3",
    wakeCoordinator: false,
    wakes: "5",
    adoption: false,
  };
  assert.deepEqual(draftOf(null, 0), nothing);
  // What stands is what the form shows, with both of its limits. Its hours are empty: the end it has is kept.
  assert.deepEqual(draftOf(policy(), 7.5 * HOUR), {
    hours: "",
    reviewers: "prefer-cross-provider",
    workers: ["codex:spare"],
    standby: [],
    familiar: false,
    handOn: false,
    endOpen: false,
    endGoneClaims: true,
    replaceStopped: false,
    grace: "10",
    acts: "40",
    leaderRounds: false,
    rounds: "2",
    wakeArbiter: false,
    arbiterWakes: "3",
    wakeCoordinator: false,
    wakes: "5",
    adoption: false,
  });
  // Replacing a session that is there is never ticked by default, and opens as it stands.
  assert.equal(draftOf(policy({ replaceStopped: true }), 0).replaceStopped, true);
  // Adoption by the leader is never ticked by default, opens as it stands, and is always sent: left out, it is off.
  assert.equal(draftOf(policy({ adoption: true }), 0).adoption, true);
  const adopting = writeOf({ ...draftOf(policy(), 0), adoption: true }, { id: "r1" }, 2, true);
  assert.equal("body" in adopting && adopting.body.adoption, true);
  assert.match(panel, /checked=\{form\.adoption\}/);
  // Review rounds the leader manages open as they stand, and are sent as the owner's number: off is always 0.
  assert.deepEqual([draftOf(policy({ reviewRounds: 4 }), 0).leaderRounds, draftOf(policy({ reviewRounds: 4 }), 0).rounds], [true, "4"]);
  const managed = writeOf({ ...draftOf(policy({ reviewRounds: 4 }), 0), reviewers: "any" }, { id: "r1" }, 2, true);
  assert.equal("body" in managed && managed.body.reviewRounds, 4);
  const unmanaged = writeOf({ ...draftOf(policy({ reviewRounds: 4 }), 0), leaderRounds: false }, { id: "r1" }, 2, true);
  assert.equal("body" in unmanaged && unmanaged.body.reviewRounds, 0);
  const tooMany = writeOf({ ...draftOf(policy(), 0), leaderRounds: true, rounds: "6" }, { id: "r1" }, 2, true);
  assert.match("error" in tooMany ? tooMany.error : "", /2 to 5 review rounds/);
  assert.equal("error" in tooMany ? tooMany.field : "", "rounds", "said at its own field");
  assert.deepEqual({ ...AUTONOMY_FORM.rounds }, { ...AUTONOMY_LIMITS.reviewRounds });
  // One the owner withdrew, or whose time passed, is offered back as nothing: none of what it allowed is chosen again.
  assert.deepEqual(draftOf(policy({ withdrawnAt: 5 }), 0), nothing);
  assert.deepEqual(draftOf(policy({ standby: ["claude:b"] }), 10 * HOUR), nothing);
  // Changing one thing changes nothing else: one step allowed with an hour's grace stays that when the reviewers change.
  const narrow = policy({ graceMs: 3_600_000, actsMax: 1 });
  const changed = writeOf({ ...draftOf(narrow, 0), reviewers: "any" }, { id: "r1" }, 2, true);
  assert.deepEqual("body" in changed && [changed.body.graceMinutes, changed.body.actsMax, changed.body.reviewers], [60, 1, "any"]);

  const run = { id: "r1" };
  const draft = draftOf(policy(), 0);
  assert.deepEqual(writeOf(draft, run, 2, policyStands(policy(), 0)), {
    body: {
      action: "set",
      run: "r1",
      revision: 2,
      // What the form was opened over stood: the engine refuses the write once that is no longer so.
      standing: true,
      // No hours asked for: the end stays where it is, however late the form is saved.
      minutes: null,
      workers: ["codex:spare"],
      reviewers: "prefer-cross-provider",
      standby: [],
      succession: "listed",
      workstreamHandoff: null,
      endGoneClaims: true,
      replaceStopped: false,
      graceMinutes: 10,
      actsMax: 40,
      reviewRounds: 0,
      coordinatorWakes: 0,
      arbiterWakes: 0,
      adoption: false,
    },
  });
  // Handing a workstream's run on is never ticked by default, and is sent only for the role the form named. Over a
  // policy that allows it for the role the leader holds now it opens ticked, so a change to anything else keeps it.
  // Allowed for another role, or for a role that has other actions since, it opens unticked: saving anything else
  // never allows it for a role the owner wasn't shown. Without a workstream's run nothing of it is ever sent.
  const scoped = { workstream: "ws1", role: "lead-role", label: "Workstream leader", actions: ["propose", "offer"] };
  const allowed = policy({ standby: ["claude:b"], workstreamHandoff: { role: "lead-role", actions: ["offer", "propose"], endOpen: true } });
  const over = draftOf(allowed, 0, scoped);
  assert.deepEqual([over.handOn, over.endOpen], [true, true]);
  const again = writeOf({ ...over, reviewers: "any" }, run, 2, true, scoped);
  assert.deepEqual("body" in again && again.body.workstreamHandoff, { role: "lead-role", endOpen: true });
  const off = writeOf({ ...over, handOn: false }, run, 2, true, scoped);
  assert.equal("body" in off && off.body.workstreamHandoff, null);
  for (const other of [
    { ...scoped, role: "another" },
    { ...scoped, actions: ["propose"] },
  ])
    assert.deepEqual([draftOf(allowed, 0, other).handOn, draftOf(allowed, 0, other).endOpen], [false, false]);
  assert.deepEqual([draftOf(allowed, 0).handOn, draftOf(policy({ standby: ["claude:b"] }), 0, scoped).handOn], [false, false]);
  const whole = writeOf({ ...over, handOn: true }, run, 2, true);
  assert.equal("body" in whole && whole.body.workstreamHandoff, null);
  // The two ticks are the panel's own, shown only for a workstream's run, with the role and what ends named.
  assert.match(panel, /\{scoped && \(\s*<>\s*<Checkbox\s+label="This workstream's run may be handed on"/);
  assert.match(
    panel,
    /is given the role \$\{scoped\.label\} for this workstream \(\$\{scoped\.actions\.join\(", "\)\}\), and the gone leader's role for it ends/,
  );
  assert.match(panel, /label="Also when the leader has open offers or undecided reviews"[\s\S]{0,200}disabled=\{!form\.handOn\}/);
  // Whether a session that knows the work may lead is shown as the policy has it and always sent as the form shows
  // it: a change to anything else neither sets it nor drops it.
  const knows = draftOf(policy({ succession: "familiar" }), 0);
  const kept = writeOf({ ...knows, reviewers: "any" }, run, 2, true);
  assert.deepEqual([knows.familiar, "body" in kept && kept.body.succession], [true, "familiar"]);
  const unticked = writeOf({ ...knows, familiar: false }, run, 2, true);
  assert.equal("body" in unticked && unticked.body.succession, "listed");
  assert.deepEqual([...SUCCESSION_RULES], ["listed", "familiar"]);
  // Hours the owner typed are a new end, counted from the save.
  const renewed = writeOf({ ...draft, hours: "3" }, run, 2, true);
  assert.equal("body" in renewed && renewed.body.minutes, 180);
  // Nothing but the time: every other thing stays off.
  assert.deepEqual(writeOf(draftOf(null, 0), run, 0), {
    body: {
      action: "set",
      run: "r1",
      revision: 0,
      standing: false,
      minutes: 600,
      workers: [],
      reviewers: "off",
      standby: [],
      succession: "listed",
      workstreamHandoff: null,
      endGoneClaims: false,
      replaceStopped: false,
      graceMinutes: 10,
      actsMax: 40,
      reviewRounds: 0,
      coordinatorWakes: 0,
      arbiterWakes: 0,
      adoption: false,
    },
  });
  // With nothing standing there is no end to keep: empty hours are asked for, never sent.
  const unsaid = writeOf({ ...draftOf(null, 0), hours: "" }, run, 0, false);
  assert.match("error" in unsaid ? unsaid.error : "", /1 to 24 whole hours/);
  const refused = (change: Partial<typeof draft>) => {
    const w = writeOf({ ...draft, ...change }, run, 2, true);
    return "error" in w ? w.error : null;
  };
  assert.match(refused({ hours: "0" }) ?? "", /1 to 24 whole hours/);
  assert.match(refused({ hours: "2.5" }) ?? "", /whole hours/);
  assert.match(refused({ hours: "25" }) ?? "", /whole hours/);
  assert.match(refused({ standby: ["a:1", "a:2", "a:3", "a:4", "a:5"] }) ?? "", /At most 4/);
  // A limit left empty is never sent as the engine's default: the form says what is missing.
  assert.match(refused({ grace: "" }) ?? "", /1 to 60 whole minutes/);
  assert.match(refused({ grace: "61" }) ?? "", /whole minutes/);
  assert.match(refused({ acts: "" }) ?? "", /1 to 200 steps/);
  assert.match(refused({ acts: "0" }) ?? "", /steps without asking/);
  // Ending a claim is asked only with someone to take the task.
  const alone = writeOf({ ...draft, workers: [], endGoneClaims: true }, run, 2, true);
  assert.equal("body" in alone && alone.body.endGoneClaims, false);
  // Given with the goal, the same policy without what names a run: the engine's own shape for a first policy.
  const first = writeOf(draftOf(null, 0), run, 0);
  assert.deepEqual("body" in first && Object.keys(firstPolicy(first.body)), [
    "minutes",
    "workers",
    "reviewers",
    "standby",
    "succession",
    "workstreamHandoff",
    "endGoneClaims",
    "replaceStopped",
    "graceMinutes",
    "actsMax",
    "reviewRounds",
    "coordinatorWakes",
    "arbiterWakes",
    "adoption",
  ]);
  // A run that doesn't exist yet has no leader whose role could be named: nothing of handing it on goes with a start.
  assert.equal("body" in first && firstPolicy(first.body).workstreamHandoff, null);
  // The form's limits are the engine's.
  assert.deepEqual(
    [AUTONOMY_FORM.hours.max * 60, AUTONOMY_FORM.workers, AUTONOMY_FORM.standby],
    [AUTONOMY_LIMITS.minutes.max, AUTONOMY_LIMITS.workers, AUTONOMY_LIMITS.standby],
  );
  assert.deepEqual({ ...AUTONOMY_FORM.grace }, { ...AUTONOMY_LIMITS.grace });
  assert.deepEqual({ ...AUTONOMY_FORM.acts }, { min: 1, ...AUTONOMY_LIMITS.acts });
  // The panel offers every session the form would send, listed on the page or not, and shows both limits.
  assert.match(panel, /\[\.\.\.sessions, \.\.\.form\[list\]\.filter\(\(s\) => !sessions\.includes\(s\)\)\]/);
  assert.match(panel, /value=\{form\.grace\}/);
  assert.match(panel, /value=\{form\.acts\}/);
  // And it says, over a policy that stands, that empty hours keep its end.
  assert.match(panel, /Leave empty to keep the end at/);
  assert.ok(AUTONOMY_FORM.hours.min * 60 >= AUTONOMY_LIMITS.minutes.min);
});

test("what the start form allows is for one goal and one leader", () => {
  const allowed = { goal: "Make search faster.", leader: "claude:lead" };
  assert.equal(allowedForStands(allowed, "Make search faster.", "claude:lead"), true);
  // Another goal in its place, or another leader: nothing prepared for one run starts with another.
  assert.equal(allowedForStands(allowed, "Bill for x.", "claude:lead"), false);
  assert.equal(allowedForStands(allowed, "Make search faster.", "codex:lead"), false);
  assert.equal(allowedForStands(undefined, "Make search faster.", "claude:lead"), false);
  // The start form reads it that way, carries the owner's own edit of the goal along, and says when it no longer holds.
  const page = readFileSync(new URL("../web/src/TeamPage.tsx", import.meta.url), "utf8");
  assert.match(page, /const unattended = allowedForStands\(allowedFor, goal, pick\.value\);/);
  assert.match(page, /if \(unattended\) setAllowedFor\(allowedForGoal\(e\.target\.value, pick\.value\)\);/);
  assert.match(page, /\{allowedFor && !unattended && !!goal\.trim\(\) && \(/);

  // An emptied goal ends it. The owner allowed it for one goal, cleared the field, put the form away, came back
  // and wrote another goal for the same leader: nothing is carried into that one, keystroke by keystroke or at all.
  let kept: ReturnType<typeof allowedForGoal> = allowedForGoal("Make search faster.", "claude:lead");
  let goal = "Make search faster.";
  const type = (next: string) => {
    // As the form's own goal field does it.
    if (allowedForStands(kept, goal, "claude:lead")) kept = allowedForGoal(next, "claude:lead");
    goal = next;
  };
  type("Make search faster");
  assert.equal(allowedForStands(kept, goal, "claude:lead"), true, "the owner's own edit keeps it");
  type("");
  assert.deepEqual([kept, allowedForStands(kept, goal, "claude:lead")], [undefined, false]);
  for (const next of ["D", "De", "Delete the old index."]) type(next);
  assert.deepEqual([kept, allowedForStands(kept, goal, "claude:lead")], [undefined, false]);
  // What no longer stands is forgotten, not only left unused. Allowed for a goal and a leader, then another leader is
  // chosen, the goal is cleared, the first leader is chosen again and the first goal written again: nothing comes back
  // without another tick. The form forgets through `allowedKept` each time it has another goal or leader.
  assert.match(page, /const allowedNow = allowedKept\(allowedFor, goal, pick\.value\);/);
  assert.match(page, /if \(allowedNow\?\.goal !== allowedFor\?\.goal \|\| allowedNow\?\.leader !== allowedFor\?\.leader\) setAllowedFor\(allowedNow\);/);
  let saved: AllowedFor | undefined = { goal: "Make search faster.", leader: "claude:lead" };
  const form = (text: string, leader: string) => {
    saved = allowedKept(saved, text, leader);
    return allowedForStands(saved, text, leader);
  };
  assert.equal(form("Make search faster.", "claude:lead"), true);
  assert.equal(form("Make search faster.", "codex:lead"), false, "another leader");
  assert.deepEqual(saved, ALLOWED_FOR_ANOTHER, "kept only so the form can say it was for another");
  assert.equal(form("", "codex:lead"), false);
  assert.equal(saved, undefined, "with no goal nothing is kept at all");
  assert.equal(form("", "claude:lead"), false);
  assert.equal(form("Make search faster.", "claude:lead"), false, "the first leader and the first goal again");
  // The same with the goal never cleared: another leader and back.
  saved = { goal: "Make search faster.", leader: "claude:lead" };
  form("Make search faster.", "codex:lead");
  assert.equal(form("Make search faster.", "claude:lead"), false);
  // And with another goal put in its place and the first one put back.
  saved = { goal: "Make search faster.", leader: "claude:lead" };
  form("Bill for x.", "claude:lead");
  assert.equal(form("Make search faster.", "claude:lead"), false);
  // Nor can it be ticked for no goal and then filled in: the box is off until there is a goal.
  assert.equal(allowedForGoal("  ", "claude:lead"), undefined);
  assert.equal(allowedForStands({ goal: "", leader: "claude:lead" }, "", "claude:lead"), false);
  assert.match(
    page,
    /disabled=\{busy \|\| !goal\.trim\(\)\}\s+onChange=\{\(e\) => setAllowedFor\(e\.target\.checked \? allowedForGoal\(goal, pick\.value\) : undefined\)\}/,
  );
});
