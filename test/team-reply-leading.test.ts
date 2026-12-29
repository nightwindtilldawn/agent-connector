// The condition the Team room puts on a message (docs/team.md, "The Team room"): POST /api/sessions/<key>/reply
// takes an optional `leading: { project, run }`, "this is for the session that leads that project, in that run or
// outside one", and refuses the message when the session isn't where that project's Team messages go at that moment
// (`TeamRuns.messagesTo`, `leadingRefusal` in src/team-runs.ts). It only narrows what is delivered: without the field
// the route does what it always did, and with it nothing is delivered that wasn't before.
//
// Who leads is the ledger's. Whether that session can still be written to is not: a message for a leader is also held
// to its session as the engine reads it on arrival (`TeamRecipients.holdNow`, src/team-recipient.ts), there and at
// the channel's last step.
//
// A real engine with Team on a private in-memory ledger takes the requests (test/team-page-world.ts). What reached a
// session is read from that session's own conversation.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb } from "../src/db.ts";
import { type AgentIntegration, Integrations } from "../src/messaging/integration.ts";
import { TeamRecipients } from "../src/team-recipient.ts";
import * as teamRuns from "../src/team-runs.ts";
import { type Player, ROLE, teamWorld } from "./team-page-world.ts";
import { freePort, serveWorkbench, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-reply-leading-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const replyTo = (session: string) => `/api/sessions/${encodeURIComponent(session)}/reply`;
/** The owner's request, as the app's own page makes it. */
const poster = (base: string) => async (path: string, body: unknown) => {
  const answer = await fetch(base + path, wb({ method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) }));
  return { status: answer.status, body: (await answer.json()) as { id?: string; error?: string; code?: string } };
};

/** An engine with Team on in its one project, whose sessions take what the owner writes to them. */
async function engine(name: string, options: { team?: boolean } = {}) {
  const dir = mkdtempSync(join(root, `${name}-`));
  const port = await freePort();
  const world = teamWorld(dir, { port, webDir: join(root, "no-web"), workbenchKey: WORKBENCH_KEY, instance: WORKBENCH_INSTANCE, replies: true, ...options });
  await world.ready();
  world.claims.setSettings(world.project, { mode: "allow", team: "ask" });
  const post = poster(`http://127.0.0.1:${port}`);
  /** What the owner wrote that reached this session's conversation, oldest first. */
  const reached = (p: Player): string[] =>
    readFileSync(join(dir, "logs", `${p}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; message: { content: unknown } })
      .filter((line) => line.type === "user")
      .map((line) => String(line.message.content));
  return {
    dir,
    world,
    reached,
    project: world.project,
    key: world.keyOf,
    /** One message to a session, with the room's condition or without it. */
    write: (p: Player, text: string, leading?: unknown) => post(replyTo(world.keyOf(p)), leading === undefined ? { text } : { text, leading }),
    /** How one delivery stands, by the route the page asks. */
    status: async (p: Player, id: string) => {
      const answer = await fetch(`http://127.0.0.1:${port}${replyTo(world.keyOf(p))}/${id}`, wb({ headers: { origin: `http://127.0.0.1:${port}` } }));
      return (await answer.json()) as { state?: string; reason?: string };
    },
    post,
  };
}

const refused = (answer: { status: number; body: { code?: string; error?: string } }) => [answer.status, answer.body.code];

