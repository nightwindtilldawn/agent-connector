// Pull replies (docs/pull-replies-design.md): a reply to a request sent with
// reply_delivery "pull" waits as `retrievable` while the requester's turn is
// active, and leaves that state by exactly one path: get_replies (retrieved)
// or the follower's native fallback (accepted → dispatch). Fake integrations
// only: nothing in the core knows an agent.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import { SCHEMA_VERSION } from "../src/migrations.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { type AgentIntegration, type Delivery, type Eligibility, Integrations, type Observation, toolAllowed } from "../src/messaging/integration.ts";
import { Messenger, PULL_UNKNOWN_FALLBACK_MS } from "../src/messaging/messenger.ts";
import { DEFAULT_POLICY, type MessagingPolicy } from "../src/messaging/policy.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { Projects } from "../src/messaging/projects.ts";
import { getRepliesTool, sendMessageTool } from "../src/messaging/messaging-tools.ts";
import { SessionView } from "../src/messaging/session-view.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { claudeIntegration } from "../src/messaging/integrations/claude.ts";
import { codexIntegration } from "../src/messaging/integrations/codex.ts";
import { codexTurnOpen } from "../src/agents/codex.ts";
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

const root = mkdtempSync(join(tmpdir(), "ac-pull-"));
after(() => rmSync(root, { recursive: true, force: true }));
const folder = (name: string) => {
  const p = join(root, name);
  mkdirSync(p, { recursive: true });
  return p;
};
const P1 = folder("project-one");
const P2 = folder("project-two");
const MIN = 60_000;

type Turn = boolean | "unknown";

/** A test-only agent with a Delivery that records dispatches and reports each session's turn from a table. */
function fakeAgent(id: string, sessions: Record<string, string>, opts: { tools?: string[]; noTurn?: boolean } = {}) {
  const dispatched: Array<{ session: string; id: string; text: string }> = [];
  const evidence = new Map<string, Observation>();
  const state = {
    next: "queued" as "queued" | "refused",
    available: true,
    turn: {} as Record<string, Turn>,
    /** When set, turnActive (turnGate) or eligibility (gate) waits for it: a test acts between the engine's steps. */
    gate: null as Promise<void> | null,
    turnGate: null as Promise<void> | null,
    turnThrows: false,
  };
  const delivery: Delivery = {
    availability: () => (state.available ? { ok: true, needsWake: false } : { ok: false, reason: "The session is closed." }),
    async dispatch(session, message) {
      dispatched.push({ session, id: message.id, text: message.text });
      return state.next === "queued" ? { state: "queued", receipt: message.id } : { state: "refused", reason: "no" };
    },
    // As the real deliveries do: no receipt and no evidence is no sign of it at all.
    observe: (_s, m) => evidence.get(m.id) ?? (m.receipt ? "pending" : "unknown"),
    ...(opts.noTurn
      ? {}
      : {
          async turnActive(session: string) {
            if (state.turnGate) await state.turnGate;
            if (state.turnThrows) throw new Error("registry unreadable");
            return state.turn[session] ?? false;
          },
        }),
  };
  const info = (sessionId: string) => ({ agent: id, sessionId, title: `${id} ${sessionId}`, workspace: sessions[sessionId] ?? null });
  const integration: AgentIntegration = {
    id,
    tools: opts.tools ?? ["whoami", "list_sessions", "send_message", "get_replies"],
    sessions: {
      async eligibility(sessionId): Promise<Eligibility> {
        if (state.gate) await state.gate;
        return sessionId in sessions ? { ok: true, session: info(sessionId) } : { ok: false, reason: "No such session." };
      },
      list: () => Object.keys(sessions).map(info),
    },
    delivery,
  };
  return { integration, dispatched, evidence, state, sessions };
}

/** A gate a test opens when it's ready. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

const who = (agent: string, sessionId: string, workspace: string): AgentSessionPrincipal => ({
  kind: "agent-session",
  agent,
  sessionId,
  workspace,
  evidence: [{ kind: "runtime-corroborated", source: "test" }],
  trust: "corroborated",
});

/** alpha (a1, a2 in P1) is the requester's agent; beta (b2 in P1, b1 in P2) the replier's; gamma can't pull. */
function setup(policy: Partial<MessagingPolicy> = {}) {
  const db = openDb(":memory:");
  const projects = new Projects(db);
  const roots = { P1: (projects.register(P1) as { root: string }).root, P2: (projects.register(P2) as { root: string }).root };
  const access = new AgentAccess(db);
  const alpha = fakeAgent("alpha", { a1: P1, a2: P1 });
  const beta = fakeAgent("beta", { b1: P2, b2: P1 });
  const gamma = fakeAgent("gamma", { g1: P1 }, { tools: ["send_message"] });
  const delta = fakeAgent("delta", { d1: P1 }, { noTurn: true });
  const owners: Record<string, string> = {};
  const integrations = new Integrations({ ownerOf: (agent, id) => owners[`${agent}:${id}`] })
    .register(alpha.integration)
    .register(beta.integration)
    .register(gamma.integration)
    .register(delta.integration);
  let current: MessagingPolicy = { ...DEFAULT_POLICY, enabled: true, firstContactApproval: false, ...policy };
  const deps = { projects, access, policy: () => current };
  const messenger = new Messenger(db, integrations, deps);
  let n = 0;
  const send = (
    from: AgentSessionPrincipal,
    to: { agent: string; sessionId: string } | null,
    text: string,
    more: { replyTo?: string; requireReply?: boolean; replyDelivery?: "native" | "pull"; now?: number } = {},
  ) =>
    messenger.send(
      {
        from,
        presenter: `${from.agent}:${from.sessionId}`,
        idempotencyKey: `k${++n}`,
        to,
        text,
        replyTo: more.replyTo,
        requireReply: more.requireReply,
        replyDelivery: more.replyDelivery,
      },
      more.now,
    );
  const t = {
    db,
    roots,
    projects,
    access,
    alpha,
    beta,
    gamma,
    owners,
    integrations,
    messenger,
    deps,
    send,
    setPolicy: (p: Partial<MessagingPolicy>) => (current = { ...current, ...p }),
    get: (id: string) => messenger.journal.get(id)!,
    pull: (caller: AgentSessionPrincipal, messageId: string, now?: number) => messenger.getReplies({ caller, messageId }, now),
    /** A1 asks B2 with pull, and B2's runtime records the request. */
    async request(more: { requireReply?: boolean; from?: AgentSessionPrincipal; to?: { agent: string; sessionId: string } } = {}) {
      const r = await send(more.from ?? A1, more.to ?? toB2, "please review", { requireReply: more.requireReply ?? true, replyDelivery: "pull" });
      assert.equal(r.state, "queued", r.reason);
      beta.evidence.set(r.id!, "observed");
      messenger.follow();
      assert.equal(messenger.journal.get(r.id!)!.state, "observed");
      return r.id!;
    },
  };
  return t;
}

