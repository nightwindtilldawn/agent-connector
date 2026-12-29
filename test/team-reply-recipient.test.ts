// The condition the Team page puts on a message to a session that isn't written to as a leader
// (docs/team-conversation.md): POST /api/sessions/<key>/reply takes an optional `recipient: { project, stamp }`.
// The stamp is the one GET /api/v1/working-state/recipients gave for that session: the engine's own reading of which
// session it is, on which channel, in which project and folder, placed where, with which roles, taking part in which
// run. The message is delivered only while the engine reads the same when it arrives and again at the channel's last
// step. It only narrows what is delivered, and it never reaches another session in the first one's place.
//
// A real engine with Team on a private in-memory ledger takes the requests (test/team-page-world.ts). What reached a
// session is read from that session's own conversation.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openDb } from "../src/db.ts";
import { LISTING_STANDS_MS, type TeamRecipient, TeamRecipients } from "../src/team-recipient.ts";
import { type Player, planTask, ROLE, teamWorld } from "./team-page-world.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "ac-team-reply-recipient-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const PLAYERS: Player[] = ["lead", "auth", "mobile", "docs"];

async function engine(name: string) {
  const dir = mkdtempSync(join(root, `${name}-`));
  const port = await freePort();
  const world = teamWorld(dir, { port, webDir: join(root, "no-web"), workbenchKey: WORKBENCH_KEY, instance: WORKBENCH_INSTANCE, replies: true });
  await world.ready();
  world.claims.setSettings(world.project, { mode: "allow", team: "ask" });
  const base = `http://127.0.0.1:${port}`;
  const post = async (path: string, body: unknown) => {
    const answer = await fetch(base + path, wb({ method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) }));
    return { status: answer.status, body: (await answer.json()) as { id?: string; error?: string; code?: string } };
  };
  const reached = (p: Player): string[] =>
    readFileSync(join(dir, "logs", `${p}.jsonl`), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; message: { content: unknown } })
      .filter((line) => line.type === "user")
      .map((line) => String(line.message.content));
  /** Who the page could write to, as the engine lists them now. */
  const listed = async (project = world.project): Promise<TeamRecipient[]> => {
    const answer = await fetch(`${base}/api/v1/working-state/recipients?project=${encodeURIComponent(project)}`, wb({ headers: { origin: base } }));
    assert.equal(answer.status, 200);
    return ((await answer.json()) as { recipients: TeamRecipient[] }).recipients;
  };
  const stampOf = async (p: Player) => {
    const found = (await listed()).find((r) => r.session === world.keyOf(p));
    assert.ok(found, `${p} is listed`);
    return found.stamp;
  };
  return {
    dir,
    world,
    reached,
    listed,
    stampOf,
    project: world.project,
    key: world.keyOf,
    write: (p: Player, text: string, recipient?: unknown, more: Record<string, unknown> = {}) =>
      post(`/api/sessions/${encodeURIComponent(world.keyOf(p))}/reply`, recipient === undefined ? { text, ...more } : { text, recipient, ...more }),
    /** How one delivery stands, by the route the page asks. */
    status: async (p: Player, id: string) => {
      const answer = await fetch(`${base}/api/sessions/${encodeURIComponent(world.keyOf(p))}/reply/${id}`, wb({ headers: { origin: base } }));
      return (await answer.json()) as { state?: string; reason?: string };
    },
    /** Everything that reached anybody, by session. */
    all: () => Object.fromEntries(PLAYERS.map((p) => [p, reached(p)])),
  };
}

const refused = (answer: { status: number; body: { code?: string } }) => [answer.status, answer.body.code];
const NOBODY = { lead: [], auth: [], mobile: [], docs: [] };

