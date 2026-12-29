// A message for one session waits for that session's turn, however long the turn before it runs
// (docs/team-conversation.md, "What the engine holds a message to"). What was listed when the message arrived stands in
// for a minute only (LISTING_STANDS_MS). After that the session's own source has to say, without waiting, that it is
// still open. A source the engine holds in memory can say so, and has to: otherwise every message queued behind a long
// turn is refused although nothing about its session changed.
//
// Real pieces: the ACP session integration over the repository's own scripted agent, and the engine's recipient hold,
// wired as src/compose.ts wires `openNow`.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { type AcpDialect, acpSession } from "../src/messaging/integrations/acp-session.ts";
import { LISTING_STANDS_MS, TeamRecipients } from "../src/team-recipient.ts";
import { AcpAgent } from "./fixtures/acp-agent.ts";

const dialect: AcpDialect = {
  agent: "example-acp",
  name: "Example",
  relay: { name: "Example", launchEnv: "AGENT_CONNECTOR_EXAMPLE_LAUNCH", evidence: "example" },
  askingMode: "default",
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function setup(t: TestContext) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-team-reply-busy-")));
  writeFileSync(join(workspace, "notes.txt"), "one\n");
  const db = openDb(":memory:");
  const agent = new AcpAgent();
  const lifetime = new AbortController();
  t.after(() => {
    lifetime.abort();
    db.close();
    rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
  });
  let current = true;
  const { integration } = await acpSession(dialect, {
    input: agent.input,
    output: agent.output,
    workspace,
    model: "gemini-test-high",
    conversation: "owner",
    db,
    access: new AgentAccess(db),
    signal: lifetime.signal,
    windowMs: 60_000,
    current: () => current,
    disconnected: () => {},
  });
  const id = integration.workbench!.list!(1)[0].sessionId;
  const session = `${dialect.agent}:${id}`;
  let skew = 0;
  // As src/compose.ts asks every integration.
  const openNow = (key: string) => (key === session ? integration.sessions?.openNow?.(id) : false);
  const recipients = new TeamRecipients(db, {
    projectOf: () => "p",
    access: () => true,
    registration: () => "registration-1",
    identity: () => "identity-1",
    placement: () => null,
    listed: async () => (await integration.sessions!.list!()).map((s) => ({ agent: dialect.agent, sessionId: s.sessionId, workspace, title: null })),
    openNow,
    clock: () => Date.now() + skew,
  });
  return { agent, integration, id, session, workspace, recipients, openNow, later: (ms: number) => void (skew += ms), revoke: () => void (current = false) };
}

test("a session the engine holds says at once whether it is open, by what its eligibility reads", async (t) => {
  const { integration, id, session, workspace, openNow, revoke } = await setup(t);
  assert.deepEqual(openNow(session), { workspace });
  assert.equal(integration.sessions!.openNow!("another-session"), false);
  // The same evidence as eligibility, never weaker: a session whose launch is no longer current is not open.
  revoke();
  assert.equal(integration.sessions!.openNow!(id), false);
  assert.equal(((await integration.sessions!.eligibility(id)) as { ok: boolean }).ok, false);
});

for (const [what, waited] of [
  ["a turn that ends within the minute", LISTING_STANDS_MS - 5_000],
  ["a turn that runs longer than a minute", LISTING_STANDS_MS + 1],
  ["a turn that runs for an hour", 60 * 60_000],
] as const)
  test(`a message to a session as itself, queued behind ${what}, is delivered to it: nothing about the session changed`, async (t) => {
    const { agent, integration, id, session, recipients, later } = await setup(t);
    const [listed] = await recipients.list("p");
    assert.equal(listed.session, session);
    const first = await integration.replies!.send(id, "first");
    assert.ok("id" in first);
    await agent.prompt(1);
    const held = await recipients.hold({ project: "p", stamp: listed.stamp }, session);
    assert.ok("check" in held, JSON.stringify(held));
    const queued = await integration.delivery!.dispatch(id, { id: "m2", text: "second" }, { mayWake: false, beforePrompt: () => held.check()?.error });
    assert.equal(queued.state, "queued");
    later(waited);
    agent.end("end_turn");
    await agent.prompt(2);
    assert.deepEqual(
      agent.prompts.map((p) => p.text),
      ["first", "second"],
    );
    agent.end("end_turn");
    await settle();
  });

test("a message queued behind a long turn is still refused when its session is no longer open when its turn comes", async (t) => {
  const { agent, integration, id, session, recipients, later, revoke } = await setup(t);
  const [listed] = await recipients.list("p");
  await integration.replies!.send(id, "first");
  await agent.prompt(1);
  const held = await recipients.hold({ project: "p", stamp: listed.stamp }, session);
  assert.ok("check" in held, JSON.stringify(held));
  await integration.delivery!.dispatch(id, { id: "m2", text: "second" }, { mayWake: false, beforePrompt: () => held.check()?.error });
  later(LISTING_STANDS_MS + 1);
  revoke();
  assert.equal(held.check()?.code, "recipient-gone");
  agent.end("end_turn");
  await settle();
  assert.deepEqual(
    agent.prompts.map((p) => p.text),
    ["first"],
    "the second message never reached the session",
  );
});