const A1 = who("alpha", "a1", P1);
const A2 = who("alpha", "a2", P1);
const B1 = who("beta", "b1", P2);
const B2 = who("beta", "b2", P1);
const G1 = who("gamma", "g1", P1);
const D1 = who("delta", "d1", P1);
const toB2 = { agent: "beta", sessionId: "b2" };
const NOT_YOURS = "No message with that id was sent by this session.";

// 1, 4: native default unchanged; an idle requester gets the reply natively at once.

test("pull: without reply_delivery a reply dispatches at once, even to a requester mid-turn", async () => {
  const t = setup();
  t.alpha.state.turn.a1 = true;
  const r = await t.send(A1, toB2, "q", { requireReply: true });
  t.beta.evidence.set(r.id!, "observed");
  t.messenger.follow();
  const reply = await t.send(B2, null, "answer", { replyTo: r.id! });
  assert.equal(reply.state, "queued");
  assert.equal(t.alpha.dispatched.length, 1);
});

test("pull: a requester idle when the reply is accepted gets it natively at once; get_replies shows the state, no text", async () => {
  const t = setup();
  const parent = await t.request();
  const reply = await t.send(B2, null, "answer", { replyTo: parent });
  assert.equal(reply.state, "queued");
  assert.equal(t.alpha.dispatched.length, 1);
  const got = await t.pull(A1, parent);
  assert.equal(got.replies.length, 1);
  assert.equal(got.replies[0].state, "queued");
  assert.equal(got.replies[0].text, undefined);
  assert.match(got.replies[0].note, /after your turn ends/);
});

// 2: capability qualification, from declarations only.

test("pull: an agent that doesn't declare get_replies, or whose delivery can't report turns, can't ask for pull", async () => {
  const t = setup();
  for (const from of [G1, D1]) {
    const r = await t.send(from, toB2, "q", { replyDelivery: "pull" });
    assert.equal(r.state, "denied");
    assert.match(r.reason!, /get_replies/);
  }
  assert.equal(t.beta.dispatched.length, 0);
  const bad = await t.send(A1, toB2, "q", { replyDelivery: "carrier-pigeon" as any });
  assert.equal(bad.state, "denied");
});

test("billing blocks native attempts before approval but preserves an explicit pull without fallback", async () => {
  const t = setup();
  t.alpha.integration.delivery!.nativeBlocked = "Billing unavailable.";
  const refused = await t.send(A1, toB2, "required", { requireReply: true });
  assert.equal(refused.state, "denied");
  assert.match(refused.reason!, /billing/i);
  assert.equal(t.beta.dispatched.length, 0);
  const parent = await t.request();
  assert.match((await t.pull(A1, parent)).note, /Billing blocks/);
  const reply = await t.send(B2, null, "read on demand", { replyTo: parent });
  assert.equal(reply.state, "retrievable");
  await t.messenger.followPulls(Date.now() + PULL_UNKNOWN_FALLBACK_MS + 1);
  assert.equal(t.alpha.dispatched.length, 0);
  assert.match((await t.pull(A1, parent)).replies[0].text!, /read on demand/);
  assert.equal((await t.pull(A1, parent, Date.now() + 31 * 86400000)).replies[0].text, undefined);
  t.setPolicy({ firstContactApproval: true });
  const blocked = await t.send(B2, { agent: "alpha", sessionId: "a2" }, "new turn");
  assert.equal(blocked.state, "denied");
  assert.match(blocked.reason!, /Billing/);
  assert.equal(t.get(blocked.id!).text, null);
  assert.equal(t.alpha.dispatched.length, 0);
});
test("billing-blocked pull replies expire without dispatch on both collection and follower paths", async () => {
  for (const follow of [false, true]) {
    const t = setup({ contentRetentionDays: 1 });
    t.alpha.integration.delivery!.nativeBlocked = "Billing unavailable.";
    const parent = await t.request();
    const reply = await t.send(B2, null, "temporary", { replyTo: parent });
    const expiry = t.get(reply.id!).createdAt + 86400000;
    if (follow) await t.messenger.followPulls(expiry);
    assert.deepEqual((await t.pull(A1, parent, expiry)).replies, []);
    assert.equal(t.get(reply.id!).state, "expired");
    assert.equal(t.get(reply.id!).text, null);
    assert.equal(t.alpha.dispatched.length, 0);
  }
});