test("in an open run a message for its leader is delivered, and one for the session that led before is refused and reaches nobody", async () => {
  const e = await engine("run");
  try {
    const leader = (await e.world.claims.designate(e.project, e.key("lead"), ROLE.lead)).designation;
    const run = e.world.runs.start(e.project, { goal: "Get login stable.", leader });
    const here = { project: e.project, run: run.id };
    const first = await e.write("lead", "Go ahead.", here);
    assert.equal(first.status, 200);
    assert.ok(first.body.id, "the delivery's id is answered as ever");
    assert.deepEqual(e.reached("lead"), ["Go ahead."]);

    // The owner makes another session the leader, and the run is handed to it.
    await e.world.claims.designate(e.project, e.key("docs"), ROLE.lead);
    const late = await e.write("lead", "Merge it.", here);
    assert.deepEqual(refused(late), [409, "not-leading"]);
    assert.equal(late.body.error, "That session no longer leads this project's team. Nothing was sent.");
    assert.deepEqual([e.reached("lead"), e.reached("docs")], [["Go ahead."], []], "nothing reached either session");
    assert.equal((await e.write("docs", "Merge it.", here)).status, 200);
    assert.deepEqual(e.reached("docs"), ["Merge it."]);
    assert.deepEqual(e.world.runs.messagesTo(e.project), { run: run.id, session: e.key("docs") }, "the one answer the route asks");

    // Somebody else in the team is nobody a message "for the leader" goes to.
    assert.deepEqual(refused(await e.write("auth", "Merge it.", here)), [409, "not-leading"]);
    // The run as the page names it has to be the open one: a message written outside a run isn't for this one.
    assert.deepEqual(refused(await e.write("docs", "And then?", { project: e.project, run: null })), [409, "run-changed"]);
    assert.deepEqual(refused(await e.write("docs", "And then?", { project: e.project, run: "another-run" })), [409, "run-changed"]);
    assert.deepEqual([e.reached("auth"), e.reached("docs")], [[], ["Merge it."]]);
  } finally {
    await e.world.stop();
  }
});

test("a leader that was replaced and appointed again in the same run is not who a message written before was for", async () => {
  const e = await engine("again");
  try {
    const first = (await e.world.claims.designate(e.project, e.key("lead"), ROLE.lead)).designation;
    const run = e.world.runs.start(e.project, { goal: "Get login stable.", leader: first });
    const written = { project: e.project, run: run.id, designation: first };
    assert.deepEqual(e.world.runs.leaderNow(e.project), { run: run.id, session: e.key("lead"), designation: first });
    assert.equal((await e.write("lead", "Go ahead.", written)).status, 200);

    // Another session leads, and then the first is appointed again: the same session, the same run, another designation.
    await e.world.claims.designate(e.project, e.key("docs"), ROLE.lead);
    const again = (await e.world.claims.designate(e.project, e.key("lead"), ROLE.lead)).designation;
    assert.notEqual(again, first);
    assert.deepEqual(e.world.runs.leaderNow(e.project), { run: run.id, session: e.key("lead"), designation: again });
    // By the session and the run alone it would pass. Held to the designation it is refused, and reaches nobody.
    const late = await e.write("lead", "Merge it.", written);
    assert.deepEqual(refused(late), [409, "not-leading"]);
    assert.equal(late.body.error, "That session was appointed again since this was written. Nothing was sent. Confirm the recipient again.");
    assert.deepEqual([e.reached("lead"), e.reached("docs")], [["Go ahead."], []]);
    // Written to it as it leads now, it is delivered. The other checks stand as they were.
    assert.equal((await e.write("lead", "Merge it.", { ...written, designation: again })).status, 200);
    assert.deepEqual(refused(await e.write("docs", "Merge it.", { ...written, designation: again })), [409, "not-leading"]);
    assert.deepEqual(refused(await e.write("lead", "And then?", { project: e.project, run: null, designation: again })), [409, "run-changed"]);
    for (const designation of ["", 7, null, "x".repeat(201)])
      assert.deepEqual(refused(await e.write("lead", "Hm.", { ...written, designation })), [400, "invalid"], JSON.stringify(designation));
    assert.deepEqual(refused(await e.write("lead", "Hm.", { ...written, designation: again, more: 1 })), [400, "invalid"]);
    assert.deepEqual(e.reached("lead"), ["Go ahead.", "Merge it."]);

    // Outside a run the same holds: who leads the project is written to under the designation that stands.
    e.world.runs.stop(run.id);
    assert.equal((await e.write("lead", "What is left?", { project: e.project, run: null, designation: again })).status, 200);
    assert.deepEqual(refused(await e.write("lead", "What is left?", { project: e.project, run: null, designation: first })), [409, "not-leading"]);
  } finally {
    await e.world.stop();
  }
});