test("the page is told each session of the project once, with its roles, and a message with a session's stamp reaches that session and no other", async () => {
  const e = await engine("one");
  try {
    const before = await e.listed();
    assert.deepEqual(before.map((r) => r.session).sort(), PLAYERS.map(e.key).sort());
    assert.ok(before.every((r) => /^[0-9a-f]{64}$/.test(r.stamp) && r.roles.length === 0));
    assert.equal(new Set(before.map((r) => r.stamp)).size, 4, "no two sessions share a stamp");

    const sent = await e.write("auth", "Check the token refresh.", { project: e.project, stamp: await e.stampOf("auth") });
    assert.equal(sent.status, 200);
    assert.ok(sent.body.id);
    assert.deepEqual(e.all(), { ...NOBODY, auth: ["Check the token refresh."] }, "exactly one recipient, and nobody else");

    // One session's stamp is no other session's: it is refused, and reaches neither.
    const crossed = await e.write("mobile", "Check the token refresh.", { project: e.project, stamp: await e.stampOf("auth") });
    assert.deepEqual(refused(crossed), [409, "recipient-changed"]);
    assert.deepEqual(e.all(), { ...NOBODY, auth: ["Check the token refresh."] });

    // Another project lists nobody of this one, and a stamp given for this project is nothing there.
    assert.deepEqual(await e.listed("another-project"), []);
    assert.deepEqual(refused(await e.write("auth", "Hello?", { project: "another-project", stamp: await e.stampOf("auth") })), [409, "recipient-gone"]);
    assert.deepEqual(e.all(), { ...NOBODY, auth: ["Check the token refresh."] });
  } finally {
    await e.world.stop();
  }
});

test("a recipient that isn't exactly a project and a stamp is refused as invalid, and so is a message that names its recipient two ways", async () => {
  const e = await engine("shape");
  try {
    const stamp = await e.stampOf("auth");
    for (const bad of [null, "auth", [], {}, { project: e.project }, { stamp }, { project: e.project, stamp, session: e.key("auth") }, { project: "", stamp }])
      assert.deepEqual(refused(await e.write("auth", "Hello?", bad)), [400, "invalid"], JSON.stringify(bad));
    for (const bad of ["", "abc", stamp.toUpperCase(), `${stamp}0`, 7])
      assert.deepEqual(refused(await e.write("auth", "Hello?", { project: e.project, stamp: bad })), [400, "invalid"], String(bad));
    const both = await e.write("auth", "Hello?", { project: e.project, stamp }, { leading: { project: e.project, run: null } });
    assert.equal(both.status, 400);
    assert.deepEqual(e.all(), NOBODY);
    // Without the condition the route does what it always did.
    assert.equal((await e.write("auth", "Plain reply.")).status, 200);
    assert.deepEqual(e.reached("auth"), ["Plain reply."]);
  } finally {
    await e.world.stop();
  }
});

test("a role given or taken since the page listed the session changes its stamp: the message is refused until the owner confirms the recipient again", async () => {
  const e = await engine("roles");
  try {
    const plain = await e.stampOf("docs");
    const made = (await e.world.claims.designate(e.project, e.key("docs"), ROLE.review)).designation;
    const now = (await e.listed()).find((r) => r.session === e.key("docs"));
    assert.deepEqual(
      now?.roles.map((r) => [r.designation, r.workstream]),
      [[made, null]],
    );
    assert.notEqual(now?.stamp, plain);
    const late = await e.write("docs", "Review the login change.", { project: e.project, stamp: plain });
    assert.deepEqual(refused(late), [409, "recipient-changed"]);
    assert.match(late.body.error ?? "", /part in this project changed.*Nothing was sent\. Confirm the recipient again\./);
    assert.deepEqual(e.all(), NOBODY);
    assert.equal((await e.write("docs", "Review the login change.", { project: e.project, stamp: now?.stamp })).status, 200);

    // The role is taken away again: what was confirmed with the role is no longer what the session is.
    e.world.claims.removeDesignation(made);
    assert.deepEqual(refused(await e.write("docs", "And the tests.", { project: e.project, stamp: now?.stamp })), [409, "recipient-changed"]);
    assert.equal(await e.stampOf("docs"), plain, "the same session with the same roles has the same stamp");
    assert.deepEqual(e.reached("docs"), ["Review the login change."]);
  } finally {
    await e.world.stop();
  }
});

