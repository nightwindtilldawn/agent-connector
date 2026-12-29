// What the second independent review of the Team room found (docs/team.md, "The Team room"), each played as it was
// reproduced there: a line that differs from the owner's message by its indentation (B1), a leader changed and a read
// that wasn't answered (B2), a press on the leader's menu held while the run was replaced (B3), two sessions with one
// long title (B4), a workstream that couldn't be created (B5), and a message whose answer was lost (B6). Each test goes
// through the rule the page itself asks: what is in the feed, who a message goes to and whether it is sent, what a
// press on a control stands for, what the store records. What is drawn of them is in test/team-page-render.test.ts,
// and the same steps are pressed in a window by experiments/team-page/room.cjs.
//
// What is new since that review is loaded where it is used, so this file loads on the sources that were reviewed and
// each test fails there by itself: for what it asserts where the rule existed and was wrong (B1, B3, B4, B6), and for
// the rule's absence where the page had none to ask (B2's whenCurrent and outgoing, B5's makeStream).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamAction, TeamEntry, TeamPageData } from "../web/src/team-contract.ts";
import { feed, leaderOptions, NO_FILTER, readSent, recipient, roster, type SentMessage, sendAgain, sentNote } from "../web/src/team-room.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { oneAtATime, type Sending } from "../web/src/team-sending.ts";
import { sentStore } from "../web/src/team-sent.ts";
import { unsaved } from "../web/src/team-unsaved.ts";
import { pressStep } from "../web/src/ui/press-state.ts";

const LEAD = "claude:sample-lead";
/** A message as the room sends it: to a session, as the leader of project p1 outside a run. */
const written = (session: string, text: string) => ({ session, text, leading: { project: "p1", run: null } });
const DOCS = "claude:sample-docs";
const ROOM = "../web/src/team-room.ts";