test("expiry during permission lookup permanently clears both pending and recovered pull text", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const recovered of [false, true]) {
    const t = setup({ contentRetentionDays: 1 });
    t.alpha.integration.delivery!.nativeBlocked = "Billing unavailable.";
    const parent = await t.request();
    const reply = await t.send(B2, null, "must expire", { replyTo: parent });
    if (recovered) assert.match((await t.pull(A1, parent)).replies[0].text!, /must expire/);
    const gateCheck = gate();
    t.alpha.state.gate = gateCheck.promise;
    const expiration = t.get(reply.id!).createdAt + 86400000;
    ctx.mock.timers.setTime(expiration - 1);
    const collecting = t.pull(A1, parent);
    ctx.mock.timers.setTime(expiration);
    gateCheck.open();
    assert.equal((await collecting).replies[0]?.text, undefined);
    assert.equal(t.get(reply.id!).text, null);
    assert.equal(t.get(reply.id!).state, recovered ? "retrieved" : "expired");
    t.setPolicy({ contentRetentionDays: 30 });
    assert.equal((await t.pull(A1, parent)).replies[0]?.text, undefined);
    assert.equal(t.alpha.dispatched.length, 0);
  }
});

// 3: the core path.

test("pull: mid-turn the reply waits as retrievable, get_replies hands it over framed, and nothing is dispatched later", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "looks good", { replyTo: parent });
  assert.equal(reply.state, "retrievable");
  assert.equal(t.alpha.dispatched.length, 0);

  const got = await t.pull(A1, parent);
  assert.equal(got.request?.state, "observed");
  assert.equal(got.replies.length, 1);
  assert.equal(got.replies[0].id, reply.id);
  assert.equal(got.replies[0].state, "retrieved");
  assert.match(got.replies[0].text!, /<<<agent-message m-/);
  assert.match(got.replies[0].text!, /looks good/);
  assert.equal(t.get(reply.id!).state, "retrieved");

  t.alpha.state.turn.a1 = false;
  await t.messenger.followPulls();
  t.messenger.follow();
  assert.equal(t.alpha.dispatched.length, 0);
  assert.equal(t.get(reply.id!).state, "retrieved");
});

// 5: the fallback.

test("pull: when the turn ends without a pull, the follower dispatches natively exactly once", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "answer", { replyTo: parent });
  await t.messenger.followPulls();
  assert.equal(t.alpha.dispatched.length, 0, "still mid-turn");
  t.alpha.state.turn.a1 = false;
  await t.messenger.followPulls();
  await t.messenger.followPulls();
  assert.equal(t.alpha.dispatched.length, 1);
  assert.equal(t.get(reply.id!).state, "queued");
  const got = await t.pull(A1, parent);
  assert.equal(got.replies[0].text, undefined);
});

// 6: exclusivity, including across a restart.

test("pull: retrieval and fallback racing deliver each reply by exactly one path", async () => {
  for (let round = 0; round < 20; round++) {
    const t = setup();
    const parent = await t.request();
    t.alpha.state.turn.a1 = true;
    const reply = await t.send(B2, null, `answer ${round}`, { replyTo: parent });
    t.alpha.state.turn.a1 = false;
    const order = round % 2 ? [t.messenger.followPulls(), t.pull(A1, parent)] : [t.pull(A1, parent), t.messenger.followPulls()];
    const results = await Promise.all(order);
    const got = results.find((r) => typeof r === "object") as Awaited<ReturnType<typeof t.pull>>;
    const pulled = got.replies.filter((r) => r.text !== undefined).length;
    assert.equal(pulled + t.alpha.dispatched.length, 1, `round ${round}: exactly one path`);
    const state = t.get(reply.id!).state;
    assert.ok(pulled ? state === "retrieved" : state === "queued", state);
  }
});

test("pull: across a restart a retrieved reply is never dispatched and a natively claimed one is never retrieved", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const first = await t.send(B2, null, "one", { replyTo: parent });
  await t.pull(A1, parent);
  const second = await t.send(B2, null, "two", { replyTo: parent });
  // The state a crash leaves after the native claim and before dispatch: claimed, nothing handed over.
  t.db.prepare("UPDATE agent_messages SET state = 'accepted' WHERE id = ?").run(second.id);

  const restarted = new Messenger(t.db, t.integrations, t.deps);
  t.alpha.state.turn.a1 = false;
  restarted.follow();
  await restarted.followPulls();
  assert.equal(t.alpha.dispatched.length, 0, "nothing redispatched");
  assert.equal(restarted.journal.get(first.id!)!.state, "retrieved");
  assert.equal(restarted.journal.get(second.id!)!.state, "uncertain");
  const got = await restarted.getReplies({ caller: A1, messageId: parent });
  assert.ok(got.replies.find((r) => r.id === first.id)?.text, "the retrieved one can still be recovered");
  assert.equal(got.replies.find((r) => r.id === second.id)?.text, undefined);
});

// 7: no timeout while mid-turn; unknown falls back after the bound, as queued (not observed).

test("pull: no timeout while the requester is mid-turn; an unknown turn falls back after the bound, only as queued", async () => {
  const t = setup();
  const parent = await t.request();
  const start = Date.now();
  t.alpha.state.turn.a1 = true;
  const busy = await t.send(B2, null, "busy", { replyTo: parent, now: start });
  await t.messenger.followPulls(start + 120 * MIN);
  assert.equal(t.get(busy.id!).state, "retrievable");

  t.alpha.state.turn.a1 = "unknown";
  await t.messenger.followPulls(start + PULL_UNKNOWN_FALLBACK_MS - MIN);
  assert.equal(t.get(busy.id!).state, "retrievable");
  await t.messenger.followPulls(start + PULL_UNKNOWN_FALLBACK_MS + MIN);
  assert.equal(t.get(busy.id!).state, "queued");
  assert.equal(t.alpha.dispatched.length, 1);
});