test("a message for the leader that waits for its turn is for the session as it was: one that left the project's folder, closed, or is on a channel registered anew gets nothing", async () => {
  const e = await engine("held");
  try {
    const designation = (await e.world.claims.designate(e.project, e.key("auth"), ROLE.lead)).designation;
    const written = { project: e.project, run: null, designation };
    const other = join(e.dir, "another-app");
    mkdirSync(other);
    /** One message taken while the leader is in a turn, what happens meanwhile, and how the message stands when its turn comes. */
    const queuedThen = async (what: string, change: () => unknown) => {
      e.world.holdsReplies("auth", true);
      const queued = await e.write("auth", `Queued before: ${what}.`, written);
      assert.equal(queued.status, 200, what);
      await change();
      e.world.holdsReplies("auth", false);
      return e.status("auth", queued.body.id!);
    };
    // Nothing changed: it is delivered when its turn comes.
    assert.equal((await queuedThen("nothing", () => {})).state, "started");
    assert.deepEqual(e.reached("auth"), ["Queued before: nothing."]);

    // By the ledger it leads the project all along, under the same designation. What the ledger doesn't say:
    // Its agent lists it in a folder outside the project.
    const moved = await queuedThen("it moved", () => e.world.moves("auth", other));
    assert.deepEqual([moved.state, moved.reason], ["refused", "That session isn't open in this project now. Nothing was sent. Choose a recipient again."]);
    assert.deepEqual(e.world.runs.leaderNow(e.project), { run: null, session: e.key("auth"), designation }, "the ledger names it as before");
    assert.deepEqual(refused(await e.write("auth", "Written after it moved.", written)), [409, "recipient-gone"]);
    e.world.moves("auth", null);
    // It closed.
    assert.equal((await queuedThen("it closed", () => e.world.close("auth"))).state, "refused");
    assert.deepEqual(refused(await e.write("auth", "Written after it closed.", written)), [409, "recipient-gone"]);
    e.world.open("auth");
    // The project's folder can't be verified.
    const unverified = await queuedThen("the folder can't be verified", () => e.world.rootIs(null));
    assert.deepEqual(
      [unverified.state, unverified.reason],
      ["refused", "Agent Connector can't verify this project's folder now. Nothing was sent. Confirm the recipient again."],
    );
    assert.deepEqual(refused(await e.write("auth", "Written while it can't be verified.", written)), [409, "recipient-unknown"]);
    e.world.rootIs("example-root");
    // Its agent's channel left and was registered again under the same id.
    const anew = await queuedThen("the channel was registered anew", () => e.world.registersAnew("codex"));
    assert.deepEqual(
      [anew.state, anew.reason],
      ["refused", "That session's part in this project changed since you chose it. Nothing was sent. Confirm the recipient again."],
    );
    // The owner takes the role away: refused as it always was, by the ledger.
    const revoked = await queuedThen("it was removed", () => e.world.claims.removeDesignation(designation));
    assert.deepEqual([revoked.state, revoked.reason], ["refused", "That session no longer leads this project's team. Nothing was sent."]);
    assert.deepEqual(
      (["lead", "auth", "mobile", "docs"] as const).map(e.reached),
      [[], ["Queued before: nothing."], [], []],
      "none of the others reached it, or anybody",
    );
  } finally {
    await e.world.stop();
  }
});