function storage() {
  const kept = new Map<string, string>();
  return { kept, getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
}
/** A browser's storage of its own, as the store is given it. */
const memory = () => {
  const own = storage();
  return () => own;
};
const withLines = (lines: TeamEntry[], data = teamSample("run")): TeamPageData => ({
  ...data,
  conversation: [...data.conversation, ...lines].sort((a, b) => a.at - b.at),
});
const said = (id: string, at: number, text: string, session = LEAD): TeamEntry => ({ kind: "to-leader", id, at, text, session });

test("B1: a line is the owner's only when it is exactly what was sent, and the feed shows what was sent", async () => {
  const { sameText } = await import(ROOM);
  const data = teamSample("run");
  const end = data.conversation.at(-1)!.at;
  // The owner sent this, and the engine said it went in.
  const mine = "if ready:\n    prepare()\n    publish()";
  const sent: SentMessage = { id: "m1", session: LEAD, text: mine, at: end + 100, state: "started" };
  // Before it arrived, another message came into the same conversation: the same words, and publishing no longer
  // depends on anything.
  const other = "if ready:\n    prepare()\npublish()";
  const lines = withLines([said("other", end + 150, other), said("own", end + 200, mine)]);
  const shown = feed(lines, NO_FILTER, [sent]).slice(-2);
  assert.deepEqual(
    shown.map((i) => [i.id, i.kind, i.kind === "owner" || i.kind === "note" ? i.text : null]),
    [
      ["other", "note", other],
      ["own", "owner", mine],
    ],
    "the other message is nobody's in particular, and the owner's own line is the owner's",
  );
  // Alone, the other message is never the owner's: the delivered message stands beside it, as it was sent.
  const alone = feed(withLines([said("other", end + 150, other)]), NO_FILTER, [sent]).slice(-2);
  assert.deepEqual(
    alone.map((i) => [i.id, i.kind, i.kind === "owner" || i.kind === "note" ? i.text : null]),
    [
      ["sent:m1", "owner", mine],
      ["other", "note", other],
    ],
  );

  // What is the same text: only how a line's end is written, and line ends after the last character.
  assert.equal(sameText(mine, "if ready:\r\n    prepare()\r\n    publish()\r\n"), true, "CR LF for LF, and a line end after the last line");
  assert.equal(sameText(mine, `${mine}\n\n`), true);
  assert.equal(sameText("one\rtwo", "one\ntwo"), true, "CR alone for LF");
  // And what isn't: every other character counts.
  for (const [what, line] of [
    ["an indentation taken away", other],
    ["a tab for the spaces", "if ready:\n\tprepare()\n\tpublish()"],
    ["two spaces for one", "if  ready:\n    prepare()\n    publish()"],
    ["a space before it", ` ${mine}`],
    ["a space at a line's end", "if ready: \n    prepare()\n    publish()"],
    ["a blank line more", "if ready:\n\n    prepare()\n    publish()"],
    ["a line end before it", `\n${mine}`],
    ["a space after it", `${mine} `],
  ] as const) {
    assert.equal(sameText(mine, line), false, what);
    const drawn = feed(withLines([said("w", end + 150, line)]), NO_FILTER, [sent]).find((i) => i.id === "w");
    assert.equal(drawn?.kind, "note", `${what}: the line isn't shown as the owner's`);
  }
  // A line that is the owner's is shown as the owner sent it, not as a client wrote it down.
  const recorded = feed(withLines([said("w", end + 150, "if ready:\r\n    prepare()\r\n    publish()\r\n")]), NO_FILTER, [sent]).at(-1);
  assert.ok(recorded?.kind === "owner" && recorded.id === "w" && recorded.text === mine && recorded.sent?.id === "m1");
});

test("B2: once the page changed who leads and its next read wasn't answered, nothing goes to the leader it still shows, and nothing else is changed", async () => {
  const { CURRENT, currencyStep, freshOf, outgoing, STALE_WHY, READING_WHY, NOT_CURRENT } = await import(ROOM);
  const { whenCurrent } = await import("../web/src/team-sending.ts");
  // The page shows the leader it read. The owner has it open and chooses another from the header.
  const data = teamSample("run");
  let currency = CURRENT;
  const tell = (event: Parameters<typeof currencyStep>[1]) => {
    currency = currencyStep(currency, event);
  };
  const fresh = () => freshOf(currency);
  const made: TeamAction[] = [];
  let sending: Sending = { busy: null, refused: [] };
  const sender = oneAtATime(
    whenCurrent(
      async (action: TeamAction) => {
        made.push(action);
        return { ok: true as const };
      },
      () => fresh() === "current",
      (phase: "began" | "answered") => tell({ type: "write", phase }),
      NOT_CURRENT,
    ),
    (now) => {
      sending = now;
    },
  );
  // With each message goes as what its session is written to: the leader of the run that is open.
  const leading = { project: data.project, run: data.run!.id, designation: data.leader!.designation };
  assert.deepEqual(
    outgoing(recipient(data, fresh()), " Go ahead "),
    { session: LEAD, text: "Go ahead", leading },
    "on current data a message goes to the leader",
  );
  const choose = leaderOptions(data).find((o) => o.session === DOCS)?.action;
  assert.ok(choose);
  assert.equal(await sender.press("choose-leader", choose), true, "the engine made the change");
  // Until the team has been read again, the leader the page shows is the one from before.
  assert.equal(fresh(), "reading");
  const reading = recipient(data, fresh());
  assert.deepEqual([reading.session, reading.held], [LEAD, { why: READING_WHY, retry: false }]);
  assert.equal(outgoing(reading, "Go ahead"), null);
  // That read isn't answered. The page says "Team not updated", and still shows the former leader.
  tell({ type: "read-failed" });
  assert.equal(fresh(), "stale");
  const to = recipient(data, fresh());
  assert.deepEqual([to.session, to.blocked, to.held], [LEAD, null, { why: STALE_WHY, retry: true }]);
  // Enter, and the send button, ask here what goes out: nothing does.
  assert.equal(outgoing(to, "Go ahead"), null, "nothing is sent to the session that led before");
  // A message that wasn't delivered isn't sent again either.
  const again = sendAgain(data, { session: LEAD }, fresh());
  assert.deepEqual(again, { session: null, why: STALE_WHY });
  // Nor is anything else changed by what the page shows: a press on Pause all isn't sent, and says why.
  const pause: TeamAction = { to: "runs", change: { action: "pause-all" } };
  assert.equal(await sender.press("pause-all", pause), false);
  assert.deepEqual([made, sending.refused.map((r) => [r.id, r.message])], [[choose], [["pause-all", NOT_CURRENT]]]);
  // The owner asks again, and the engine answers: the page shows who leads now, and writes to it.
  tell({ type: "read", from: currency.wrote });
  assert.equal(fresh(), "current");
  const now = { ...data, leader: { ...data.leader!, session: DOCS } };
  assert.deepEqual(outgoing(recipient(now, fresh()), "Go ahead"), { session: DOCS, text: "Go ahead", leading });
  assert.equal(await sender.press("pause-all", pause), true);
  assert.deepEqual(made, [choose, pause]);

  // A read that began before the change was answered may not have it: it doesn't make the page current.
  let early = currencyStep(CURRENT, { type: "write", phase: "began" });
  const from = early.wrote;
  early = currencyStep(early, { type: "write", phase: "answered" });
  early = currencyStep(early, { type: "read", from });
  assert.equal(freshOf(early), "reading");
  assert.equal(freshOf(currencyStep(early, { type: "read", from: early.wrote })), "current");
  // A read of the page's own that isn't answered makes it stale too, whoever changed something: the leader may have
  // been changed in another window.
  assert.equal(outgoing(recipient(data, freshOf(currencyStep(CURRENT, { type: "read-failed" }))), "Go ahead"), null);
});

test("B3: a press on a session in the leader's menu chooses it only for the run and the leader it began with", async () => {
  const { enterSends } = await import("../web/src/ui/press-state.ts");
  const data = teamSample("run");
  const other = { ...data, run: { ...data.run!, id: "run-other" } };
  const row = (of: TeamPageData) => leaderOptions(of).find((o) => o.session === DOCS)!;
  // The row for the same session stands for another thing once another run is shown.
  const [before, after] = [row(data), row(other)] as Array<ReturnType<typeof row> & { subject?: string }>;
  assert.ok(before.subject && after.subject, "each row says what a press on it is a press on");
  assert.notEqual(before.subject, after.subject);
  // The key went down on the row while run-sample was shown. Before it came up, the page drew run-other.
  const key = pressStep(null, { type: "key", repeat: false }, before.subject);
  assert.equal(pressStep(key.press, { type: "click", detail: 0 }, after.subject).acts, false, "nobody is made leader of the run that came under the press");
  // The same by mouse or finger.
  const pointer = pressStep(null, { type: "pointer" }, before.subject);
  assert.equal(pressStep(pointer.press, { type: "click", detail: 1 }, after.subject).acts, false);
  // A press that begins and ends over the same run chooses.
  assert.equal(pressStep(key.press, { type: "click", detail: 0 }, before.subject).acts, true);
  const whole = pressStep(null, { type: "key", repeat: false }, after.subject);
  assert.equal(pressStep(whole.press, { type: "click", detail: 0 }, after.subject).acts, true);
  // Another leader under the press, or another thing the choice would send, is another subject too.
  const led = { ...data, leader: { ...data.leader!, designation: "designation-other" } };
  assert.notEqual(row(led).subject, before.subject);
  const subjects = leaderOptions(data).map((o) => (o as { subject?: string }).subject);
  assert.equal(new Set(subjects).size, subjects.length, "no two rows stand for the same thing");

  // A key held since before the focus came to the composer is no press on it: Enter that chose a quick prompt, or
  // pressed "Edit it", doesn't send the text it put there.
  const enter = { key: "Enter", shiftKey: false, repeat: false, composing: false };
  assert.equal(enterSends(enter), true);
  assert.equal(enterSends({ ...enter, repeat: true }), false);
  assert.equal(enterSends({ ...enter, shiftKey: true }), false);
  assert.equal(enterSends({ ...enter, composing: true }), false);
});

test("B4: two sessions with one long title are told apart by a part of the name that is never the part that gets cut", () => {
  // Two Codex sessions in the project, both titled as the review had them.
  const base = teamSample("run");
  const keys = ["codex:7f3a9c21-sample-review", "codex:b84e0d56-sample-review"];
  const same = "Review the changes to the login screen and verify the mobile regression tests";
  const data: TeamPageData = {
    ...base,
    sessions: [...base.sessions, ...keys.map((session) => ({ ...base.sessions[1], session, title: same, working: false }))],
    candidates: [...(base.candidates ?? []), ...keys],
  };
  const title = `Codex · ${same}`;
  type Parts = { session: string; name: string; label?: string; mark?: string | null };
  const twins = (leaderOptions(data) as Parts[]).filter((o) => o.name.startsWith(title));
  assert.equal(twins.length, 2);
  // Their names differ only after the title, which is longer than the menu is wide.
  assert.deepEqual(
    twins.map((o) => o.name),
    [`${title} · 7f3a9c21…`, `${title} · b84e0d56…`],
  );
  // So the name comes in two parts: the label both share, and the mark that tells them apart and is drawn uncut.
  assert.deepEqual(
    twins.map((o) => [o.label, o.mark]),
    [
      [title, "7f3a9c21…"],
      [title, "b84e0d56…"],
    ],
  );
  for (const o of twins) assert.equal(o.name, `${o.label} · ${o.mark}`, "the whole name, for the tooltip, is the two together");
  // A session nobody shares a name with has no mark, and its name is its label.
  const lead = (leaderOptions(data) as Parts[]).find((o) => o.session === LEAD);
  assert.deepEqual([lead?.label, lead?.mark], ["Claude Code · Lead the login work", null]);
  // The left column draws the same two parts.
  const listed = (roster(data).sessions as Parts[]).filter((s) => s.name.startsWith(title));
  assert.deepEqual(
    listed.map((s) => [s.label, s.mark]),
    [
      [title, "7f3a9c21…"],
      [title, "b84e0d56…"],
    ],
  );
  // The page's made-up data has the same two, for the pictures (`?team-sample=same-names`).
  const sample = teamSample("same-names" as Parameters<typeof teamSample>[0]);
  assert.deepEqual(
    sample?.sessions.filter((s) => s.title === same).map((s) => s.session),
    keys,
  );
});

test("B5: a workstream that couldn't be created keeps its name and says why, and the name goes only once it exists", async () => {
  const { makeStream } = await import(ROOM);
  // The owner types a name. The page keeps it under the project, as it keeps a plan's edit and a run's goal.
  const about = "new-stream:project-1";
  unsaved.set(about, "Login fixes");
  // Create workstream: the write takes a while, and the engine refuses it.
  let fail!: (why: Error) => void;
  const stands: Array<{ busy: boolean; why: string | null; name: string }> = [];
  const saving = makeStream(
    unsaved.get(about) as string,
    () =>
      new Promise<void>((_, reject) => {
        fail = reject;
      }),
    (now: (typeof stands)[number]) => stands.push(now),
  );
  // While it is being saved the form is busy, and what was typed is still the form's.
  assert.deepEqual(stands, [{ busy: true, why: null, name: "Login fixes" }]);
  assert.equal(unsaved.get(about), "Login fixes");
  fail(new Error("A workstream with this name exists."));
  assert.equal(await saving, false);
  // After the refusal: the name, and why.
  assert.deepEqual(stands.at(-1), { busy: false, why: "A workstream with this name exists.", name: "Login fixes" });
  assert.equal(unsaved.get(about), "Login fixes", "the name wasn't lost with the save");
  // A failure that says nothing still says that it failed.
  const silent: typeof stands = [];
  assert.equal(
    await makeStream(
      "Docs",
      () => Promise.reject(null),
      (now: (typeof stands)[number]) => silent.push(now),
    ),
    false,
  );
  assert.equal(silent.at(-1)?.why, "The workstream wasn't created.");
  // The owner tries again and it is made, by the name as it was typed and trimmed. Only then is the text forgotten.
  const names: string[] = [];
  const typed = `${unsaved.get(about)} `;
  unsaved.set(about, typed);
  const done = await makeStream(
    typed,
    async (name: string) => void names.push(name),
    (now: (typeof stands)[number]) => stands.push(now),
  );
  if (done) unsaved.saved(about, typed);
  assert.deepEqual([done, names, stands.at(-1), unsaved.get(about)], [true, ["Login fixes"], { busy: false, why: null, name: "Login fixes" }, undefined]);
});

test("B6: a message whose answer was lost may have been sent: it is never called not sent, and sending it again is asked about first", async () => {
  const { LOST_ANSWER, SLOW_ANSWER, UNREAD_ANSWER, undelivered } = await import(ROOM);
  const data = teamSample("run");
  // The engine takes the request and queues the message. Its answer never reaches the page.
  const taken: string[] = [];
  const lost = sentStore({
    storage: memory(),
    reply: async (_session: string, text: string) => {
      taken.push(text);
      throw new TypeError("Failed to fetch");
    },
    status: async () => ({ state: "waiting" as const }),
    now: () => data.conversation.at(-1)!.at + 1000,
  });
  // Written as the page writes to this leader: in the run that is open, under its designation. It is sent again only as that.
  const leading = { project: data.project, run: data.run!.id, designation: data.leader!.designation };
  assert.equal(await lost.send("p1", { ...written(LEAD, "Merge it when the checks pass."), leading }), false);
  const [message] = lost.read("p1");
  assert.deepEqual([message.state, message.reason, taken.length], ["unknown", LOST_ANSWER, 1]);
  assert.doesNotMatch(sentNote(message), /Not sent/);
  assert.match(
    sentNote(message),
    /^Not known whether it was delivered: Agent Connector's answer didn't arrive, so the message may have been sent all the same\./,
  );
  assert.ok(undelivered(message), "the owner can still act on it");
  // "Send again" names where it goes, and asks first: a second copy is a second instruction.
  const again = sendAgain(data, message) as { session: string | null; confirm?: string | null };
  assert.equal(again.session, LEAD);
  assert.equal(
    again.confirm,
    "This may already have reached Claude Code · Lead the login work. If it did, sending it again gives it the same instruction twice.",
  );
  assert.equal(taken.length, 1, "nothing was sent a second time by asking");
  // Once the same words stand in that session's conversation since, the question says so. The line still isn't the owner's.
  const arrived = withLines([said("w", message.at + 500, message.text)]);
  assert.match(
    (sendAgain(arrived, message) as { confirm?: string }).confirm ?? "",
    /^The same words are in Claude Code · Lead the login work's conversation since you wrote this, so it very likely arrived\./,
  );
  assert.equal(feed(arrived, NO_FILTER, [message]).find((i) => i.id === "w")?.kind, "note");
  // The same words from before the message, or in another session's conversation, say nothing about it.
  for (const line of [said("w", message.at - 500, message.text), said("w", message.at + 500, message.text, DOCS)])
    assert.match((sendAgain(withLines([line]), message) as { confirm?: string }).confirm ?? "", /^This may already have reached/);

  // Only the engine's own refusal says that nothing was sent. Then sending again asks nothing.
  const refusing = sentStore({
    storage: memory(),
    reply: () => Promise.reject(Object.assign(new Error("The session is closed."), { status: 409 })),
    status: async () => ({ state: "waiting" as const }),
  });
  await refusing.send("p1", { ...written(LEAD, "Hello"), leading });
  const [refused] = refusing.read("p1");
  assert.deepEqual([refused.state, sentNote(refused)], ["failed", "Not sent: The session is closed."]);
  assert.deepEqual([sendAgain(data, refused).session, (sendAgain(data, refused) as { confirm?: string | null }).confirm], [LEAD, null]);
  // An engine that fails while it handles the request may have sent it: that is no refusal.
  const broken = sentStore({
    storage: memory(),
    reply: () => Promise.reject(Object.assign(new Error("/api/sessions/x/reply: 500"), { status: 500 })),
    status: async () => ({ state: "waiting" as const }),
  });
  await broken.send("p1", written(LEAD, "Hello"));
  assert.equal(broken.read("p1")[0].state, "unknown");
  // An answer that says the message was taken, and can't be read: taken, and not followed.
  const unread = sentStore({ storage: memory(), reply: async () => ({}) as { id: string }, status: async () => ({ state: "waiting" as const }) });
  assert.equal(await unread.send("p1", written(LEAD, "Hello")), true);
  assert.deepEqual([unread.read("p1")[0].state, unread.read("p1")[0].reason], ["unknown", UNREAD_ANSWER]);

  // An answer that doesn't come: after a while the message is of unknown outcome, and the composer is free again.
  const kept = storage();
  let answer!: (reply: { id: string }) => void;
  let enough: (() => void) | null = null;
  const slow = sentStore({
    storage: () => kept,
    reply: () => new Promise<{ id: string }>((done) => (answer = done)),
    status: async () => ({ state: "waiting" as const }),
    patience: 20_000,
    after: (ms: number, then: () => void) => {
      assert.equal(ms, 20_000);
      enough = then;
      return () => {
        enough = null;
      };
    },
  } as Parameters<typeof sentStore>[0]);
  const waiting = slow.send("p1", written(LEAD, "Hello"));
  assert.deepEqual(
    slow.read("p1").map((m) => m.state),
    ["sending"],
  );
  assert.ok(enough, "the wait for the answer has an end");
  (enough as () => void)();
  assert.deepEqual([slow.read("p1")[0].state, slow.read("p1")[0].reason], ["unknown", SLOW_ANSWER]);
  assert.equal(
    slow.read("p1").some((m) => m.state === "sending"),
    false,
    "the composer sends again",
  );
  // The answer comes after all: the message is the delivery the engine names, and is followed from there.
  answer({ id: "reply-9" });
  assert.equal(await waiting, true);
  assert.deepEqual(
    slow.read("p1").map((m) => [m.id, m.state, m.reason]),
    [["reply-9", "waiting", undefined]],
  );
  assert.deepEqual(
    readSent(kept, "p1").map((m) => [m.id, m.state]),
    [["reply-9", "waiting"]],
  );
  assert.equal(enough, null, "nothing is left waiting once it is answered");
});

test("a folded update is found by what its report says, as by what its session wrote", () => {
  const base = teamSample("run");
  const update = { kind: "update" as const, session: base.sessions[1].session, task: "t-reset", workstream: "ws-login", did: "progress" as const };
  const reported: TeamEntry = {
    ...update,
    id: "r",
    at: 1,
    summary: "Halfway.",
    original: null,
    report: {
      task: { revision: 1, acceptance: ["It works for a new account."] },
      progress: { schema: "report/1", revision: 1, summary: "Halfway.", criteria: [{ index: 0, status: "in-progress" }], next: "Write the quokka tests." },
    } as Extract<TeamEntry, { kind: "update" }>["report"],
  };
  const newer: TeamEntry = { ...update, id: "n", at: 2, summary: null, original: "Now on the token.", report: null };
  const data = { ...base, conversation: [reported, newer] };
  // What the report says is only in the report: its next step, and the criterion it names.
  for (const words of ["quokka", "works for a new account", "in progress"]) {
    const found = feed(data, { ...NO_FILTER, text: words });
    assert.deepEqual(
      found.map((i) => i.id),
      ["n"],
      `"${words}" is in the folded update's report`,
    );
  }
  assert.deepEqual(feed(data, { ...NO_FILTER, text: "wombat" }), []);
  // A report of an update that isn't folded is found the same way.
  assert.deepEqual(
    feed({ ...base, conversation: [reported] }, { ...NO_FILTER, text: "quokka" }).map((i) => i.id),
    ["r"],
  );
});