// 8: lost response recovery.

test("pull: a lost response is recovered by calling again: same text, no native delivery, one retrieve audit entry", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "secret plan", { replyTo: parent });
  const first = await t.pull(A1, parent);
  const again = await t.pull(A1, parent);
  assert.equal(again.replies[0].text, first.replies[0].text);
  assert.equal(again.replies[0].again, true);
  t.alpha.state.turn.a1 = false;
  await t.messenger.followPulls();
  assert.equal(t.alpha.dispatched.length, 0);
  const audit = t.messenger.audit.recent(500).filter((e) => e.subject === reply.id && e.action === "retrieve");
  assert.equal(audit.length, 1);
  assert.ok(
    t.messenger.audit.recent(500).every((e) => !JSON.stringify(e).includes("secret plan")),
    "audit never holds text",
  );
});

// 9, 10: held replies and Send again take the same branch.

test("pull: a held reply is listed as awaiting approval without text; approved mid-turn it becomes retrievable", async () => {
  const t = setup();
  const parent = await t.request();
  t.setPolicy({ firstContactApproval: true });
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "held words", { replyTo: parent });
  assert.equal(reply.state, "held");
  const listed = await t.pull(A1, parent);
  assert.equal(listed.replies[0].state, "held");
  assert.equal(listed.replies[0].text, undefined);
  assert.match(listed.replies[0].note, /approval/);
  assert.doesNotMatch(JSON.stringify(listed), /first|haven't messaged/i, "no reason is shown");

  const approved = await t.messenger.approve(reply.id!);
  assert.equal(approved.state, "retrievable");
  assert.equal(t.alpha.dispatched.length, 0);
  assert.match((await t.pull(A1, parent)).replies[0].text!, /held words/);
});

test("pull: Send again of a reply goes through the same branch", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.next = "refused";
  const reply = await t.send(B2, null, "again", { replyTo: parent });
  assert.equal(reply.state, "failed");
  t.alpha.state.next = "queued";
  t.alpha.state.turn.a1 = true;
  const resent = await t.messenger.sendAgain(reply.id!, "resend-1");
  assert.equal(resent.state, "retrievable");
  assert.equal(t.alpha.dispatched.length, 1, "only the refused first attempt");
});

// 11: isolation.

test("pull: only the requester's session sees its replies; everyone else gets one answer and nothing more", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  await t.send(B2, null, "answer", { replyTo: parent });
  for (const caller of [B2, A2, B1]) {
    const got = await t.pull(caller, parent);
    assert.equal(got.denied, NOT_YOURS);
    assert.deepEqual(got.replies, []);
    assert.equal(got.request, undefined);
  }
  assert.equal((await t.pull(A1, "m-000000000000")).denied, NOT_YOURS);
  assert.equal(t.get((await t.pull(A1, parent)).replies[0].id).state, "retrieved");
});

test("pull: denied replies are never listed and no reason is ever shown", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  t.setPolicy({ maxChars: 10 });
  const tooLong = await t.send(B2, null, "far too long for the limit", { replyTo: parent });
  assert.equal(tooLong.state, "denied");
  const got = await t.pull(A1, parent);
  assert.deepEqual(got.replies, []);
  assert.doesNotMatch(JSON.stringify(got), /limit|characters/);
});

// 12: current permissions and content, before retrieval and before fallback.

test("pull: retrieval re-checks current permissions; a refusal denies the reply and clears its text", async () => {
  const cases: Array<[string, (t: ReturnType<typeof setup>, exchange: string) => void]> = [
    ["replier revoked", (t) => t.access.revoke({ kind: "session", agent: "beta", sessionId: "b2" })],
    ["requester's agent revoked", (t) => t.access.revoke({ kind: "integration", integration: "alpha" })],
    ["messaging off", (t) => t.setPolicy({ enabled: false })],
    ["exchange stopped", (t, exchange) => t.messenger.stopExchange(exchange)],
    [
      "pair approval withdrawn",
      (t) => {
        t.setPolicy({ firstContactApproval: true });
        t.projects.revokePair("alpha:a1", "beta:b2");
      },
    ],
  ];
  for (const [name, change] of cases) {
    const t = setup();
    const parent = await t.request();
    t.projects.approvePair("alpha:a1", "beta:b2");
    t.alpha.state.turn.a1 = true;
    const reply = await t.send(B2, null, "answer", { replyTo: parent });
    assert.equal(reply.state, "retrievable", name);
    change(t, t.get(parent).exchangeId);
    const got = await t.pull(A1, parent);
    assert.ok(
      got.replies.every((r) => r.text === undefined),
      name,
    );
    // A caller refused at the door leaves the reply waiting; the fallback then re-checks and denies it.
    if (t.get(reply.id!).state === "retrievable") {
      t.alpha.state.turn.a1 = false;
      await t.messenger.followPulls();
    }
    assert.equal(t.alpha.dispatched.length, 0, name);
    const row = t.get(reply.id!);
    assert.equal(row.state, "denied", name);
    assert.equal(row.text, null, name);
  }
});

test("pull: a removed project direction refuses retrieval, and the fallback re-checks the same way", async () => {
  for (const path of ["retrieval", "fallback"] as const) {
    const t = setup();
    t.projects.allow(t.roots.P1, t.roots.P2, true);
    const B1to = { agent: "beta", sessionId: "b1" };
    const parent = await t.request({ to: B1to });
    t.alpha.state.turn.a1 = true;
    const reply = await t.send(B1, null, "answer", { replyTo: parent });
    assert.equal(reply.state, "retrievable");
    t.projects.removeDirection(t.roots.P1, t.roots.P2);
    if (path === "retrieval") await t.pull(A1, parent);
    else {
      t.alpha.state.turn.a1 = false;
      await t.messenger.followPulls();
    }
    assert.equal(t.get(reply.id!).state, "denied", path);
    assert.equal(t.alpha.dispatched.length, 0, path);
  }
});

