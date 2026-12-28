// The condition the Team page puts on a message to a session that isn't written to as a leader
// (docs/team-conversation.md): POST /api/sessions/<key>/reply takes an optional `recipient: { project, stamp }`.
// The stamp is the one GET /api/v1/working-state/recipients gave for that session: the engine's own reading of which
// session it is, in which project, with which roles. The message is delivered only while the engine reads the same
// when it arrives and again at the channel's last step. It only narrows what is delivered, and it never reaches
// another session in the first one's place.
//
// A real engine with Team on a private in-memory ledger takes the requests (test/team-page-world.ts). What reached a
// session is read from that session's own conversation.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { TeamRecipient } from "../src/team-recipient.ts";
import { type Player, ROLE, teamWorld } from "./team-page-world.ts";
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
    assert.match(late.body.error ?? "", /role in this project changed.*Nothing was sent\. Confirm the recipient again\./);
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