test("a message for a leader is held to its session as it was when the message arrived, also while the engine waits for a slow listing: a channel registered anew or another folder in that wait gets nothing", async () => {
  const e = await engine("slow-listing");
  try {
    const designation = (await e.world.claims.designate(e.project, e.key("auth"), ROLE.lead)).designation;
    const written = { project: e.project, run: null, designation };
    /** One message that arrives, what happens while the sessions are being listed for it, and the route's answer. */
    const whileListing = async (what: string, change: () => unknown, body: Record<string, unknown> = { leading: written }) => {
      const slow = e.world.listsSlowly();
      const answer = e.post(replyTo(e.key("auth")), { text: `Arrived before: ${what}.`, ...body });
      await slow.arrived;
      await change();
      slow.release();
      return answer;
    };
    // Nothing changed in the wait: it is delivered.
    const same = await whileListing("nothing", () => {});
    assert.equal(same.status, 200);
    assert.equal((await e.status("auth", same.body.id!)).state, "started");
    assert.deepEqual(e.reached("auth"), ["Arrived before: nothing."]);

    // By the ledger the session leads all along, under the same designation, and it is listed where it was.
    // Its agent's channel left and was registered again under the same id while the listing was awaited.
    assert.deepEqual(refused(await whileListing("the channel was registered anew", () => e.world.registersAnew("codex"))), [409, "recipient-changed"]);
    // The project's folder was verified as another in that wait.
    assert.deepEqual(refused(await whileListing("the folder is another", () => e.world.rootIs("new-root"))), [409, "recipient-changed"]);
    // And it couldn't be verified at all.
    assert.deepEqual(refused(await whileListing("the folder can't be verified", () => e.world.rootIs(null))), [409, "recipient-unknown"]);
    e.world.rootIs("new-root");
    // The session got another role in that wait: its part changed.
    let reviewer = "";
    assert.deepEqual(
      refused(
        await whileListing(
          "it got another role",
          async () => void (reviewer = (await e.world.claims.designate(e.project, e.key("auth"), ROLE.review)).designation),
        ),
      ),
      [409, "recipient-changed"],
    );
    e.world.claims.removeDesignation(reviewer);
    assert.deepEqual(e.world.runs.leaderNow(e.project), { run: null, session: e.key("auth"), designation }, "the ledger names it as before, every time");
    assert.deepEqual(e.reached("auth"), ["Arrived before: nothing."], "none of them reached it");

    // The same wait with a message to the session as itself, which carries the page's stamp: refused as ever.
    const stampNow = async () => (await e.world.recipients.list(e.project)).find((r) => r.session === e.key("auth"))!.stamp;
    const stamp = await stampNow();
    assert.deepEqual(
      refused(
        await whileListing("the channel was registered anew, direct", () => e.world.registersAnew("codex"), { recipient: { project: e.project, stamp } }),
      ),
      [409, "recipient-changed"],
    );
    const next = await stampNow();
    assert.deepEqual(
      refused(await whileListing("the folder is another, direct", () => e.world.rootIs("example-root"), { recipient: { project: e.project, stamp: next } })),
      [409, "recipient-changed"],
    );
    // What stands now is what the next message is held to, and it is delivered.
    const after = await whileListing("nothing more", () => {});
    assert.equal(after.status, 200);
    assert.deepEqual(e.reached("auth"), ["Arrived before: nothing.", "Arrived before: nothing more."]);
    assert.deepEqual((["lead", "mobile", "docs"] as const).map(e.reached), [[], [], []], "and nobody else got anything");
  } finally {
    await e.world.stop();
  }
});

test("outside a run a message for the project's leader is delivered, and nobody else is written to as the leader", async () => {
  const e = await engine("no-run");
  try {
    const outside = { project: e.project, run: null };
    // Nobody leads yet.
    assert.deepEqual(e.world.runs.messagesTo(e.project), { run: null, session: null });
    assert.deepEqual(refused(await e.write("lead", "Hello?", outside)), [409, "not-leading"]);

    await e.world.claims.designate(e.project, e.key("lead"), ROLE.lead);
    assert.equal((await e.write("lead", "Plan the login work.", outside)).status, 200);
    // A reviewer holds a role in the project and doesn't lead it.
    await e.world.claims.designate(e.project, e.key("auth"), ROLE.review);
    assert.deepEqual(refused(await e.write("auth", "Plan it.", outside)), [409, "not-leading"]);
    // A leader appointed before Team offers and doesn't propose. It is who the room writes to, as the page shows.
    await e.world.claims.designate(e.project, e.key("docs"), ROLE.earlierLead);
    assert.deepEqual(e.world.runs.messagesTo(e.project), { run: null, session: e.key("docs") });
    assert.deepEqual(refused(await e.write("lead", "Still there?", outside)), [409, "not-leading"]);
    assert.equal((await e.write("docs", "You lead now.", outside)).status, 200);
    assert.deepEqual([e.reached("lead"), e.reached("auth"), e.reached("docs")], [["Plan the login work."], [], ["You lead now."]]);
    // Another project's leader is nobody this engine knows of.
    assert.deepEqual(refused(await e.write("docs", "Hello?", { project: "another-project", run: null })), [409, "team-off"]);
  } finally {
    await e.world.stop();
  }
});