test("pull: a reply asking for an answer stays retrievable after its sender closes (return channel isn't re-run)", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "answer, then tell me", { replyTo: parent, requireReply: true });
  assert.equal(reply.state, "retrievable");
  t.beta.state.available = false;
  const got = await t.pull(A1, parent);
  assert.match(got.replies[0].text!, /tell me/);
});

// 13: acknowledgement on a retrieved parent.

test("pull: the requester can answer a retrieved reply", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "answer", { replyTo: parent });
  await t.pull(A1, parent);
  const ack = await t.send(A1, null, "thanks", { replyTo: reply.id! });
  assert.equal(ack.state, "queued", ack.reason);
});

// 14: purge and retention.

test("pull: purge fails a retrievable reply and ends recovery; retention keeps a retrievable reply", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const waiting = await t.send(B2, null, "waiting", { replyTo: parent });
  const other = await t.send(B2, null, "another", { replyTo: parent });
  assert.equal(other.state, "retrievable");
  // Retention far in the future: the settled request goes, the waiting replies and their text stay.
  t.messenger.retain(Date.now() + 400 * 24 * 60 * MIN);
  assert.equal(t.get(waiting.id!).state, "retrievable");
  assert.equal(t.get(waiting.id!).text, "waiting");
  t.messenger.purge();
  assert.equal(t.get(other.id!).state, "failed");
  const row = t.get(waiting.id!);
  assert.equal(row.state, "failed");
  assert.equal(row.text, null);
  const got = await t.pull(A1, parent);
  assert.ok(got.replies.every((r) => r.text === undefined));
  assert.ok(t.messenger.audit.recent(500).some((e) => e.action === "purge"));
  t.alpha.state.turn.a1 = false;
  await t.messenger.followPulls();
  assert.equal(t.alpha.dispatched.length, 0);
});

test("pull: purge after retrieval ends recovery without changing the state", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "answer", { replyTo: parent });
  await t.pull(A1, parent);
  t.messenger.purge();
  const got = await t.pull(A1, parent);
  assert.equal(got.replies[0].text, undefined);
  assert.equal(t.get(reply.id!).state, "retrieved");
});

// 15: bounded polling.

test("pull: polling is bounded: stop after three answers with nothing new, refused past twenty calls", async () => {
  const t = setup();
  const parent = await t.request();
  const now = Date.now();
  const a = await t.pull(A1, parent, now);
  const b = await t.pull(A1, parent, now + 1);
  assert.equal(a.stop, undefined);
  assert.equal(b.stop, undefined);
  const c = await t.pull(A1, parent, now + 2);
  assert.equal(c.stop, true);
  assert.match(c.note, /end your turn/);

  // Something new resets the count.
  t.alpha.state.turn.a1 = true;
  await t.send(B2, null, "answer", { replyTo: parent });
  const d = await t.pull(A1, parent, now + 3);
  assert.equal(d.stop, undefined);
  assert.equal(d.replies.length, 1);

  let refused: Awaited<ReturnType<typeof t.pull>> | undefined;
  for (let i = 0; i < 25 && !refused; i++) {
    const r = await t.pull(A1, parent, now + 10 + i);
    if (r.retryAfterMs) refused = r;
  }
  assert.ok(refused, "refused past the cap");
  assert.ok(refused.retryAfterMs! > 0);
  assert.deepEqual(refused.replies, []);
  const fresh = await t.pull(A1, parent, now + 11 * MIN);
  assert.equal(fresh.retryAfterMs, undefined);
});

// 16: subordinate callers, schema.

test("pull: a subordinate caller is refused; the schema is new enough that older engines refuse the ledger", async () => {
  const t = setup();
  const parent = await t.request();
  t.owners["alpha:a1"] = "alpha:a2";
  const got = await t.pull(A1, parent);
  assert.ok(got.denied);
  assert.deepEqual(got.replies, []);
  assert.ok(SCHEMA_VERSION >= 9);
});

// 17: tools, declared per integration.

test("pull: the tools: send_message takes reply_delivery; get_replies is declared by Claude Code and Codex, which report turns", async () => {
  const t = setup();
  const view = new SessionView(t.integrations, t.projects, t.access);
  const deps = { messenger: t.messenger, view, integrations: t.integrations, policy: () => DEFAULT_POLICY };
  const send = sendMessageTool(deps);
  assert.ok((send.inputSchema as any).properties.reply_delivery);
  const pull = getRepliesTool(deps);
  assert.equal(pull.name, "get_replies");
  assert.deepEqual((pull.inputSchema as any).required, ["message_id"]);
  assert.match(pull.description, /end your turn/i);

  const db = openDb(":memory:");
  const channel = new ClaudeChannel(folder("channel"));
  for (const integration of [claudeIntegration(channel), codexIntegration(db)]) {
    assert.ok(toolAllowed(integration, "get_replies"), integration.id);
    assert.equal(typeof integration.delivery?.turnActive, "function", integration.id);
  }
  assert.equal(toolAllowed(t.gamma.integration, "get_replies"), false);
});

// The two shipped adapters report turns from their runtimes' own state.