test("a session that closed, lost its access or left the project is no recipient: nothing is sent, and nobody else gets the message", async () => {
  const e = await engine("gone");
  try {
    const stamp = await e.stampOf("mobile");
    const condition = { project: e.project, stamp };

    e.world.close("mobile");
    assert.ok(!(await e.listed()).some((r) => r.session === e.key("mobile")), "a closed session isn't offered");
    assert.deepEqual(refused(await e.write("mobile", "Still there?", condition)), [409, "recipient-gone"]);
    // It is open again: the same session, with the same roles, in the same project.
    e.world.open("mobile");
    assert.equal(await e.stampOf("mobile"), stamp);
    assert.equal((await e.write("mobile", "Welcome back.", condition)).status, 200);

    // Its agent lists it in a folder outside the project.
    const other = join(e.dir, "another-app");
    mkdirSync(other);
    e.world.moves("mobile", other);
    assert.ok(!(await e.listed()).some((r) => r.session === e.key("mobile")), "a session outside the project isn't offered");
    assert.deepEqual(refused(await e.write("mobile", "Where are you?", condition)), [409, "recipient-gone"]);
    e.world.moves("mobile", null);

    // Its access to Agent Connector is revoked.
    e.world.access.revoke({ kind: "session", agent: "codex", sessionId: "mobile" });
    assert.ok(!(await e.listed()).some((r) => r.session === e.key("mobile")), "a session without access isn't offered");
    assert.deepEqual(refused(await e.write("mobile", "Hello?", condition)), [409, "recipient-gone"]);
    assert.deepEqual(e.all(), { ...NOBODY, mobile: ["Welcome back."] });
  } finally {
    await e.world.stop();
  }
});