test("after a run ended its leader is written to as the project's, and a message written in the ended run is refused", async () => {
  const e = await engine("ended");
  try {
    const leader = (await e.world.claims.designate(e.project, e.key("lead"), ROLE.lead)).designation;
    const run = e.world.runs.start(e.project, { goal: "Get login stable.", leader });
    e.world.runs.stop(run.id);
    assert.deepEqual(e.world.runs.messagesTo(e.project), { run: null, session: e.key("lead") });
    const late = await e.write("lead", "Carry on.", { project: e.project, run: run.id });
    assert.deepEqual(refused(late), [409, "run-changed"]);
    assert.equal(late.body.error, "The run this was written in is no longer open. Nothing was sent.");
    assert.deepEqual(e.reached("lead"), []);
    assert.equal((await e.write("lead", "What is left?", { project: e.project, run: null })).status, 200);
    // A run that began since: what was written outside a run isn't sent into it unseen.
    const next = e.world.runs.start(e.project, { goal: "The rest.", leader });
    const early = await e.write("lead", "One more thing.", { project: e.project, run: null });
    assert.deepEqual([refused(early), early.body.error], [[409, "run-changed"], "A run has started since this was written. Nothing was sent."]);
    assert.equal((await e.write("lead", "One more thing.", { project: e.project, run: next.id })).status, 200);
    assert.deepEqual(e.reached("lead"), ["What is left?", "One more thing."]);
  } finally {
    await e.world.stop();
  }
});

test("a run led for one workstream: the owner's messages go to that workstream's leader, and the project's own isn't written to as the run's", async () => {
  const e = await engine("lane");
  try {
    const lane = e.world.stream("Login fixes");
    await e.world.claims.designate(e.project, e.key("docs"), ROLE.lead);
    const scoped = await e.world.scoped("lead", ROLE.lead, lane);
    const run = e.world.runs.start(e.project, { goal: "Tidy the lane.", leader: scoped });
    const here = { project: e.project, run: run.id };
    assert.deepEqual(e.world.runs.messagesTo(e.project), { run: run.id, session: e.key("lead") });
    assert.deepEqual(refused(await e.write("docs", "Go ahead.", here)), [409, "not-leading"]);
    assert.equal((await e.write("lead", "Go ahead.", here)).status, 200);
    // The workstream's leader loses its part: nobody leads the run, and nobody is written to as its leader.
    await e.world.unscoped(scoped, lane);
    assert.deepEqual(e.world.runs.messagesTo(e.project), { run: run.id, session: null });
    for (const each of ["lead", "docs"] as const) assert.deepEqual(refused(await e.write(each, "Anyone?", here)), [409, "not-leading"]);
    assert.deepEqual([e.reached("lead"), e.reached("docs")], [["Go ahead."], []]);
  } finally {
    await e.world.stop();
  }
});

test("with Team off in the project a message for its leader is refused, and so is one where the engine has no Team", async () => {
  const e = await engine("off");
  try {
    await e.world.claims.designate(e.project, e.key("lead"), ROLE.lead);
    const outside = { project: e.project, run: null };
    assert.equal((await e.write("lead", "Hello.", outside)).status, 200);
    e.world.claims.setSettings(e.project, { mode: "allow", team: "off" });
    assert.equal(e.world.runs.messagesTo(e.project), null);
    const off = await e.write("lead", "Hello again.", outside);
    assert.deepEqual([refused(off), off.body.error], [[409, "team-off"], "Team is off in this project, so nobody leads it. Nothing was sent."]);
    assert.deepEqual(e.reached("lead"), ["Hello."]);
    // The session can still be written to as itself: Team being off takes nothing from its own conversation.
    assert.equal((await e.write("lead", "Hello again.")).status, 200);
    assert.deepEqual(e.reached("lead"), ["Hello.", "Hello again."]);
  } finally {
    await e.world.stop();
  }
  const bare = await engine("no-team", { team: false });
  try {
    await bare.world.claims.designate(bare.project, bare.key("lead"), ROLE.lead);
    assert.deepEqual(refused(await bare.write("lead", "Hello.", { project: bare.project, run: null })), [409, "team-off"]);
    assert.equal((await bare.write("lead", "Hello.")).status, 200);
    assert.deepEqual(bare.reached("lead"), ["Hello."]);
  } finally {
    await bare.world.stop();
  }
});