test("pull: Claude Code is mid-turn when busy or waiting on the user; unknown when its registry can't be read", async () => {
  const live = new Map([
    ["busy", { pid: 1, sessionId: "busy", status: "running" as const }],
    ["asking", { pid: 2, sessionId: "asking", status: "waiting" as const }],
    ["idle", { pid: 3, sessionId: "idle", status: "idle" as const }],
  ]);
  const unavailable = new Map([["unchecked", { pid: 4, reason: "timed out", retryAfterMs: 2000 }]]);
  const integration = claudeIntegration(new ClaudeChannel(folder("claude-turns")), { sessions: () => ({ live, unavailable }) });
  const turn = (id: string) => integration.delivery!.turnActive!(id);
  assert.equal(await turn("busy"), true);
  assert.equal(await turn("asking"), true);
  assert.equal(await turn("idle"), false);
  assert.equal(await turn("gone"), false);
  assert.equal(await turn("unchecked"), "unknown");
  // A registry read only in part (a file being rewritten): a session's absence proves nothing.
  const partial = claudeIntegration(new ClaudeChannel(folder("claude-partial")), { sessions: () => ({ live, unavailable, incomplete: true }) });
  assert.equal(await partial.delivery!.turnActive!("gone"), "unknown");
  assert.equal(await partial.delivery!.turnActive!("idle"), false);
});

test("pull: Codex is mid-turn by its rollout; a thread no app holds isn't; no turn event or a stale open turn is unknown", async () => {
  const db = openDb(":memory:");
  const thread = "01a23fff-d0ed-7c52-b318-1a01948dbf1f";
  const file = join(folder("codex-turns"), "rollout.jsonl");
  const { writeFileSync, utimesSync } = await import("node:fs");
  writeFileSync(file, "{}\n");
  db.prepare("INSERT INTO sessions (key, agent, session_id, file, updated_at) VALUES (?, 'codex', ?, ?, ?)").run(`codex:${thread}`, thread, file, Date.now());
  const state = { held: true as boolean | "unknown", open: true as boolean | null };
  const delivery = codexIntegration(db, { threadOpen: () => state.held, turnOpen: () => state.open, canSend: () => true }).delivery!;
  const turn = () => delivery.turnActive!(thread);
  assert.equal(await turn(), true);
  state.open = false;
  assert.equal(await turn(), false);
  state.open = null;
  assert.equal(await turn(), "unknown");
  state.open = true;
  const old = (Date.now() - 31 * MIN) / 1000;
  utimesSync(file, old, old);
  assert.equal(await turn(), true, "an open turn is mid-turn however long its rollout has been quiet");
  state.held = false;
  assert.equal(await turn(), false);
  state.held = "unknown";
  assert.equal(await turn(), "unknown");
  assert.equal(await delivery.turnActive!("not-a-thread"), false);
});

// From the code review: ordering on writes, isolation of a bad row, and the re-check's facts.

test("pull: a crash while the requester's turn is looked up leaves the reply retrievable, and the restart delivers it once", async () => {
  const t = setup();
  const parent = await t.request();
  const g = gate();
  t.alpha.state.turnGate = g.promise;
  const pending = t.send(B2, null, "answer", { replyTo: parent }); // waits in the turn lookup, after its commit
  await new Promise((r) => setTimeout(r, 5));
  const id = (t.db.prepare("SELECT id FROM agent_messages WHERE reply_to = ?").get(parent) as { id: string }).id;
  assert.equal(t.get(id).state, "retrievable", "committed retrievable before any wait");
  // "Crash": a new engine on the same ledger, while the first is still waiting.
  const restarted = new Messenger(t.db, t.integrations, t.deps);
  restarted.follow();
  assert.equal(t.get(id).state, "retrievable", "the restart pass doesn't take it for a lost dispatch");
  t.alpha.state.turnGate = null;
  await restarted.followPulls();
  g.open();
  await pending;
  assert.equal(t.alpha.dispatched.length, 1, "delivered once, by whichever claimed it");
});

test("pull: a purge while the turn is looked up stops the native send; a purge during recovery ends it", async () => {
  const t = setup();
  const parent = await t.request();
  const g = gate();
  t.alpha.state.turnGate = g.promise;
  const pending = t.send(B2, null, "purged before it went", { replyTo: parent });
  await new Promise((r) => setTimeout(r, 5));
  t.messenger.purge();
  t.alpha.state.turnGate = null;
  g.open();
  await pending;
  assert.equal(t.alpha.dispatched.length, 0);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE text IS NOT NULL AND reply_to = ?").get(parent)!.n, 0);

  const u = setup();
  const p2 = await u.request();
  u.alpha.state.turn.a1 = true;
  await u.send(B2, null, "recover me", { replyTo: p2 });
  await u.pull(A1, p2);
  const h = gate();
  u.alpha.state.gate = h.promise;
  const recovering = u.pull(A1, p2);
  await new Promise((r) => setTimeout(r, 5));
  u.messenger.purge();
  u.alpha.state.gate = null;
  h.open();
  const got = await recovering;
  assert.equal(got.replies[0].text, undefined, "purged during the wait: not shown");
});

test("pull: deferred checks interleave both ways and still deliver each reply by exactly one path", async () => {
  for (const first of ["pull", "fallback"] as const) {
    const t = setup();
    const parent = await t.request();
    t.alpha.state.turn.a1 = true;
    const reply = await t.send(B2, null, "answer", { replyTo: parent });
    t.alpha.state.turn.a1 = false;
    const g = gate();
    t.alpha.state.gate = g.promise;
    t.alpha.state.turnGate = g.promise;
    const a = first === "pull" ? t.pull(A1, parent) : t.messenger.followPulls();
    const b = first === "pull" ? t.messenger.followPulls() : t.pull(A1, parent);
    await new Promise((r) => setTimeout(r, 5));
    t.alpha.state.gate = null;
    t.alpha.state.turnGate = null;
    g.open();
    const results = await Promise.all([a, b]);
    const got = results.find((r) => typeof r === "object") as Awaited<ReturnType<typeof t.pull>>;
    const pulled = got.replies.filter((r) => r.text !== undefined && !r.again).length;
    assert.equal(pulled + t.alpha.dispatched.length, 1, first);
    assert.ok(["retrieved", "queued"].includes(t.get(reply.id!).state));
  }
});