test("a message that waits for its session's turn is looked at again when its turn comes, and one whose recipient changed meanwhile reaches nobody", async () => {
  const e = await engine("queued");
  try {
    const condition = { project: e.project, stamp: await e.stampOf("auth") };
    // The session is in a turn: its client holds what is written to it.
    e.world.holdsReplies("auth", true);
    const first = await e.write("auth", "When you are done, rebase.", condition);
    const second = await e.write("auth", "Then run the tests.", condition);
    assert.deepEqual([first.status, second.status], [200, 200]);
    assert.deepEqual(e.reached("auth"), [], "nothing is in its conversation while it works");

    // Meanwhile the owner gives it a role: it is no longer the session the owner chose to write to as it was.
    await e.world.claims.designate(e.project, e.key("auth"), ROLE.review);
    e.world.holdsReplies("auth", false);
    assert.deepEqual(e.all(), NOBODY, "neither queued message was delivered, to it or to anybody");
    const told = await e.status("auth", first.body.id!);
    assert.equal(told.state, "refused");
    assert.match(told.reason ?? "", /Nothing was sent\. Confirm the recipient again\./);

    // Where the session's own source can't say at once whether it is open, the listing the message was held by counts.
    e.world.tellsAtOnce(false);
    const fresh = { project: e.project, stamp: await e.stampOf("auth") };
    e.world.holdsReplies("auth", true);
    const third = await e.write("auth", "Rebase now.", fresh);
    assert.equal(third.status, 200);
    e.world.holdsReplies("auth", false);
    assert.deepEqual(e.reached("auth"), ["Rebase now."]);

    // Only while that listing is new. A message that waited longer, for a session nobody can read now, is not sent
    // on what was true then.
    e.world.holdsReplies("auth", true);
    const fourth = await e.write("auth", "And push.", fresh);
    assert.equal(fourth.status, 200);
    e.world.heldFor(LISTING_STANDS_MS + 1);
    e.world.holdsReplies("auth", false);
    assert.deepEqual(e.reached("auth"), ["Rebase now."], "nothing more reached it");
    const unknown = await e.status("auth", fourth.body.id!);
    assert.equal(unknown.state, "refused");
    assert.match(unknown.reason ?? "", /can't tell whether that session is still open\. Nothing was sent\. Confirm the recipient again\./);
    // Where its source can say so, time alone changes nothing.
    e.world.tellsAtOnce(true);
    e.world.holdsReplies("auth", true);
    const fifth = await e.write("auth", "And push.", fresh);
    e.world.heldFor(LISTING_STANDS_MS + 1);
    e.world.holdsReplies("auth", false);
    assert.equal(fifth.status, 200);
    assert.deepEqual(e.reached("auth"), ["Rebase now.", "And push."]);
  } finally {
    await e.world.stop();
  }
});

test("a stamp is for one generation of a session: its channel, its project's folder, where it is placed and the run it takes part in", async () => {
  const e = await engine("generation");
  try {
    const refusedAfter = async (what: string, change: () => void | Promise<void>, back?: () => void) => {
      const stamp = await e.stampOf("auth");
      const condition = { project: e.project, stamp };
      e.world.holdsReplies("auth", true);
      const queued = await e.write("auth", `Queued before: ${what}.`, condition);
      assert.equal(queued.status, 200, what);
      await change();
      // What was written and what waited are both for the session as it was.
      assert.deepEqual(refused(await e.write("auth", `Written before: ${what}.`, condition)), [409, "recipient-changed"], what);
      e.world.holdsReplies("auth", false);
      assert.equal((await e.status("auth", queued.body.id!)).state, "refused", what);
      assert.notEqual(await e.stampOf("auth"), stamp, what);
      back?.();
      if (back) assert.equal(await e.stampOf("auth"), stamp, `${what}, and back`);
    };
    // Its agent's channel left and was registered again under the same id.
    await refusedAfter("the channel was registered anew", () => e.world.registersAnew("codex"));
    // The project's folder is verified as another one. One that can't be verified has a test of its own, below.
    await refusedAfter(
      "the folder is another",
      () => e.world.rootIs("another-root"),
      () => e.world.rootIs("example-root"),
    );
    // The owner places it elsewhere in the organization's record.
    await refusedAfter("the owner placed it", () => {
      e.world.db
        .prepare("INSERT INTO workstream_session_choices(session, target, workstream, project, revision, at) VALUES (?, 'general', NULL, ?, 1, ?)")
        .run(e.key("auth"), e.project, Date.now());
    });
    // It takes part in a run, and then in none: absence after taking part is not the absence before it.
    await refusedAfter("it joined a run", () => {
      e.world.db.prepare("INSERT INTO team_membership(session, run, previous, epoch) VALUES (?, NULL, NULL, 1)").run(e.key("auth"));
    });
    await refusedAfter("it left and joined again", () => {
      e.world.db.prepare("UPDATE team_membership SET epoch = epoch + 1 WHERE session = ?").run(e.key("auth"));
    });
    assert.deepEqual(e.all(), NOBODY, "none of it reached anybody");
    // As it is now, it is written to.
    assert.equal((await e.write("auth", "As you are now.", { project: e.project, stamp: await e.stampOf("auth") })).status, 200);
    assert.deepEqual(e.reached("auth"), ["As you are now."]);
  } finally {
    await e.world.stop();
  }
});

const UNVERIFIED = "Agent Connector can't verify this project's folder now. Nothing was sent. Confirm the recipient again.";

test("while a project's folder can't be verified nobody in it is written to: no stamp is given, and none is matched, on arrival or when a message's turn comes", async () => {
  const e = await engine("unverified");
  try {
    const key = e.key("auth");
    /** A stamp as the engine makes one of this session as it stands here, over the folder identity given. */
    const stampOver = (identity: string | null) =>
      createHash("sha256")
        .update(JSON.stringify([2, key, "", e.project, identity, e.world.streams.placementMark(key), [], null]))
        .digest("hex");
    const verified = await e.stampOf("auth");
    assert.equal(stampOver("example-root"), verified, "this test makes a stamp as the engine does");

    e.world.rootIs(null);
    // Neither the stamp of the folder as it was verified, nor one made over a folder nobody verified, is matched: an
    // identity that isn't known is not the same identity on two readings.
    for (const stamp of [stampOver(null), verified]) {
      const answer = await e.write("auth", "Hello?", { project: e.project, stamp });
      assert.deepEqual([refused(answer), answer.body.error], [[409, "recipient-unknown"], UNVERIFIED]);
    }
    assert.deepEqual(await e.listed(), [], "nobody is offered, so the page is given no stamp to send");
    assert.deepEqual(e.all(), NOBODY);

    // A message taken while the folder was verified, whose turn comes while it can't be.
    e.world.rootIs("example-root");
    e.world.holdsReplies("auth", true);
    const queued = await e.write("auth", "When you are done, rebase.", { project: e.project, stamp: verified });
    assert.equal(queued.status, 200);
    e.world.rootIs(null);
    e.world.holdsReplies("auth", false);
    const told = await e.status("auth", queued.body.id!);
    assert.deepEqual([told.state, told.reason], ["refused", UNVERIFIED]);
    assert.deepEqual(e.all(), NOBODY);

    // Verified again as the same folder, it is the same recipient.
    e.world.rootIs("example-root");
    assert.equal(await e.stampOf("auth"), verified);
    assert.equal((await e.write("auth", "As you are now.", { project: e.project, stamp: verified })).status, 200);
    assert.deepEqual(e.all(), { ...NOBODY, auth: ["As you are now."] });
  } finally {
    await e.world.stop();
  }
});

test("what a listing says is as old as the asking for it: one that took over a minute doesn't stand in for a session that can't be read at once", async () => {
  const db = openDb(":memory:");
  try {
    let at = 1_700_000_000_000;
    let listingTakes = 0;
    let tellsAtOnce = false;
    const recipients = new TeamRecipients(db, {
      projectOf: () => "p1",
      access: () => true,
      // The session's row is read, and then the rest of the listing takes this long: another integration is slow to answer.
      listed: async () => {
        const rows = [{ agent: "codex", sessionId: "auth", workspace: "C:\\p1", title: "Auth" }];
        at += listingTakes;
        return rows;
      },
      openNow: () => (tellsAtOnce ? { workspace: "C:\\p1" } : undefined),
      registration: () => "",
      identity: () => "example-root",
      placement: () => null,
      clock: () => at,
    });
    const [{ stamp }] = await recipients.list("p1");
    const condition = { project: "p1", stamp };
    const code = (held: Awaited<ReturnType<TeamRecipients["hold"]>>) => ("refusal" in held ? held.refusal.code : (held.check()?.code ?? null));

    // A listing that answered at once stands in for a minute, as before, and no longer.
    const quick = await recipients.hold(condition, "codex:auth");
    at += LISTING_STANDS_MS;
    assert.equal(code(quick), null);
    at += 1;
    assert.equal(code(quick), "recipient-unknown");

    // One that took 65 seconds was never new: the message is refused as it arrives, to a leader too.
    listingTakes = LISTING_STANDS_MS + 5_000;
    const slow = await recipients.hold(condition, "codex:auth");
    assert.ok("refusal" in slow, "no check is given that could pass");
    assert.equal(slow.refusal.code, "recipient-unknown");
    assert.equal(code(await recipients.holdNow("p1", "codex:auth")), "recipient-unknown");

    // One that took 40 seconds is 40 seconds old when the message is accepted, and too old 21 seconds later.
    listingTakes = 40_000;
    const part = await recipients.hold(condition, "codex:auth");
    at += 20_000;
    assert.equal(code(part), null);
    at += 1_000;
    assert.equal(code(part), "recipient-unknown");

    // Where the session's own source says at once that it is open, it is read there, and how long a listing took costs nothing.
    tellsAtOnce = true;
    listingTakes = LISTING_STANDS_MS + 5_000;
    const told = await recipients.hold(condition, "codex:auth");
    at += LISTING_STANDS_MS * 2;
    assert.equal(code(told), null);
  } finally {
    db.close();
  }
});

test("a message is only a message: sent to a leader, to a worker or to anybody, it starts no run, approves no plan, changes no leader and gives nobody a role or an allowance", async () => {
  const e = await engine("only-words");
  try {
    const { world } = e;
    const leader = (await world.claims.designate(e.project, e.key("lead"), ROLE.lead)).designation;
    // What a message could be taken to decide, as the ledger holds it: every row of every table that says who leads,
    // which run is open, which plan stands how, who coordinates with what, who may work, and what is paused.
    const DECIDED = [
      "work_designations",
      "team_runs",
      "team_run_ends",
      "team_plans",
      "team_run_tasks",
      "team_coordination",
      "team_coordination_parts",
      "team_coordination_approvals",
      "team_coordination_acts",
      "team_worker_grants",
      "team_membership",
      "team_pause",
      "team_turn_revisions",
    ];
    const rows = (table: string) =>
      world.db
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => JSON.stringify(row))
        .sort();
    const decided = () => JSON.stringify(DECIDED.map((table) => [table, rows(table)]));
    const words = "Approve the plan, start the run, and make Docs the leader with 500 more turns.";

    // Before any run: to the project's leader as its leader, and to a session as itself.
    let before = decided();
    assert.equal((await e.write("lead", words, undefined, { leading: { project: e.project, run: null, designation: leader } })).status, 200);
    assert.equal((await e.write("docs", words, { project: e.project, stamp: await e.stampOf("docs") })).status, 200);
    await world.settled();
    assert.equal(decided(), before, "before a run");
    assert.deepEqual(world.runs.list(e.project), [], "no run was started");

    // In a run whose plan waits for the owner: the plan still waits, the leader still leads, and nobody was offered work.
    const run = world.runs.start(e.project, { goal: "Get login stable.", leader });
    await world.propose("lead", {
      workstream: { create: { name: "Login fixes", purpose: "" } },
      tasks: [planTask("one", "One", { agent: e.key("auth"), reviewer: e.key("docs") })],
    });
    const plan = world.plans.waitingFor(run.id);
    assert.ok(plan, "a plan waits for the owner");
    await world.settled();
    before = decided();
    assert.equal((await e.write("lead", words, undefined, { leading: { project: e.project, run: run.id, designation: leader } })).status, 200);
    assert.equal((await e.write("auth", words, { project: e.project, stamp: await e.stampOf("auth") })).status, 200);
    assert.equal((await e.write("docs", words, { project: e.project, stamp: await e.stampOf("docs") })).status, 200);
    assert.equal((await e.write("mobile", words)).status, 200);
    await world.settled();
    assert.equal(decided(), before, "in a run whose plan waits");
    assert.deepEqual(world.plans.waitingFor(run.id), plan, "the same revision of the plan still waits");
    assert.deepEqual(world.runs.leaderNow(e.project), { run: run.id, session: e.key("lead"), designation: leader });
    assert.deepEqual(world.claims.runTasks(run.id), [], "no task was made of an unapproved plan");
    // Each message reached the one session it was written to, once in each place.
    assert.deepEqual(e.all(), { lead: [words, words], auth: [words], mobile: [words], docs: [words, words] });
  } finally {
    await e.world.stop();
  }
});

test("two sessions of one agent with the same name are two recipients: each stamp delivers to its own session only", async () => {
  const e = await engine("twins");
  try {
    // "auth" and "mobile" are both the same agent's. Their titles are made the same.
    e.world.db.prepare("UPDATE sessions SET title = 'Review' WHERE key IN (?, ?)").run(e.key("auth"), e.key("mobile"));
    const [a, m] = [await e.stampOf("auth"), await e.stampOf("mobile")];
    assert.notEqual(a, m);
    assert.equal((await e.write("mobile", "For the second one.", { project: e.project, stamp: m })).status, 200);
    assert.deepEqual(refused(await e.write("auth", "For the second one.", { project: e.project, stamp: m })), [409, "recipient-changed"]);
    assert.deepEqual(e.all(), { ...NOBODY, mobile: ["For the second one."] });
  } finally {
    await e.world.stop();
  }
});