test("without the field the route does what it always did: any session that takes replies is written to, whoever leads", async () => {
  const e = await engine("absent");
  try {
    const leader = (await e.world.claims.designate(e.project, e.key("lead"), ROLE.lead)).designation;
    const run = e.world.runs.start(e.project, { goal: "Get login stable.", leader });
    await e.world.claims.designate(e.project, e.key("docs"), ROLE.lead);
    // The session that led before, a session with no part, and the leader: each is written to as itself.
    for (const each of ["lead", "auth", "docs"] as const) {
      const answer = await e.write(each, `To ${each}.`);
      assert.deepEqual([answer.status, Object.keys(answer.body)], [200, ["id"]], each);
      assert.deepEqual(e.reached(each), [`To ${each}.`]);
    }
    // What the route refused before, it refuses in the same words with the field and without it: the field is asked
    // last, and changes no other answer.
    const here = { project: e.project, run: run.id };
    for (const leading of [undefined, here, "nonsense"]) {
      assert.deepEqual(await e.write("docs", "   ", leading), { status: 400, body: { error: "Nothing to send." } });
      assert.deepEqual(await e.post(replyTo(e.key("docs")), { text: 5, ...(leading !== undefined && { leading }) }), {
        status: 400,
        body: { error: "Reply text must be a string." },
      });
      assert.deepEqual(await e.post(replyTo("nobody:here"), { text: "Hello.", ...(leading !== undefined && { leading }) }), {
        status: 400,
        body: { error: "This agent does not have a connected reply channel." },
      });
    }
    // A closed session's client refuses in its own words, as before. Written to as the leader, the engine says so
    // first: by the ledger it leads, and it is no session that can be written to.
    e.world.close("docs");
    const closed = await e.write("docs", "Hello?");
    assert.deepEqual([closed.status, closed.body.code], [409, undefined]);
    assert.match(closed.body.error ?? "", /isn't open/);
    const asLeader = await e.write("docs", "Hello?", here);
    assert.deepEqual(refused(asLeader), [409, "recipient-gone"]);
    assert.equal(asLeader.body.error, "That session isn't open in this project now. Nothing was sent. Choose a recipient again.");
  } finally {
    await e.world.stop();
  }
});

test("the field is read strictly: anything but exactly a project and a run is refused as invalid, and nothing is delivered", async () => {
  const e = await engine("shape");
  try {
    await e.world.claims.designate(e.project, e.key("lead"), ROLE.lead);
    const { project } = e;
    const bad: unknown[] = [
      null,
      true,
      0,
      "",
      project,
      [],
      [project, null],
      {},
      { project },
      { run: null },
      { project, run: undefined },
      { project, run: 3 },
      { project, run: "" },
      { project, run: false },
      { project, run: { id: "r" } },
      { project: "", run: null },
      { project: "   ", run: null },
      { project: 7, run: null },
      { project: [project], run: null },
      { project: "p".repeat(1025), run: null },
      { project, run: "r".repeat(201) },
      { project, run: null, session: e.key("lead") },
      { project, run: null, force: true },
    ];
    for (const leading of bad) {
      const answer = await e.post(replyTo(e.key("lead")), { text: "Hello.", leading });
      assert.deepEqual(refused(answer), [400, "invalid"], JSON.stringify(leading));
      assert.equal(teamRuns.leadingRefusal(e.world.runs, leading, e.key("lead"))?.status, 400, JSON.stringify(leading));
    }
    assert.deepEqual(e.reached("lead"), [], "none of them was delivered");
    // The one shape that is read.
    assert.equal(teamRuns.leadingRefusal(e.world.runs, { project, run: null }, e.key("lead")), null);
    assert.equal((await e.write("lead", "Hello.", { project, run: null })).status, 200);
  } finally {
    await e.world.stop();
  }
});

// ---- the desktop owner's confirmation ----

const STATEMENT = "I confirm that this session is idle.";

/**
 * An engine with one desktop-only agent whose replies need the owner's exact statement on the same request, as the
 * Antigravity Desktop probe's do (src/antigravity-probe.ts), and a Team that says `leader` leads the one project.
 */
async function desktop(t: { after: (fn: () => Promise<void>) => void }, leader: string, reads = true) {
  const dir = mkdtempSync(join(root, "desktop-"));
  const db = openDb(":memory:");
  const sent: Array<{ session: string; text: string; attestation: string | undefined; owner: boolean }> = [];
  const integration: AgentIntegration = {
    id: "desk",
    name: "Desk",
    identity: {} as AgentIntegration["identity"],
    workbench: { desktopOnly: true } as AgentIntegration["workbench"],
    replies: {
      ownerStatement: STATEMENT,
      send(session, text, _billing, owner) {
        sent.push({ session, text, attestation: owner?.attestation, owner: owner?.(session) === true });
        return { id: `reply-${sent.length}` };
      },
      status: () => undefined,
    },
  };
  const runs = { messagesTo: (project: string) => (project === "p1" ? { run: null, session: leader } : null) } as unknown as teamRuns.TeamRuns;
  const integrations = new Integrations().register(integration);
  // Its two sessions are open in the one project, whose folder is verified: what a message for a leader is held to as well.
  const teamRecipients = new TeamRecipients(db, {
    projectOf: () => "p1",
    access: () => true,
    listed: async () => ["one", "two"].map((sessionId) => ({ agent: "desk", sessionId, workspace: dir, title: null })),
    openNow: () => ({ workspace: dir }),
    registration: (agent) => integrations.registration(agent),
    identity: () => "example-root",
    placement: () => null,
  });
  const { server, base } = await serveWorkbench({ db, dataDir: dir, integrations, teamRuns: runs, ...(reads && { teamRecipients }) });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    db.close();
  });
  const post = poster(base);
  return { sent, write: (session: string, body: unknown) => post(replyTo(`desk:${session}`), body) };
}