test("pull: one reply that fails its fallback doesn't hold up the others", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const first = await t.send(B2, null, "one", { replyTo: parent });
  const second = await t.send(B2, null, "two", { replyTo: parent });
  t.alpha.state.turn.a1 = false;
  // The first row's check throws inside the transaction.
  const original = t.projects.place.bind(t.projects);
  let calls = 0;
  t.projects.place = ((...args: Parameters<typeof original>) => {
    if (calls++ === 0) throw new Error("disk hiccup");
    return original(...args);
  }) as typeof t.projects.place;
  await t.messenger.followPulls();
  assert.equal(t.get(first.id!).state, "retrievable", "left for the next pass");
  assert.equal(t.get(second.id!).state, "queued");
  await t.messenger.followPulls();
  assert.equal(t.get(first.id!).state, "queued");
  assert.equal(t.alpha.dispatched.length, 2);
});

test("pull: the re-check places the replier where it is now, and doesn't re-run the reply's own reply-delivery check", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "answer", { replyTo: parent });
  // The replier moved to project two, which may not message project one: refused on its current place.
  t.beta.sessions.b2 = P2;
  const got = await t.pull(A1, parent);
  assert.equal(got.replies[0]?.text, undefined);
  assert.equal(t.get(reply.id!).state, "denied");

  const u = setup();
  const p2 = await u.request();
  u.alpha.state.turn.a1 = true;
  // A reply that itself asks for pull, from an agent that later stops offering get_replies, is still delivered.
  const r2 = await u.send(B2, null, "answer, pull mine", { replyTo: p2, replyDelivery: "pull" });
  assert.equal(r2.state, "retrievable");
  (u.beta.integration as { tools?: string[] }).tools = ["send_message"];
  assert.match((await u.pull(A1, p2)).replies[0].text!, /pull mine/);
});

test("pull: polling never says stop while a reply is still waiting to be handed over", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  await t.send(B2, null, "answer", { replyTo: parent });
  const now = Date.now();
  // The requester's own session can't be checked now: the reply stays waiting, call after call.
  t.alpha.state.turnThrows = true;
  const eligibility = t.alpha.integration.sessions!.eligibility;
  t.alpha.integration.sessions!.eligibility = async () => ({ ok: false, unavailable: true, reason: "lookup timed out", retryAfterMs: 1000 });
  for (let i = 0; i < 5; i++) {
    const r = await t.pull(A1, parent, now + i);
    assert.equal(r.stop, undefined, `call ${i}`);
    assert.equal(r.replies[0].state, "retrievable");
  }
  t.alpha.integration.sessions!.eligibility = eligibility;
  assert.match((await t.pull(A1, parent, now + 10)).replies[0].text!, /answer/);
});

// From Codex's review: every native path re-checks after its wait; one answer is decided in one transaction.

test("pull: revoked while the idle requester's turn is looked up, the reply isn't sent", async () => {
  const t = setup();
  const parent = await t.request();
  const g = gate();
  t.alpha.state.turnGate = g.promise;
  const pending = t.send(B2, null, "must not go", { replyTo: parent });
  await new Promise((r) => setTimeout(r, 5));
  t.access.revoke({ kind: "session", agent: "beta", sessionId: "b2" });
  t.alpha.state.turnGate = null;
  g.open();
  const r = await pending;
  assert.equal(t.alpha.dispatched.length, 0);
  assert.equal(t.get(r.id!).state, "denied");
  assert.equal(t.get(r.id!).text, null);
});

test("pull: a replier whose session can't be checked now isn't placed by its old workspace; decided once it can be", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "answer", { replyTo: parent });
  const eligibility = t.beta.integration.sessions!.eligibility;
  t.beta.integration.sessions!.eligibility = async () => ({ ok: false, unavailable: true, reason: "lookup timed out", retryAfterMs: 1000 });
  const got = await t.pull(A1, parent);
  assert.equal(got.replies[0].text, undefined);
  assert.equal(t.get(reply.id!).state, "retrievable");
  t.alpha.state.turn.a1 = false;
  await t.messenger.followPulls();
  assert.equal(t.get(reply.id!).state, "retrievable", "nor sent natively");
  t.beta.integration.sessions!.eligibility = eligibility;
  await t.messenger.followPulls();
  assert.equal(t.get(reply.id!).state, "queued");
});

test("pull: two replies, a purge while the second is looked up: neither text goes out", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  await t.send(B2, null, "first", { replyTo: parent });
  await t.send(B2, null, "second", { replyTo: parent });
  const g = gate();
  let calls = 0;
  const eligibility = t.beta.integration.sessions!.eligibility;
  t.beta.integration.sessions!.eligibility = async (id) => {
    if (++calls === 2) {
      t.messenger.purge();
      await g.promise;
    }
    return eligibility(id);
  };
  const pending = t.pull(A1, parent);
  await new Promise((r) => setTimeout(r, 5));
  g.open();
  const got = await pending;
  assert.ok(
    got.replies.every((r) => r.text === undefined),
    JSON.stringify(got.replies),
  );
});

test("pull: the native claim keeps the reply's first acceptance time (no new rate charge)", async () => {
  const t = setup();
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "answer", { replyTo: parent });
  const before = (t.db.prepare("SELECT accepted_at AS a FROM agent_messages WHERE id = ?").get(reply.id!) as { a: number }).a;
  assert.ok(before > 0);
  t.alpha.state.turn.a1 = false;
  await t.messenger.followPulls(Date.now() + 60_000);
  const afterAt = (t.db.prepare("SELECT accepted_at AS a FROM agent_messages WHERE id = ?").get(reply.id!) as { a: number }).a;
  assert.equal(t.get(reply.id!).state, "queued");
  assert.equal(afterAt, before);
});

for (const spacing of [0, 1]) {
  test(`pull: a reply handed over in a lost answer is listed again before older handed-over ones (${spacing} ms spacing)`, async () => {
    const t = setup({ exchangeBudget: 50, sendsPerMinute: 60 });
    const parent = await t.request();
    t.alpha.state.turn.a1 = true;
    const start = Date.now();
    const sent = new Map<string, string>();
    for (let i = 0; i < 22; i++) {
      const text = `answer ${i}`;
      const r = await t.send(B2, null, text, { replyTo: parent, now: start + i * spacing });
      assert.ok(r.id);
      sent.set(r.id, text);
    }
    assert.equal(sent.size, 22);
    const now = start + 1000;
    const first = (await t.pull(A1, parent, now)).replies;
    const second = (await t.pull(A1, parent, now + spacing)).replies; // simulate losing this response
    assert.equal(first.length, 20);
    assert.equal(second.length, 20);
    assert.ok(first.every((r) => r.state === "retrieved" && !r.again));
    const lost = second.filter((r) => !r.again);
    assert.equal(lost.length, 2);
    assert.deepEqual(new Set([...first, ...lost].map((r) => r.id)), new Set(sent.keys()), "every reply handed over fresh exactly once");
    const restarted = new Messenger(t.db, t.integrations, t.deps);
    const again = (await restarted.getReplies({ caller: A1, messageId: parent }, now + 2)).replies;
    assert.equal(again.length, 20);
    assert.deepEqual(new Set(again.slice(0, 2).map((r) => r.id)), new Set(lost.map((r) => r.id)), "both lost replies precede older handovers");
    for (const reply of lost) {
      const replay = again.find((r) => r.id === reply.id);
      assert.ok(replay?.again, "the lost one is shown again");
      assert.equal(replay.state, "retrieved");
      assert.ok(reply.text?.split("\n").includes(sent.get(reply.id)!));
      assert.equal(replay.text, reply.text, "full original framed text");
    }
    t.alpha.state.turn.a1 = false;
    await restarted.followPulls(now + 3);
    assert.deepEqual(t.alpha.dispatched, [], "no native delivery after pull");
  });
}

test("pull: Codex's turn is read past a long turn's output, and from what was appended since", async () => {
  const { writeFileSync, appendFileSync } = await import("node:fs");
  const file = join(folder("codex-long"), "rollout.jsonl");
  const event = (type: string) => `{"type":"event_msg","payload":{"type":"${type}"}}
`;
  const noise = `{"type":"response_item","payload":{"text":"${"x".repeat(1000)}"}}
`;
  writeFileSync(file, event("task_complete") + event("task_started") + noise.repeat(600)); // ~600 KB after it
  assert.equal(codexTurnOpen(file), true);
  appendFileSync(file, noise.repeat(300));
  assert.equal(codexTurnOpen(file), true, "nothing new: still open");
  appendFileSync(file, event("task_complete"));
  assert.equal(codexTurnOpen(file), false);
  appendFileSync(file, noise.repeat(400));
  assert.equal(codexTurnOpen(file), false);
});
test("contact: pull and native fallback require the same revision or a current explicit pair", async () => {
  for (const native of [true, false])
    for (const mode of ["same", "regrant", "explicit", "manual"]) {
      const t = setup({ firstContactApproval: true }),
        c = t.projects.consents;
      const add = () => assert.ok(c.add(c.preview(P1)!.confirmation));
      add();
      const parent = await t.request();
      t.alpha.state.turn.a1 = true;
      const reply = await t.send(B2, null, "answer", { replyTo: parent });
      assert.equal(reply.state, "retrievable");
      if (mode !== "same") c.remove(c.list()[0].revision);
      if (mode === "regrant") add();
      if (mode === "explicit" || mode === "manual") t.projects.approvePair("alpha:a1", "beta:b2");
      if (mode === "manual") t.projects.revokePair("beta:b2", "alpha:a1");
      if (native) {
        t.alpha.state.turn.a1 = false;
        await t.messenger.followPulls();
      } else await t.pull(A1, parent);
      const ok = mode === "same" || mode === "explicit";
      assert.equal(t.get(reply.id!).state, ok ? (native ? "queued" : "retrieved") : "denied", mode);
      assert.equal(t.alpha.dispatched.length, native && ok ? 1 : 0);
    }
});
test("contact: a missing replier cannot use a stored project grant and does not imply withdrawal", async () => {
  const t = setup({ firstContactApproval: true }),
    c = t.projects.consents;
  assert.ok(c.add(c.preview(P1)!.confirmation));
  const parent = await t.request();
  t.alpha.state.turn.a1 = true;
  const reply = await t.send(B2, null, "answer", { replyTo: parent });
  assert.equal(reply.state, "retrievable");
  t.beta.integration.sessions!.eligibility = () => ({ ok: false, reason: "ended" });
  await t.pull(A1, parent);
  const denied = t.get(reply.id!);
  assert.equal(denied.state, "denied");
  assert.match(denied.reason!, /could not be verified/);
  assert.equal(c.list().length, 1);
});