test("the desktop owner's confirmation is asked exactly as before, and the room's condition is no part of what it counts", async (t) => {
  const d = await desktop(t, "desk:one");
  const outside = { project: "p1", run: null };
  const confirmation = { status: 403, body: { error: "This request requires the exact desktop owner confirmation." } };
  // As before: the exact statement with the text, and nothing else, is sent with the owner's check.
  assert.deepEqual(await d.write("one", { text: "Hello.", attestation: STATEMENT }), { status: 200, body: { id: "reply-1" } });
  assert.deepEqual(d.sent, [{ session: "one", text: "Hello.", attestation: STATEMENT, owner: true }]);
  // As before: without the statement, with another, or with anything beside the two, nothing is sent.
  for (const body of [
    { text: "Hello." },
    { text: "Hello.", attestation: `${STATEMENT} ` },
    { text: "Hello.", attestation: true },
    { text: "Hello.", attestation: STATEMENT, more: 1 },
  ])
    assert.deepEqual(await d.write("one", body), confirmation, JSON.stringify(body));
  // The condition doesn't stand in for the statement, met or not, and a request that lacks the statement is refused
  // for that, in the same words, before the condition is looked at.
  for (const leading of [outside, { project: "p1", run: "r1" }, "nonsense"])
    assert.deepEqual(await d.write("one", { text: "Hello.", leading }), confirmation, JSON.stringify(leading));
  assert.deepEqual(await d.write("one", { text: "Hello.", attestation: STATEMENT, more: 1, leading: outside }), confirmation);
  assert.equal(d.sent.length, 1);

  // With the exact statement the condition narrows what is sent, and nothing else changes.
  assert.deepEqual(await d.write("one", { text: "As the leader.", attestation: STATEMENT, leading: outside }), { status: 200, body: { id: "reply-2" } });
  assert.deepEqual(d.sent[1], { session: "one", text: "As the leader.", attestation: STATEMENT, owner: true });
  const other = await d.write("two", { text: "As the leader.", attestation: STATEMENT, leading: outside });
  assert.deepEqual(refused(other), [409, "not-leading"]);
  assert.deepEqual(refused(await d.write("one", { text: "Hello.", attestation: STATEMENT, leading: { project: "p1" } })), [400, "invalid"]);
  assert.deepEqual(refused(await d.write("one", { text: "Hello.", attestation: STATEMENT, leading: { project: "p2", run: null } })), [409, "team-off"]);
  // The same session without the condition is written to as itself, as before.
  assert.deepEqual(await d.write("two", { text: "Hello.", attestation: STATEMENT }), { status: 200, body: { id: "reply-3" } });
  assert.equal(d.sent.length, 3);
});

test("an engine that can't read who a session is sends nothing for a leader on the ledger's word alone", async (t) => {
  const d = await desktop(t, "desk:one", false);
  const outside = { project: "p1", run: null };
  // The ledger's answers come first, as they were.
  assert.deepEqual(refused(await d.write("two", { text: "As the leader.", attestation: STATEMENT, leading: outside })), [409, "not-leading"]);
  const answer = await d.write("one", { text: "As the leader.", attestation: STATEMENT, leading: outside });
  assert.deepEqual(answer, { status: 409, body: { error: "This engine can't check who a message is for. Nothing was sent.", code: "recipient-gone" } });
  assert.equal(d.sent.length, 0);
  // Written to as itself, it is, as before.
  assert.deepEqual(await d.write("one", { text: "Hello.", attestation: STATEMENT }), { status: 200, body: { id: "reply-1" } });
});
