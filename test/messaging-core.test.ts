import { handleMessagingWorkbench } from "../src/messaging/workbench-api.ts";
// The messaging core (docs/stage-7-design.md §7.4–§7.6, §7.9) and milestone 3's
// automated acceptance cases (§12): guards, limiters with all-or-nothing
// reservation, the dispatch transaction, held messages, genuine replies,
// idempotency, restart recovery, retention and purge, and the policy file.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { contentProblem } from "../src/messaging/guards.ts";
import { type AgentIntegration, type Delivery, type Eligibility, Integrations, type Observation, type Unavailable } from "../src/messaging/integration.ts";
import { ENGINE_SENDERS, type MessageEvent, Messenger } from "../src/messaging/messenger.ts";
import { applyChange, DEFAULT_POLICY, type MessagingPolicy, normalizePolicy, PolicyStore, policyPath } from "../src/messaging/policy.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { Projects } from "../src/messaging/projects.ts";
import { SessionView } from "../src/messaging/session-view.ts";
import type { AgentTool } from "../src/messaging/agent-tools.ts";
import { handleAgentApi } from "../src/messaging/agent-api.ts";
import { listSessionsTool, sendMessageTool } from "../src/messaging/messaging-tools.ts";
import type { WorkbenchMessage } from "../src/messaging/workbench-types.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { workbenchIntegrations } from "../src/messaging/integrations/index.ts";
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

const root = mkdtempSync(join(tmpdir(), "ac-core-"));
after(() => rmSync(root, { recursive: true, force: true }));
const folder = (name: string) => {
  const p = join(root, name);
  mkdirSync(p, { recursive: true });
  return p;
};
const P1 = folder("project-one");
const P2 = folder("project-two");
const LOOSE = folder("not-a-project");

const DAY = 24 * 60 * 60_000;

/**
 * A test-only agent: a SessionSource from a table of sessions (id → workspace), and a Delivery that records
 * dispatches and answers observe from a script. Registered like any integration: nothing in the core knows it.
 */
function fakeAgent(
  id: string,
  sessions: Record<string, string | null>,
  opts: { available?: boolean; needsWake?: boolean; maxChars?: number; noDelivery?: boolean } = {},
) {
  const dispatched: Array<{ session: string; id: string; text: string }> = [];
  const purged: string[] = [];
  const evidence = new Map<string, Observation>();
  const state = { next: "queued" as "queued" | "refused" | "uncertain" | "throw", available: opts.available ?? true, unavailable: false };
  const delivery: Delivery = {
    maxChars: opts.maxChars,
    availability: () => (state.available ? { ok: true, needsWake: Boolean(opts.needsWake) } : { ok: false, reason: "The session is closed." }),
    async dispatch(session, message) {
      if (state.next === "throw") throw new Error("crashed");
      dispatched.push({ session, id: message.id, text: message.text });
      if (state.next === "queued") return { state: "queued", receipt: message.id };
      return state.next === "refused" ? { state: "refused", reason: "no" } : { state: "uncertain", reason: "maybe" };
    },
    observe: (_s, m) => evidence.get(m.id) ?? "pending",
    purge: (_session, id) => purged.push(id),
  };
  const info = (sessionId: string) => ({ agent: id, sessionId, title: `${id} ${sessionId}`, workspace: sessions[sessionId] ?? null });
  const integration: AgentIntegration = {
    id,
    sessions: {
      eligibility(sessionId): Eligibility {
        if (state.unavailable) return { ok: false, unavailable: true, reason: "The process lookup timed out.", retryAfterMs: 2000 };
        return sessionId in sessions ? { ok: true, session: info(sessionId) } : { ok: false, reason: "No such session." };
      },
      list: () => Object.keys(sessions).map(info),
    },
    ...(opts.noDelivery ? {} : { delivery }),
  };
  return { integration, dispatched, evidence, purged, state };
}

const who = (agent: string, sessionId: string, workspace: string | null): AgentSessionPrincipal => ({
  kind: "agent-session",
  agent,
  sessionId,
  workspace,
  evidence: [{ kind: "runtime-corroborated", source: "test" }],
  trust: "corroborated",
});

/** Two agents: alpha (a1 in P1, a2 in P1, a9 in no project) and beta (b1 in P2, b2 in P1). Messaging on, no first-contact approval. */
function setup(policy: Partial<MessagingPolicy> = {}, extra: AgentIntegration[] = [], owners: Record<string, string | Unavailable> = {}) {
  const db = openDb(":memory:");
  const projects = new Projects(db);
  // Directions name projects by their canonical root (an 8.3 temp path, e.g. on CI, isn't one).
  const root = (folder: string) => {
    const r = projects.register(folder);
    assert.ok(r.ok);
    return (r as { root: string }).root;
  };
  const ids = { P1: root(P1), P2: root(P2) };
  const access = new AgentAccess(db);
  const alpha = fakeAgent("alpha", { a1: P1, a2: P1, a9: LOOSE });
  const beta = fakeAgent("beta", { b1: P2, b2: P1 });
  const integrations = new Integrations({ ownerOf: (agent, id) => owners[`${agent}:${id}`] }).register(alpha.integration).register(beta.integration);
  for (const i of extra) integrations.register(i);
  let current: MessagingPolicy = { ...DEFAULT_POLICY, enabled: true, firstContactApproval: false, ...policy };
  const messenger = new Messenger(db, integrations, { projects, access, policy: () => current });
  const events: MessageEvent[] = [];
  messenger.on("message", (e) => events.push(e));
  let n = 0;
  const send = (
    from: AgentSessionPrincipal,
    to: { agent: string; sessionId: string } | null,
    text: string,
    more: { key?: string; replyTo?: string; requireReply?: boolean; now?: number } = {},
  ) =>
    messenger.send(
      {
        from,
        presenter: `${from.agent}:${from.sessionId}`,
        idempotencyKey: more.key ?? `k${++n}`,
        to,
        text,
        replyTo: more.replyTo,
        requireReply: more.requireReply,
      },
      more.now,
    );
  /** The recipient's runtime records the message; the follower settles it. */
  const deliver = (agent: ReturnType<typeof fakeAgent>, id: string) => {
    agent.evidence.set(id, "observed");
    messenger.follow();
    assert.equal(messenger.journal.get(id)!.state, "observed");
  };
  return {
    db,
    ids,
    projects,
    access,
    alpha,
    beta,
    integrations,
    messenger,
    events,
    send,
    deliver,
    setPolicy: (p: Partial<MessagingPolicy>) => (current = { ...current, ...p }),
  };
}

/** The sender is told only that the session is out of reach; the user's audit log keeps the precise cause. */
function unreachable(t: ReturnType<typeof setup>, r: { id: string | null; reason?: string }, detail: RegExp) {
  assert.equal(r.reason, "That session isn't one this session can reach.");
  const entry = t.messenger.audit.recent(500).find((e) => e.subject === r.id);
  assert.ok(entry, "audited");
  assert.match(entry.reason!, detail);
}

const A1 = who("alpha", "a1", P1);
const A2 = who("alpha", "a2", P1);
const A9 = who("alpha", "a9", LOOSE);
const B1 = who("beta", "b1", P2);
const B2 = who("beta", "b2", P1);
const toA1 = { agent: "alpha", sessionId: "a1" };
const toB1 = { agent: "beta", sessionId: "b1" };
const toB2 = { agent: "beta", sessionId: "b2" };

// ---- the transaction and the follower ----

test("messenger: journaled before dispatch, followed to observed, idempotent, events carry ids not text", async () => {
  const t = setup();
  const r = await t.messenger.send({ from: A1, presenter: "alpha:a1", idempotencyKey: "k1", to: toB2, text: "hello", fromTitle: "T" });
  assert.equal(r.state, "queued");
  assert.match(r.id!, /^m-[0-9a-f]{12}$/);
  assert.equal(t.beta.dispatched.length, 1);
  assert.match(t.beta.dispatched[0].text, /from alpha · "T"/);
  // The same request again: the first result, nothing sent twice.
  const again = await t.messenger.send({ from: A1, presenter: "alpha:a1", idempotencyKey: "k1", to: toB2, text: "hello" });
  assert.equal(again.id, r.id);
  assert.equal(t.beta.dispatched.length, 1);
  t.deliver(t.beta, r.id!);
  assert.deepEqual(
    t.events.map((e) => e.type),
    ["accepted", "queued", "observed"],
  );
  assert.ok(t.events.every((e) => e.schema === "message-event/1" && !("text" in e) && e.to.sessionId === "b2"));
  // The exchange and its participants, and an audit entry without text.
  const m = t.messenger.journal.get(r.id!)!;
  assert.equal(m.exchangeId, m.id);
  assert.deepEqual(t.messenger.exchanges.participants(m.exchangeId), [
    { agent: "alpha", sessionId: "a1" },
    { agent: "beta", sessionId: "b2" },
  ]);
  assert.equal(t.messenger.exchanges.get(m.exchangeId)!.used, 1);
  const audit = t.messenger.audit.recent();
  assert.equal(audit[0].action, "send");
  assert.equal(audit[0].outcome, "accepted");
  assert.ok(!JSON.stringify(audit).includes("hello"));
});

test("messenger: denials are journaled with their reason: itself, no delivery, unavailable, needs waking, bad content, over a limit", async () => {
  const sleepy = fakeAgent("sleepy", { s1: P1 }, { needsWake: true });
  const closed = fakeAgent("closed", { c1: P1 }, { available: false });
  const small = fakeAgent("small", { m1: P1 }, { maxChars: 10 });
  const t = setup({ maxChars: 20 }, [sleepy.integration, closed.integration, small.integration]);
  const deniedTo = async (to: { agent: string; sessionId: string }, text: unknown) => {
    const r = await t.send(A1, to, text as string);
    assert.equal(r.state, "denied");
    assert.ok(r.id, "a denial is journaled");
    return r;
  };
  const reason = async (to: { agent: string; sessionId: string }, text: unknown) => (await deniedTo(to, text)).reason!;
  assert.match(await reason(toA1, "hi"), /itself/);
  unreachable(t, await deniedTo({ agent: "nobody", sessionId: "x" }, "hi"), /can't receive/);
  assert.match(await reason({ agent: "closed", sessionId: "c1" }, "hi"), /closed/);
  assert.match(await reason({ agent: "sleepy", sessionId: "s1" }, "hi"), /don't wake/);
  unreachable(t, await deniedTo({ agent: "beta", sessionId: "nope" }, "hi"), /No such session/);
  assert.match(await reason({ agent: "small", sessionId: "m1" }, "x".repeat(11)), /over the limit of 10/); // the recipient's own limit
  assert.match(await reason(toB2, "x".repeat(21)), /over the limit of 20/); // the configured limit
  assert.match(await reason(toB2, "a\0b"), /NUL/);
  assert.match(await reason(toB2, "  "), /Nothing/);
  assert.equal(contentProblem(42, 10), "The message must be text.");
  // A request refused for its content doesn't keep the text; nothing was dispatched.
  const denied = t.messenger.journal.recent();
  assert.equal(denied.length, 9);
  assert.ok(denied.every((m) => m.state === "denied"));
  assert.equal(denied.find((m) => m.reason?.includes("NUL"))!.text, null);
  assert.equal(t.beta.dispatched.length + small.dispatched.length + sleepy.dispatched.length, 0);
});

test("messenger: restart recovery looks for evidence and never redispatches; uncertain can later turn observed", async () => {
  const t = setup();
  const base = {
    exchangeId: "",
    grantSession: "p",
    from: A1,
    to: toB2,
    text: "t",
    replyTo: null,
    resendOf: null,
    requireReply: false,
    state: "accepted" as const,
    createdAt: Date.now(),
  };
  // Crashes between journaling and recording the dispatch, written by hand as "accepted".
  const lost = t.messenger.journal.insert({ ...base, id: "m-aaaaaaaaaaaa", exchangeId: "m-aaaaaaaaaaaa", idempotencyKey: "x" });
  const seen = t.messenger.journal.insert({ ...base, id: "m-bbbbbbbbbbbb", exchangeId: "m-bbbbbbbbbbbb", idempotencyKey: "y" });
  const gone = t.messenger.journal.insert({ ...base, id: "m-cccccccccccc", exchangeId: "m-cccccccccccc", idempotencyKey: "z" });
  t.beta.evidence.set(seen.id, "pending"); // the recipient has it waiting
  t.beta.evidence.set(gone.id, "unknown"); // no trace either way
  t.beta.evidence.set(lost.id, "observed");
  // The engine starts again.
  const second = new Messenger(t.db, t.integrations, { projects: t.projects, access: t.access });
  assert.equal(second.follow(), 3);
  assert.equal(second.journal.get(lost.id)!.state, "observed");
  assert.equal(second.journal.get(seen.id)!.state, "queued");
  assert.equal(second.journal.get(gone.id)!.state, "uncertain");
  assert.match(second.journal.get(gone.id)!.reason!, /may or may not have arrived/);
  assert.equal(t.beta.dispatched.length, 0); // nothing sent again
  // Evidence turns up later: upgraded, never resent.
  t.beta.evidence.set(gone.id, "observed");
  second.follow();
  assert.equal(second.journal.get(gone.id)!.state, "observed");
  assert.equal(second.journal.get(gone.id)!.reason, null);
  assert.equal(t.beta.dispatched.length, 0);
  // An id collision fails rather than overwrites.
  assert.throws(() => t.messenger.journal.insert({ ...base, id: lost.id, exchangeId: lost.id, idempotencyKey: "other" }));
  assert.equal(t.messenger.journal.get(lost.id)!.idempotencyKey, "x");
});

test("messenger: an uncertain message whose client then definitely refuses it has failed, with the client's reason", async () => {
  const t = setup();
  t.beta.state.next = "queued";
  const sent = await t.send(A1, toB2, "t");
  const id = sent.id!;
  assert.equal(sent.state, "queued");
  // Its evidence can't be found for a moment, and is back: the client hasn't decided yet.
  t.beta.evidence.set(id, "unknown");
  assert.equal(t.messenger.follow(), 1);
  assert.equal(t.messenger.journal.get(id)!.state, "uncertain");
  t.beta.evidence.set(id, "pending");
  assert.equal(t.messenger.follow(), 0);
  assert.equal(t.messenger.journal.get(id)!.state, "uncertain");
  // Then the client says that it did not run it. That is taken in, also by an engine that starts later.
  t.beta.evidence.set(id, { failed: "The prompt expired." });
  const second = new Messenger(t.db, t.integrations, { projects: t.projects, access: t.access });
  assert.equal(second.follow(), 1);
  assert.deepEqual([second.journal.get(id)!.state, second.journal.get(id)!.reason], ["failed", "The prompt expired."]);
  // What failed stays so, whatever is found afterwards, and nothing was sent again.
  t.beta.evidence.set(id, "observed");
  assert.equal(second.follow(), 0);
  assert.equal(second.journal.get(id)!.state, "failed");
  assert.equal(t.beta.dispatched.length, 1);
});

test("messenger: a refused dispatch fails, an unclear or crashed one is uncertain", async () => {
  const t = setup();
  t.beta.state.next = "refused";
  assert.equal((await t.send(A1, toB2, "t")).state, "failed");
  t.beta.state.next = "uncertain";
  assert.equal((await t.send(A1, toB2, "t")).state, "uncertain");
  t.beta.state.next = "throw";
  const crashed = await t.send(A1, toB2, "t");
  assert.equal(crashed.state, "uncertain");
  assert.match(crashed.reason!, /partway: crashed/);
});

test("messenger: a check that can't be made now refuses only for now: nothing journaled, the same key works later", async () => {
  const t = setup();
  t.beta.state.unavailable = true;
  const r = await t.send(A1, toB2, "t", { key: "same" });
  assert.equal(r.unavailable, true);
  assert.equal(r.retryAfterMs, 2000);
  assert.equal(r.id, null);
  // Said the same way for any session, so a lookup failure reveals nothing about one out of reach.
  assert.equal(r.reason, "That session couldn't be checked now. Try again shortly.");
  assert.equal((await t.send(A1, toB1, "t")).reason, r.reason);
  assert.equal(t.messenger.journal.recent().length, 0);
  t.beta.state.unavailable = false;
  const later = await t.send(A1, toB2, "t", { key: "same" });
  assert.equal(later.state, "queued");
});

// ---- authorization ----

test("acceptance: directional cross-project authorization, and replies along it", async () => {
  const t = setup();
  // No direction: A (P1) can't start an exchange with B (P2), nor B with A.
  unreachable(t, await t.send(A1, toB1, "hi"), /isn't allowed to message/);
  t.projects.allow(t.ids.P1, t.ids.P2, true);
  const first = await t.send(A1, toB1, "hi");
  assert.equal(first.state, "queued");
  // B can't start a new exchange to A without P2 → P1.
  unreachable(t, await t.send(B1, toA1, "new"), /isn't allowed to message/);
  // B may reply inside the exchange A started (the recipient may be left out).
  t.deliver(t.beta, first.id!);
  const reply = await t.send(B1, null, "re", { replyTo: first.id! });
  assert.equal(reply.state, "queued", reply.reason);
  assert.equal(t.messenger.journal.get(reply.id!)!.exchangeId, first.id);
  assert.deepEqual(t.messenger.journal.get(reply.id!)!.to, toA1);
  // With replies off, B's reply is denied.
  t.projects.allow(t.ids.P1, t.ids.P2, false);
  const second = await t.send(A1, toB1, "again");
  t.deliver(t.beta, second.id!);
  assert.match((await t.send(B1, null, "re", { replyTo: second.id! })).reason!, /Replies between these projects aren't allowed/);
  // A session in no project has no automatic peers.
  assert.match((await t.send(A9, toB2, "hi")).reason!, /isn't in a project/);
});

test("acceptance: a pair approval doesn't grant projects", async () => {
  const t = setup({ firstContactApproval: true });
  t.projects.approvePair("alpha:a1", "beta:b1");
  const r = await t.send(A1, toB1, "hi");
  assert.equal(r.state, "denied");
  unreachable(t, r, /isn't allowed to message/);
});

test("acceptance: first contact is held; the user's approval releases it and approves the pair", async () => {
  const t = setup({ firstContactApproval: true });
  const held = await t.send(A1, toB2, "hi");
  assert.equal(held.state, "held");
  assert.match(held.reason!, /asked first/);
  assert.equal(t.beta.dispatched.length, 0);
  const m = t.messenger.journal.get(held.id!)!;
  assert.equal(m.expiresAt, m.createdAt + DEFAULT_POLICY.heldExpiryMs);
  assert.equal(t.messenger.exchanges.get(m.exchangeId), undefined, "nothing reserved while held");
  const released = await t.messenger.approve(held.id!);
  assert.equal(released.state, "queued");
  assert.equal(t.beta.dispatched.length, 1);
  assert.match(t.beta.dispatched[0].text, /"alpha a1"/, "the header uses the sender's title, looked up again");
  assert.equal(t.messenger.journal.get(held.id!)!.reason, null);
  assert.equal(t.messenger.exchanges.get(m.exchangeId)!.used, 1);
  // The pair is approved now: the next message goes straight through; approving again changes nothing.
  assert.equal((await t.send(A1, toB2, "again")).state, "queued");
  assert.equal((await t.messenger.approve(held.id!)).state, "queued");
  assert.equal(t.beta.dispatched.length, 2);
  // Declining another pair's first message denies it.
  const other = await t.send(A2, toB2, "hello");
  assert.equal(other.state, "held");
  assert.equal(t.messenger.decline(other.id!).state, "denied");
  assert.equal((await t.messenger.approve(other.id!)).state, "denied");
  assert.equal(t.beta.dispatched.length, 2);
});

test("acceptance: revoked after approval, before dispatch: a held message is denied, never dispatched", async () => {
  const t = setup({ firstContactApproval: true });
  t.projects.allow(t.ids.P1, t.ids.P2);
  // A direction removed while the approval is pending.
  const one = await t.send(A1, toB1, "hi");
  assert.equal(one.state, "held");
  t.projects.removeDirection(t.ids.P1, t.ids.P2);
  assert.equal((await t.messenger.approve(one.id!)).state, "denied");
  // The sender's access revoked.
  t.projects.allow(t.ids.P1, t.ids.P2);
  const two = await t.send(A2, toB1, "hi");
  t.access.revoke({ kind: "session", agent: "alpha", sessionId: "a2" });
  const denied = await t.messenger.approve(two.id!);
  assert.equal(denied.state, "denied");
  assert.match(denied.reason!, /revoked/);
  // Messaging switched off.
  const three = await t.send(A1, toB2, "hi");
  assert.equal(three.state, "held");
  t.setPolicy({ enabled: false });
  assert.match((await t.messenger.approve(three.id!)).reason!, /turned off/);
  assert.equal(t.beta.dispatched.length, 0);
});
function consent(t: ReturnType<typeof setup>, path = P1) {
  const c = t.projects.consents;
  const preview = c.preview(path);
  assert.ok(preview);
  assert.ok(c.add(preview.confirmation));
  assert.equal(c.add(preview.confirmation), false);
}
test("contact: 20 new top-level reviewers, including a newly listed session, no approvals or task roles", async () => {
  const sessions: Record<string, string> = {};
  const reviewers = fakeAgent("reviewers", sessions);
  const t = setup({ firstContactApproval: true, sendsPerMinute: 60 }, [reviewers.integration], { "reviewers:child": "alpha:a1" });
  assert.deepEqual(t.projects.consents.list(), []);
  consent(t);
  for (let i = 0; i < 20; i++) {
    sessions["r" + i] = P1;
    const result = await t.send(A1, { agent: "reviewers", sessionId: "r" + i }, "private payload");
    assert.equal(result.state, "queued", result.reason);
    assert.ok(t.messenger.journal.get(result.id!)!.contactGrant);
  }
  sessions.child = P1;
  assert.equal((await t.send(A1, { agent: "reviewers", sessionId: "child" }, "skip")).state, "denied");
  assert.equal(reviewers.dispatched.length, 20);
  assert.deepEqual(t.projects.pairs(), []);
  assert.deepEqual(t.messenger.journal.held(), []);
  const audit = t.messenger.audit.recent();
  assert.equal(audit.filter((e) => e.reason?.startsWith("project ")).length, 20);
  assert.ok(!JSON.stringify(audit).includes("private payload"));
});
test("contact: concurrent retry and reverse share one alert, decisions stay separate and stale controls cannot approve", async () => {
  const t = setup({ firstContactApproval: true });
  const first = await t.send(A1, toB2, "one");
  consent(t);
  const [retry, reverse] = await Promise.all([t.send(A1, toB2, "retry"), t.send(B2, toA1, "other")]);
  assert.deepEqual([first.state, retry.state, reverse.state], ["held", "denied", "held"]);
  const { messenger: m, projects: p } = t;
  const signals = () => t.events.filter((e) => e.firstContact).map((e) => e.messageId);
  assert.deepEqual(signals(), [first.id]);
  assert.deepEqual(
    m.journal.held().map((x) => x.contactInterval),
    [first.id, first.id],
  );
  assert.equal(t.beta.dispatched.length + t.alpha.dispatched.length, 0);
  const key = () => m.heldInfo(m.journal.get(reverse.id!)!).decisionKey;
  const pending = key();
  assert.equal((await m.approve(first.id!)).state, "queued");
  assert.equal(m.journal.held().length, 1);
  assert.equal((await m.approve(reverse.id!, Date.now(), pending)).state, "held");
  const approved = key();
  p.revokePair("alpha:a1", "beta:b2");
  assert.equal((await m.approve(reverse.id!, Date.now(), approved)).state, "held");
  assert.equal(p.pairApproved("alpha:a1", "beta:b2"), false);
  m.decline(reverse.id!);
  const next = await t.send(B2, toA1, "new");
  assert.equal(next.state, "held");
  assert.equal(m.journal.get(next.id!)!.contactInterval, next.id);
  assert.deepEqual(signals(), [first.id, next.id]);
  assert.equal((await m.approve(next.id!)).state, "queued");
  assert.deepEqual(p.manualPairs(), []);
  assert.equal((await t.send(A1, toB2, "after")).state, "queued");
});
test("contact: selected projects never grant a direction or overcome revocation, opt-out keeps manual records", async () => {
  const t = setup({ firstContactApproval: true });
  consent(t);
  consent(t, P2);
  assert.equal((await t.send(A1, toB1, "denied")).state, "denied");
  t.projects.allow(t.ids.P1, t.ids.P2);
  const cross = await t.send(A1, toB1, "eligible");
  assert.equal(cross.state, "held");
  t.projects.removeDirection(t.ids.P1, t.ids.P2);
  assert.equal((await t.messenger.approve(cross.id!)).state, "denied");
  assert.ok(t.projects.pairApproved("alpha:a1", "beta:b1"));
  t.projects.revokePair("alpha:a1", "beta:b2");
  assert.equal((await t.send(B2, toA1, "reverse")).state, "held");
  t.setPolicy({ firstContactApproval: false });
  assert.equal((await t.send(A1, toB2, "global")).state, "queued");
  assert.equal(t.projects.manualPairs().length, 1);
  t.setPolicy({ firstContactApproval: true });
  assert.equal((await t.send(A1, toB2, "again")).state, "held");
  t.access.revoke({ kind: "session", agent: "beta", sessionId: "b2" });
  assert.equal((await t.send(A2, toB2, "blocked")).state, "denied");
});
test("contact: stale relay workspace cannot establish membership and a changed placement cancels a stale decision", async () => {
  const t = setup({ firstContactApproval: true });
  consent(t);
  t.alpha.integration.sessions!.eligibility = (id) => ({ ok: true, session: { agent: "alpha", sessionId: id, title: "Moved", workspace: P2 } });
  // The admitted direction still allows a manual hold. Fresh evidence
  // cannot give it the exception. Release checks today's direction.
  const outside = await t.send(A2, toB2, "outside");
  assert.equal(outside.state, "held");
  assert.equal((await t.messenger.approve(outside.id!)).state, "denied");
  assert.equal(t.beta.dispatched.length, 0);
  t.projects.allow(t.ids.P2, t.ids.P1);
  const held = await t.send(A1, toB2, "direction");
  assert.equal(held.state, "held");
  t.alpha.integration.sessions!.eligibility = (id) => ({ ok: true, session: { agent: "alpha", sessionId: id, title: "Moved", workspace: P1 } });
  assert.equal((await t.messenger.approve(held.id!)).state, "denied");
  assert.equal(t.projects.pairApproved("alpha:a1", "beta:b2"), false);
});

test("acceptance: an expired held message is expired, and approving it dispatches nothing", async () => {
  const t = setup({ firstContactApproval: true, heldExpiryMs: 60_000 });
  const now = Date.now();
  const held = await t.send(A1, toB2, "hi", { now });
  assert.equal(t.messenger.follow(now + 59_000), 0);
  t.messenger.follow(now + 60_000);
  assert.equal(t.messenger.journal.get(held.id!)!.state, "expired");
  assert.equal((await t.messenger.approve(held.id!)).state, "expired");
  // Approval arriving after the deadline but before the follower ran also expires it.
  const late = await t.send(A2, toB2, "hi", { now });
  assert.equal((await t.messenger.approve(late.id!, now + 61_000)).state, "expired");
  assert.equal(t.beta.dispatched.length, 0);
});

test("acceptance: hidden, revoked and unavailable recipients are denied; an unreachable one reveals nothing", async () => {
  const t = setup();
  t.access.revoke({ kind: "session", agent: "beta", sessionId: "b2" });
  unreachable(t, await t.send(A1, toB2, "hi"), /recipient's access/);
  t.access.restore({ kind: "session", agent: "beta", sessionId: "b2" });
  t.beta.state.available = false;
  assert.match((await t.send(A1, toB2, "hi")).reason!, /closed/, "a reachable session may say it's closed");
  // A closed session in a project the sender can't reach answers like one that doesn't exist.
  unreachable(t, await t.send(A1, toB1, "hi"), /isn't allowed to message/);
  unreachable(t, await t.send(A1, { agent: "beta", sessionId: "ghost" }, "hi"), /No such session/);
  assert.equal(t.beta.dispatched.length, 0);
});

test("acceptance: a subordinate session (a sub-agent) neither sends nor receives, even with its identity known; nothing goes to its owner", async () => {
  // a2 is a sub-agent working for a1; b2's owner isn't known. Both are in the sender's project, with live sources.
  const t = setup({}, [], { "alpha:a2": "alpha:a1", "beta:b2": "" });
  unreachable(t, await t.send(A1, { agent: "alpha", sessionId: "a2" }, "hi"), /subordinate agent/);
  unreachable(t, await t.send(A1, toB2, "hi"), /subordinate agent/);
  const from = await t.send(A2, toA1, "hi");
  assert.equal(from.state, "denied");
  assert.equal(t.alpha.dispatched.length + t.beta.dispatched.length, 0, "never redirected to the owner");
  const listed = (await new SessionView(t.integrations, t.projects, t.access).visibleTo(A1)).map((s) => `${s.agent}:${s.sessionId}`);
  assert.ok(listed.includes("alpha:a1"), "the owner is still listed");
  assert.ok(!listed.includes("alpha:a2") && !listed.includes("beta:b2"), "sub-agents are left out of list_sessions");
  // The owner keeps its own standing: with only a2 subordinate, a1 still reaches b2.
  const u = setup({}, [], { "alpha:a2": "alpha:a1" });
  assert.equal((await u.send(A1, toB2, "hi")).state, "queued");
  assert.equal(u.beta.dispatched.length, 1);
});

const NOT_KNOWN: Unavailable = { ok: false, unavailable: true, reason: "Whether that session is a subordinate agent isn't known yet." };

/** `agent`'s sessions are checked as before, but `meanwhile` runs while the check waits (another session's place changes). */
function whileChecking(agent: ReturnType<typeof fakeAgent>, meanwhile: () => void) {
  const inner = agent.integration.sessions!;
  agent.integration.sessions = {
    eligibility: async (id) => {
      const verdict = await inner.eligibility(id);
      meanwhile();
      return verdict;
    },
    list: inner.list,
  };
}

test("subordinate sessions: both participants' place is read again where a send is written, after every check that waited", async () => {
  // The sender becomes a sub-agent while the recipient is checked: nothing is written or sent.
  const owners: Record<string, string | Unavailable> = {};
  const t = setup({}, [], owners);
  whileChecking(t.beta, () => (owners["alpha:a1"] = "alpha:a2"));
  const late = await t.send(A1, toB2, "hi");
  assert.equal(late.state, "denied");
  assert.equal(late.id, null, "nothing journaled");
  assert.match(late.reason!, /subordinate agent/);
  assert.equal(t.beta.dispatched.length, 0);
  // The sender's place can't be told when the send is written: 503, nothing written; once known, it sends.
  owners["alpha:a1"] = NOT_KNOWN;
  const before = t.messenger.journal.recent(500).length;
  const unknown = await t.send(A1, toB2, "hi", { key: "unknown" });
  assert.equal(unknown.unavailable, true);
  assert.equal(unknown.id, null);
  assert.equal(t.messenger.journal.recent(500).length, before, "nothing journaled");
  delete owners["alpha:a1"];
  t.beta.integration.sessions = fakeAgent("beta", { b1: P2, b2: P1 }).integration.sessions;
  assert.equal((await t.send(A1, toB2, "hi", { key: "known" })).state, "queued");
  // The recipient's place stops being known while it's checked: 503, nothing written or sent.
  const others: Record<string, string | Unavailable> = {};
  const u = setup({}, [], others);
  whileChecking(u.beta, () => (others["beta:b2"] = NOT_KNOWN));
  const r = await u.send(A1, toB2, "hi");
  assert.equal(r.unavailable, true);
  assert.equal(u.beta.dispatched.length, 0);
});

test("subordinate sessions: releasing a held message reads both places again; not known now keeps it held", async () => {
  const owners: Record<string, string | Unavailable> = {};
  const t = setup({ firstContactApproval: true }, [], owners);
  const held = await t.send(A1, toB2, "hi");
  assert.equal(held.state, "held");
  // Not classified now: 503, still held, nothing sent.
  owners["beta:b2"] = NOT_KNOWN;
  const wait = await t.messenger.approve(held.id!);
  assert.equal(wait.unavailable, true);
  assert.equal(t.messenger.journal.get(held.id!)!.state, "held");
  assert.equal(t.beta.dispatched.length, 0);
  // The recipient becomes a sub-agent while the sender is checked (after the recipient's own check): denied, as
  // any unreachable recipient, and never redirected.
  delete owners["beta:b2"];
  whileChecking(t.alpha, () => (owners["beta:b2"] = "beta:b1"));
  const released = await t.messenger.approve(held.id!);
  assert.equal(released.state, "denied");
  assert.equal(t.messenger.journal.get(held.id!)!.text, null, "the held text is cleared");
  assert.equal(t.alpha.dispatched.length + t.beta.dispatched.length, 0);
});

test("subordinate sessions: Send Again reads the sender's place again where the resend is written", async () => {
  const owners: Record<string, string | Unavailable> = {};
  const t = setup({}, [], owners);
  t.alpha.integration.tools = ["send_message"];
  t.beta.state.next = "uncertain";
  const original = await t.send(A1, toB2, "retained words");
  assert.equal(original.state, "uncertain");
  t.beta.state.next = "queued";
  const sent = t.beta.dispatched.length;
  whileChecking(t.beta, () => (owners["alpha:a1"] = "alpha:a2"));
  const again = await t.messenger.sendAgain(original.id!, "gesture");
  assert.equal(again.state, "denied");
  assert.equal(again.id, null);
  assert.equal(t.beta.dispatched.length, sent, "nothing sent again");
});

// ---- genuine replies ----

test("acceptance: genuine replies: to another session's message, or an undelivered one, are denied; by evidence once observed", async () => {
  const t = setup();
  const first = await t.send(A1, toB2, "hi");
  assert.equal(first.state, "queued");
  // A2 wasn't the recipient: it can't answer.
  const stranger = await t.send(A2, toB2, "re", { replyTo: first.id! });
  assert.equal(stranger.reason, "There's no message with that id that this session can answer.");
  assert.match(t.messenger.audit.recent().find((e) => e.subject === stranger.id)!.reason!, /Only the session a message was sent to/);
  // B2 can't answer while there's no runtime evidence the message arrived.
  assert.match((await t.send(B2, null, "re", { replyTo: first.id! })).reason!, /hasn't been confirmed/);
  assert.equal(t.messenger.journal.get(first.id!)!.state, "queued");
  // The evidence appears: replying looks for it first, and is accepted.
  t.beta.evidence.set(first.id!, "observed");
  const reply = await t.send(B2, null, "re", { replyTo: first.id! });
  assert.equal(reply.state, "queued", reply.reason);
  // A reply must go to the session that sent the message, and name a message that exists.
  const next = await t.send(A1, toB2, "more");
  t.deliver(t.beta, next.id!);
  assert.match((await t.send(B2, { agent: "alpha", sessionId: "a2" }, "re", { replyTo: next.id! })).reason!, /goes to the session that sent/);
  assert.equal((await t.send(B2, toA1, "re", { replyTo: "m-000000000000" })).reason, stranger.reason, "a missing message looks the same");
});

test("acceptance: a requested reply needs a way back (return channel), checked before any limiter", async () => {
  const mute = fakeAgent("mute", { q1: P1 }, { noDelivery: true });
  const t = setup({}, [mute.integration]);
  const Q1 = who("mute", "q1", P1);
  const r = await t.send(Q1, toB2, "answer me", { requireReply: true });
  assert.match(r.reason!, /reply was requested.*can't receive/);
  assert.equal(t.messenger.exchanges.get(t.messenger.journal.get(r.id!)!.exchangeId), undefined, "nothing reserved");
  // Without asking for a reply, a sender-only agent may send.
  assert.equal((await t.send(Q1, toB2, "fyi")).state, "queued");
  // The recipient's project must be able to answer the sender's.
  t.projects.allow(t.ids.P1, t.ids.P2, false);
  assert.match((await t.send(A1, toB1, "answer me", { requireReply: true })).reason!, /replies between these projects/);
});

test("acceptance: a sender-only agent's first contact is held; approval dispatches it once, still marked not to reply; decline dispatches nothing", async () => {
  const mute = fakeAgent("mute", { q1: P1, q2: P1 }, { noDelivery: true });
  const t = setup({ firstContactApproval: true }, [mute.integration]);
  const Q1 = who("mute", "q1", P1);
  // A reply-required first contact is refused outright: it never waits for the user.
  const asked = await t.send(Q1, toB2, "answer me", { requireReply: true });
  assert.equal(asked.state, "denied");
  assert.match(asked.reason!, /reply was requested.*can't receive/);
  const held = await t.send(Q1, toB2, "fyi");
  assert.equal(held.state, "held");
  assert.equal(t.beta.dispatched.length, 0);
  assert.equal(t.messenger.exchanges.get(t.messenger.journal.get(held.id!)!.exchangeId), undefined, "nothing reserved while held");
  const released = await t.messenger.approve(held.id!);
  assert.equal(released.state, "queued");
  assert.equal(t.beta.dispatched.length, 1);
  assert.match(t.beta.dispatched[0].text, /can't receive messages through Agent Connector, so don't reply/);
  assert.equal((await t.messenger.approve(held.id!)).state, "queued", "approving again dispatches nothing more");
  assert.equal(t.beta.dispatched.length, 1);
  // Another sender-only session's first contact, declined: denied, never dispatched.
  const other = await t.send(who("mute", "q2", P1), toB2, "fyi too");
  assert.equal(other.state, "held");
  assert.equal(t.messenger.decline(other.id!).state, "denied");
  assert.equal(t.beta.dispatched.length, 1);
});

// ---- limiters ----

test("acceptance: concurrent sends on one exchange budget: exactly N accepted, used never above N", async () => {
  const t = setup({ exchangeBudget: 3, sendsPerMinute: 60 });
  const first = await t.send(A1, toB2, "start");
  t.deliver(t.beta, first.id!);
  const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => t.send(B2, null, `re ${i}`, { replyTo: first.id! })));
  assert.equal(replies.filter((r) => r.state === "queued").length, 2); // 1 + 2 = the budget of 3
  const denied = replies.filter((r) => r.state === "denied");
  assert.equal(denied.length, 4);
  assert.ok(denied.every((r) => /used its 3 messages/.test(r.reason!)));
  const x = t.messenger.exchanges.get(first.id!)!;
  assert.equal(x.used, 3);
  assert.equal(x.state, "capped");
  // The user extends it: two more.
  const seen: string[] = [];
  t.messenger.on("exchange", (e) => seen.push(e.type));
  assert.ok(t.messenger.extendExchange(first.id!, 2));
  assert.equal((await t.send(B2, null, "more", { replyTo: first.id! })).state, "queued");
  // The user stops it: nothing more in it.
  assert.ok(t.messenger.stopExchange(first.id!));
  assert.match((await t.send(B2, null, "more", { replyTo: first.id! })).reason!, /stopped this exchange/);
  assert.deepEqual(seen, ["extended", "stopped"]);
  assert.equal(t.messenger.extendExchange(first.id!, 1), false, "a stopped exchange stays stopped");
});

test("acceptance: the session rate: the 7th send within a minute is denied; sends resume after the window", async () => {
  const t = setup();
  const now = Date.now();
  for (let i = 0; i < 6; i++) assert.equal((await t.send(A1, toB2, `n${i}`, { now: now + i })).state, "queued");
  const seventh = await t.send(A1, toB2, "n6", { now: now + 10 });
  assert.equal(seventh.state, "denied");
  assert.match(seventh.reason!, /6 messages in the last minute/);
  assert.equal((await t.send(A2, toB2, "other session", { now: now + 10 })).state, "queued", "the rate is per session");
  assert.equal((await t.send(A1, toB2, "later", { now: now + 61_000 })).state, "queued");
});

test("acceptance: limiter rollback: passing the budget but failing the rate leaves the budget unspent", async () => {
  const t = setup({ sendsPerMinute: 1 });
  const now = Date.now();
  const first = await t.send(A1, toB2, "start", { now });
  t.deliver(t.beta, first.id!);
  // B2 uses its one send a minute elsewhere, then replies: the budget would allow it, the rate doesn't.
  assert.equal((await t.send(B2, { agent: "alpha", sessionId: "a2" }, "elsewhere", { now })).state, "queued");
  const before = t.messenger.exchanges.get(first.id!)!.used;
  const reply = await t.send(B2, null, "re", { replyTo: first.id!, now: now + 1 });
  assert.equal(reply.state, "denied");
  assert.match(reply.reason!, /last minute/);
  assert.equal(t.messenger.exchanges.get(first.id!)!.used, before);
  assert.deepEqual(t.messenger.exchanges.participants(first.id!).length, 2);
});

// ---- idempotency ----

test("acceptance: idempotency across availability and authorization changes: the first result, nothing more sent", async () => {
  const t = setup();
  t.projects.allow(t.ids.P1, t.ids.P2);
  const first = await t.send(A1, toB1, "hi", { key: "once" });
  assert.equal(first.state, "queued");
  t.beta.state.available = false;
  t.projects.removeDirection(t.ids.P1, t.ids.P2);
  t.setPolicy({ enabled: false });
  const again = await t.send(A1, toB1, "hi", { key: "once" });
  assert.deepEqual(again, first);
  assert.equal(t.beta.dispatched.length, 1);
  // A denial is a result too: the same key gets the same denial even after the cause is gone.
  const denied = await t.send(A1, toB1, "hi", { key: "twice" });
  t.setPolicy({ enabled: true });
  t.beta.state.available = true;
  assert.deepEqual(await t.send(A1, toB1, "hi", { key: "twice" }), denied);
  // A different key is a new request, judged now.
  t.projects.allow(t.ids.P1, t.ids.P2);
  assert.equal((await t.send(A1, toB1, "hi", { key: "three" })).state, "queued");
});

test("Send Again links a new message, rechecks access and spends budget once per explicit action", async () => {
  const t = setup({ exchangeBudget: 2 });
  t.alpha.integration.tools = ["send_message"];
  t.beta.state.next = "uncertain";
  const original = await t.send(A1, toB2, "retained words");
  const id = original.id!;
  const first = await t.messenger.sendAgain(id, "gesture-one");
  assert.notEqual(first.id, id);
  assert.equal(first.state, "uncertain");
  assert.equal(t.messenger.journal.get(first.id!)?.resendOf, id);
  assert.equal(t.messenger.journal.get(first.id!)?.exchangeId, id);
  assert.equal(t.messenger.exchanges.get(id)?.used, 2);
  assert.deepEqual(await t.messenger.sendAgain(id, "gesture-one"), first);
  assert.match((await t.messenger.sendAgain(id, "gesture-two")).reason!, /used|budget/);
  t.messenger.extendExchange(id, 2);
  t.access.revoke({ kind: "session", agent: "alpha", sessionId: "a1" }, "user");
  assert.equal((await t.messenger.sendAgain(id, "revoked")).state, "denied");
  t.access.restore({ kind: "session", agent: "alpha", sessionId: "a1" });
  t.alpha.integration.tools = [];
  assert.equal((await t.messenger.sendAgain(id, "no-tool")).state, "denied");
  t.messenger.purge();
  assert.equal((await t.messenger.sendAgain(id, "purged")).state, "denied");
  assert.equal(t.beta.dispatched.length, 2);
  assert.ok(t.messenger.audit.recent().some((e) => e.action === "send-again" && e.actor.kind === "user"));
});

test("Send Again checks the original sender's current session and workspace", async () => {
  const t = setup();
  t.alpha.integration.tools = ["send_message"];
  t.beta.state.next = "uncertain";
  const m = await t.send(A1, toB2, "review request");
  t.alpha.integration.sessions!.eligibility = () => ({ ok: false, reason: "Session closed." });
  assert.equal((await t.messenger.sendAgain(m.id!, "closed")).state, "denied");
  t.alpha.integration.sessions!.eligibility = () => ({ ok: true, session: { agent: "alpha", sessionId: "a1", workspace: LOOSE, title: "Moved" } });
  assert.equal((await t.messenger.sendAgain(m.id!, "moved")).state, "denied");
  assert.equal(t.beta.dispatched.length, 1);
});

test("resend and held release honor the relay integration that admitted the original send", async () => {
  const relay = fakeAgent("bridge", { a1: P1 });
  relay.integration.tools = ["send_message"];
  const t = setup({}, [relay.integration]);
  t.alpha.integration.tools = ["send_message"];
  t.beta.state.next = "uncertain";
  const original = await t.messenger.send({
    from: A1,
    to: toB2,
    presenter: "alpha:a1",
    originIntegration: "bridge",
    idempotencyKey: "via-bridge",
    text: "original",
  });
  const id = original.id!;
  assert.equal(t.messenger.journal.get(id)?.originIntegration, "bridge");
  t.access.revoke({ kind: "integration", integration: "bridge" }, "revoked");
  assert.equal((await t.messenger.sendAgain(id, "revoked")).state, "denied");
  t.access.restore({ kind: "integration", integration: "bridge" });
  relay.integration.tools = [];
  assert.equal((await t.messenger.sendAgain(id, "unlisted")).state, "denied");
  relay.integration.tools = ["send_message"];
  t.setPolicy({ firstContactApproval: true });
  const held = await t.messenger.sendAgain(id, "hold");
  assert.equal(held.state, "held");
  t.access.revoke({ kind: "integration", integration: "bridge" }, "revoked");
  assert.equal((await t.messenger.approve(held.id!)).state, "denied");
  t.db.prepare("UPDATE agent_messages SET origin_integration=NULL WHERE id=?").run(id);
  assert.match((await t.messenger.sendAgain(id, "legacy")).reason!, /older message/);
  assert.equal(t.beta.dispatched.length, 1);
});

test("purge during resend eligibility cannot resurrect the original text", async () => {
  const t = setup();
  t.alpha.integration.tools = ["send_message"];
  t.beta.state.next = "uncertain";
  const original = await t.send(A1, toB2, "temporary");
  const eligibility = t.beta.integration.sessions!.eligibility;
  t.beta.integration.sessions!.eligibility = (s) => {
    t.messenger.purge();
    return eligibility(s);
  };
  assert.equal((await t.messenger.sendAgain(original.id!, "gesture")).state, "denied");
  assert.equal(t.beta.dispatched.length, 1);
  assert.ok(t.messenger.journal.recent().every((m) => m.text === null));
});

// ---- retention, purge, adapters ----

test("acceptance: retention clears text after content retention and rows after metadata retention", async () => {
  const t = setup({ contentRetentionDays: 30, metadataRetentionDays: 90 });
  const now = Date.now();
  const old = await t.send(A1, toB2, "old", { now: now - 40 * DAY });
  const ancient = await t.send(A2, toB2, "ancient", { now: now - 100 * DAY });
  const fresh = await t.send(A1, toB2, "fresh", { now });
  t.deliver(t.beta, old.id!);
  t.deliver(t.beta, ancient.id!);
  const kept = t.messenger.retain(now);
  assert.deepEqual(kept, { cleared: 1, removed: 1 });
  assert.equal(t.messenger.journal.get(old.id!)!.text, null);
  assert.equal(t.messenger.journal.get(ancient.id!), undefined);
  assert.equal(t.messenger.journal.get(fresh.id!)!.text, "fresh", "an in-flight, recent message keeps its text");
  assert.equal(t.messenger.exchanges.get(ancient.id!), undefined);
});

test("acceptance: purge removes text from the journal and each channel; held messages are declined; metadata stays", async () => {
  const t = setup({ firstContactApproval: true });
  t.projects.approvePair("alpha:a1", "beta:b2");
  const sent = await t.send(A1, toB2, "secret one");
  const held = await t.send(A2, toB2, "secret two");
  assert.equal(held.state, "held");
  const { cleared } = t.messenger.purge();
  assert.equal(cleared, 2);
  assert.equal(t.messenger.journal.get(sent.id!)!.text, null);
  assert.equal(t.messenger.journal.get(held.id!)!.state, "denied");
  assert.deepEqual(t.beta.purged, [sent.id], "the held message was never dispatched");
  assert.equal(t.messenger.journal.recent().length, 2, "metadata stays until its retention");
  assert.equal((await t.messenger.approve(held.id!)).state, "denied");
  assert.ok(!JSON.stringify(t.messenger.audit.recent()).includes("secret"));
});

test("a partial purge retains cleanup work across restart and preserves a confirmed delivery", async () => {
  const t = setup();
  const sent = await t.send(A1, toB2, "private text", { key: "once" });
  t.deliver(t.beta, sent.id!);
  t.db.prepare("UPDATE agent_messages SET accepted_at = NULL WHERE id = ?").run(sent.id!); // pre-schema-4 receipt
  const delivery = t.beta.integration.delivery!;
  const cleanup = delivery.purge!;
  delivery.purge = () => {
    throw new Error("a channel file is locked");
  };
  assert.deepEqual(t.messenger.purge(), { cleared: 1, pending: 1 });
  assert.equal(t.messenger.journal.get(sent.id!)!.state, "observed");
  assert.equal(t.messenger.journal.get(sent.id!)!.text, null);
  assert.equal(t.messenger.audit.recent()[0].outcome, "partial");
  const retry = await t.send(A1, toB2, "private text", { key: "once" });
  assert.equal(retry.id, sent.id);
  assert.equal(t.beta.dispatched.length, 1);
  assert.equal(t.messenger.journal.get(sent.id!)!.text, null);
  delivery.purge = cleanup;
  // Normal retention may remove even the journal metadata before the adapter recovers.
  assert.equal(t.messenger.retain(Date.now() + 100 * DAY).removed, 1);
  const restarted = new Messenger(t.db, t.integrations, { projects: t.projects, access: t.access });
  assert.equal(restarted.cleanupPending(), 1);
  const fresh = await t.send(A1, toB2, "newer content");
  assert.equal(restarted.retryCleanup(), 0);
  assert.equal(restarted.journal.get(fresh.id!)?.text, "newer content");
  assert.deepEqual(t.beta.purged, [sent.id]);
  assert.equal(restarted.retryCleanup(), 0);
  assert.equal(t.beta.dispatched.length, 2);
});

test("acceptance: a new adapter without core changes: a test-only integration lists, receives and sends", async () => {
  const zeta = fakeAgent("zeta", { z1: P1 });
  const t = setup({}, [zeta.integration]);
  const Z1 = who("zeta", "z1", P1);
  const visible = await new SessionView(t.integrations, t.projects, t.access).visibleTo(A1);
  assert.ok(visible.some((s) => s.agent === "zeta" && s.sessionId === "z1"));
  const inbound = await t.send(A1, { agent: "zeta", sessionId: "z1" }, "hi zeta");
  assert.equal(inbound.state, "queued");
  assert.equal(zeta.dispatched.length, 1);
  t.deliver(zeta, inbound.id!);
  assert.equal((await t.send(Z1, null, "hi back", { replyTo: inbound.id! })).state, "queued");
});

// ---- the policy file ----

test("policy: defaults, bounds that a hand-edited file can't widen, validated changes, written atomically", () => {
  assert.deepEqual(normalizePolicy(undefined), DEFAULT_POLICY);
  assert.equal(DEFAULT_POLICY.enabled, false);
  const clamped = normalizePolicy({
    exchangeBudget: 500,
    sendsPerMinute: 0,
    heldExpiryMs: 1,
    maxChars: 99_999,
    contentRetentionDays: 60,
    metadataRetentionDays: 10,
    extra: 1,
  });
  assert.equal(clamped.exchangeBudget, 50);
  assert.equal(clamped.sendsPerMinute, 1);
  assert.equal(clamped.heldExpiryMs, 60_000);
  assert.equal(clamped.maxChars, 32_000);
  assert.equal(clamped.metadataRetentionDays, 60, "metadata retention never below content retention");
  assert.ok(!("extra" in clamped));
  const refused = applyChange(DEFAULT_POLICY, { exchangeBudget: 51, enabled: "yes", wake: true, metadataRetentionDays: 7 });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.problems.length, 4);
  const dir = mkdtempSync(join(root, "policy-"));
  const store = new PolicyStore(dir);
  assert.deepEqual(store.get(), DEFAULT_POLICY);
  const changed = store.update({ enabled: true, exchangeBudget: 10 });
  assert.ok(changed.ok);
  assert.equal(store.get().exchangeBudget, 10);
  assert.equal(JSON.parse(readFileSync(policyPath(dir), "utf8")).schema, "messaging-policy/1");
  writeFileSync(policyPath(dir), "{ not json");
  assert.deepEqual(store.get(), DEFAULT_POLICY, "an unreadable file gives the defaults");
});

test("review of PR #36: what a looping agent can journal is bounded: no text on denials, one held card per pair, attempts per minute", async () => {
  const t = setup({ enabled: false });
  const now = Date.now();
  // Messaging off: each send is a denial, journaled without its text.
  const first = await t.send(A1, toB2, "x".repeat(1000), { now });
  assert.equal(first.state, "denied");
  assert.equal(t.messenger.journal.get(first.id!)!.text, null);
  // Past the attempts a minute (12 at the default rate), requests are refused for now and nothing is written.
  for (let i = 1; i < 12; i++) assert.equal((await t.send(A1, toB2, "again", { now: now + i })).state, "denied");
  const over = await t.send(A1, toB2, "again", { now: now + 20 });
  assert.equal(over.unavailable, true);
  assert.equal(over.id, null);
  assert.equal(t.messenger.journal.recent(100).length, 12);
  assert.equal((await t.send(A1, toB2, "later", { now: now + 61_000 })).state, "denied", "the window moves on");
  // With first-contact approval, a second send to the same recipient while one waits is denied, not another card.
  t.setPolicy({ enabled: true, firstContactApproval: true });
  const held = await t.send(A2, toB2, "please", { now });
  assert.equal(held.state, "held");
  const second = await t.send(A2, toB2, "please?", { now });
  assert.equal(second.state, "denied");
  assert.match(second.reason!, /already waiting/);
  assert.equal(t.messenger.journal.held().length, 1);
  // A repeated request returns its first result without a second event.
  const events = t.events.length;
  await t.send(A2, toB2, "please", { now, key: t.messenger.journal.get(held.id!)!.idempotencyKey });
  assert.equal(t.events.length, events);
});

test("boundaries: unidentified, under-trusted, revoked or mismatched callers can't make the journal keep anything", async () => {
  const t = setup();
  const before = t.messenger.journal.recent(100).length;
  const send = (req: Record<string, unknown>) =>
    t.messenger.send({ presenter: "alpha:a1", idempotencyKey: `k${Math.random()}`, to: toB2, text: "hi", ...req } as any);
  assert.match((await send({ from: { kind: "unidentified", reason: "no grant" } })).reason!, /isn't identified/);
  assert.match((await send({ from: { kind: "system", component: "x" } })).reason!, /isn't identified/);
  const routing = { ...A1, trust: "routing" as const, evidence: [{ kind: "client-asserted" as const, source: "test" }] };
  assert.match((await send({ from: routing, requiredTrust: "corroborated" })).reason!, /isn't established/);
  // A session can't present (or read back) another session's requests.
  assert.match((await send({ from: A2 })).reason!, /doesn't come from the session it names/);
  assert.match((await send({ from: { kind: "user" } })).reason!, /doesn't come from/);
  // Malformed keys and recipients.
  assert.match((await send({ from: A1, idempotencyKey: "x".repeat(201) })).reason!, /idempotency key/);
  assert.match((await send({ from: A1, to: { agent: "beta", sessionId: "../../x" } })).reason!, /Name the recipient/);
  assert.match((await send({ from: A1, to: { agent: "b".repeat(41), sessionId: "b2" } })).reason!, /Name the recipient/);
  // A reply without a recipient answers the same for a message that doesn't exist and one sent to someone else.
  const toOther = await t.send(A2, toB2, "for b2");
  const baseline = t.messenger.journal.recent(100).length;
  assert.equal((await send({ from: A1, to: null, replyTo: toOther.id })).reason, (await send({ from: A1, to: null, replyTo: "m-000000000000" })).reason);
  // Revoked access: refused, nothing written.
  t.access.revoke({ kind: "session", agent: "alpha", sessionId: "a1" });
  const revoked = await send({ from: A1 });
  assert.match(revoked.reason!, /revoked/);
  assert.equal(revoked.id, null);
  assert.equal(t.messenger.journal.recent(100).length, baseline);
  assert.equal(baseline, before + 1, "only the legitimate send was written");
  // Sender-scoped idempotency: the same key from another session is that session's own request.
  t.access.restore({ kind: "session", agent: "alpha", sessionId: "a1" });
  const mine = await t.send(A1, toB2, "hi", { key: "shared" });
  const theirs = await t.send(A2, toB2, "hi", { key: "shared" });
  assert.notEqual(mine.id, theirs.id);
  assert.equal(t.beta.dispatched.length, 3); // "for b2", and each session's own "shared"
});

test("privacy: a held message that ends without being sent drops its text (declined, expired, denied on release)", async () => {
  const t = setup({ firstContactApproval: true, heldExpiryMs: 60_000 });
  const now = Date.now();
  const declined = await t.send(A1, toB2, "secret a", { now });
  t.messenger.decline(declined.id!);
  const expired = await t.send(A2, toB2, "secret b", { now });
  t.messenger.follow(now + 60_000);
  const B2b = who("beta", "b2", P1);
  const revoked = await t.send(B2b, { agent: "alpha", sessionId: "a1" }, "secret c", { now });
  assert.equal(revoked.state, "held");
  t.setPolicy({ enabled: false });
  assert.equal((await t.messenger.approve(revoked.id!, now + 1)).state, "denied");
  for (const r of [declined, expired, revoked]) assert.equal(t.messenger.journal.get(r.id!)!.text, null, r.id!);
  assert.equal(t.messenger.journal.get(expired.id!)!.state, "expired");
});

// ---- milestone 4: the messaging tools, framing, first-contact approval ----

function toolsFor(t: ReturnType<typeof setup>, policy: () => MessagingPolicy = () => ({ ...DEFAULT_POLICY, enabled: true })) {
  const deps = { messenger: t.messenger, view: new SessionView(t.integrations, t.projects, t.access), integrations: t.integrations, policy };
  let n = 0;
  const call = (tool: AgentTool, principal: AgentSessionPrincipal, args: Record<string, unknown> = {}, key = `call-${++n}`) =>
    tool.run({ principal, args, idempotencyKey: key, meta: undefined, grantExpiresAt: Date.now() + 60_000 }) as Promise<any>;
  return { list: listSessionsTool(deps), send: sendMessageTool(deps), call };
}

test("send_message denies DeepSeek and Antigravity even with an available workbench channel", async (ctx) => {
  const t = setup();
  ctx.after(() => t.db.close());
  const dir = folder("workbench-channel");
  mkdirSync(join(dir, "sessions"));
  writeFileSync(join(dir, "sessions", "open.json"), JSON.stringify({ at: Date.now() }));
  const channel = new ClaudeChannel(dir);
  const shipped = workbenchIntegrations(t.db, { deepseek: channel, antigravity: channel });
  const { call, send, list } = toolsFor(t);
  for (const agent of ["deepseek", "antigravity"]) {
    const integration = shipped.get(agent)!;
    t.integrations.register(integration);
    assert.ok(integration.replies?.checkedIn?.().has("open"));
    if (agent === "antigravity") assert.equal(integration.delivery, undefined);
    else assert.deepEqual(integration.delivery?.availability("open"), { ok: true, needsWake: false });
    const to = agent + ":open";
    assert.ok(!(await call(list, A1)).sessions.some((s: { id: string }) => s.id === to));
    const result = await call(send, A1, { to, text: "hello" });
    assert.equal(result.state, "denied");
    unreachable(t, result, /can't receive messages/);
  }
  assert.equal(existsSync(join(dir, "prompts")), false);
});

test("list_sessions: exactly the session view, with whether each can receive now; no folders", async () => {
  const mute = fakeAgent("mute", { q1: P1 }, { noDelivery: true });
  const t = setup({}, [mute.integration]);
  let enabled = true;
  const { list, call } = toolsFor(t, () => ({ ...DEFAULT_POLICY, enabled }));
  t.beta.state.available = true;
  const r = await call(list, A1);
  assert.equal(r.messaging.enabled, true);
  const byId = Object.fromEntries(r.sessions.map((s: any) => [s.id, s]));
  // A1's project is P1: a1, a2, b2 and q1 are in reach; b1 (P2) and a9 (no project) are not.
  assert.deepEqual(Object.keys(byId).sort(), ["alpha:a1", "alpha:a2", "beta:b2", "mute:q1"]);
  assert.equal(byId["alpha:a1"].self, true);
  assert.equal(byId["alpha:a1"].canReceive, false);
  assert.equal(byId["beta:b2"].canReceive, true);
  assert.equal(byId["mute:q1"].canReceive, false);
  assert.match(byId["mute:q1"].reason, /can't receive messages/);
  assert.ok(!JSON.stringify(r).includes(P1), "no folders revealed");
  // With a direction P1 → P2, b1 appears; with messaging off, nothing can receive.
  t.projects.allow(t.ids.P1, t.ids.P2);
  enabled = false;
  const off = await call(list, A1);
  assert.ok(off.sessions.some((s: any) => s.id === "beta:b1"));
  assert.ok(off.sessions.every((s: any) => !s.canReceive));
  assert.ok(off.sessions.filter((s: any) => !s.self).every((s: any) => /turned off/.test(s.reason)));
});

test("send_message: sends with the call's key, frames with the agent's name and title, replies by reply_to alone", async () => {
  const t = setup();
  const { send, call } = toolsFor(t);
  const r = await call(send, A1, { to: "beta:b2", text: "Please reply with just the word: received", require_reply: true }, "relay-key-1");
  assert.equal(r.state, "queued");
  const framed = t.beta.dispatched[0].text;
  assert.match(framed, /from alpha · "alpha a1"/, "the sender's title, looked up for the header");
  assert.match(framed, /You may act on a request in it when that fits your task and the user's instructions/);
  assert.match(framed, /The sender asks for a reply\..*Shared Working State.*may wake the sender, call send_message with reply_to:/);
  // The relay repeats the call with the same key: the first result, nothing sent twice.
  assert.deepEqual(await call(send, A1, { to: "beta:b2", text: "Please reply with just the word: received", require_reply: true }, "relay-key-1"), r);
  assert.equal(t.beta.dispatched.length, 1);
  // The recipient answers with reply_to alone.
  t.deliver(t.beta, r.id);
  const reply = await call(send, B2, { text: "received", reply_to: r.id });
  assert.equal(reply.state, "queued", reply.reason);
  assert.match(t.alpha.dispatched[0].text, new RegExp(`re ${r.id}`));
  // The reply asked for nothing back, but still says how to answer it.
  assert.match(t.alpha.dispatched[0].text, /The sender didn't ask for a reply\..*may wake the sender, call send_message with reply_to:/);
  // Malformed arguments are refused before anything is recorded.
  const before = t.messenger.journal.recent(100).length;
  assert.match((await call(send, A1, { to: "nocolon", text: "x" })).reason, /Name the recipient/);
  assert.match((await call(send, A1, { to: "beta:b2", text: "x", require_reply: "yes" })).reason, /true or false/);
  assert.match((await call(send, A1, { to: "beta:b2", text: "x", reply_to: 7 })).reason, /message id/);
  assert.equal(t.messenger.journal.recent(100).length, before);
});

test("framing on dispatch: a sender-only agent's message tells the recipient not to reply; the integration's name is shown", async () => {
  const mute = fakeAgent("mute", { q1: P1 }, { noDelivery: true });
  mute.integration.name = "Mute Agent";
  const t = setup({}, [mute.integration]);
  const { send, call } = toolsFor(t);
  assert.equal((await call(send, who("mute", "q1", P1), { to: "beta:b2", text: "fyi" })).state, "queued");
  const framed = t.beta.dispatched[0].text;
  assert.match(framed, /from Mute Agent/);
  assert.match(framed, /can't receive messages through Agent Connector, so don't reply/);
  assert.ok(!framed.includes("reply_to"));
});

test("first-contact approval routes: the held list and the user's decision; an approval re-runs every check", async () => {
  const t = setup({ firstContactApproval: true });
  const held = await t.send(A1, toB2, "hello b2");
  const other = await t.send(A2, toB2, "hello again");
  const out: { status: number; body: any; headers: Record<string, string> }[] = [];
  const res = { setHeader: (k: string, v: string) => ((out.at(-1) ?? out[out.push({ status: 0, body: null, headers: {} }) - 1]).headers[k] = v) } as any;
  const deps = {
    integrations: t.integrations,
    messenger: t.messenger,
    json: (_r: unknown, status: number, body: unknown) => out.push({ status, body, headers: {} }),
  } as any;
  assert.ok(await handleAgentApi({} as any, res, "/api/v1/messages/held", "GET", deps));
  const list = out.at(-1)!.body;
  deps.readBody = async () => list.find((m: any) => m.id === held.id);
  assert.deepEqual(list.map((m: any) => m.id).sort(), [held.id, other.id].sort());
  assert.equal(list.find((m: any) => m.id === held.id).text, "hello b2");
  assert.ok(await handleAgentApi({} as any, res, `/api/v1/messages/${held.id}/approve`, "POST", deps));
  assert.equal(out.at(-1)!.body.state, "queued");
  assert.equal(t.beta.dispatched.length, 1);
  deps.readBody = async () => list.find((m: any) => m.id === other.id);
  assert.ok(await handleAgentApi({} as any, res, `/api/v1/messages/${other.id}/decline`, "POST", deps));
  assert.equal(out.at(-1)!.body.state, "denied");
  assert.ok(await handleAgentApi({} as any, res, "/api/v1/messages/m-000000000000/approve", "POST", deps));
  assert.equal(out.at(-1)!.status, 404);
  assert.equal(t.beta.dispatched.length, 1);
});
test("the Messages view keeps approvals older than the recent journal window", async () => {
  const t = setup({ firstContactApproval: true });
  const held = await t.send(A1, toB2, "approval still needed");
  const original = t.messenger.journal.get(held.id!)!;
  for (let i = 1; i <= 101; i++)
    t.messenger.journal.insert({ ...original, id: "history-" + i, state: "observed", idempotencyKey: "history-" + i, createdAt: original.createdAt + i });
  const rows = t.messenger.journal.workbenchRows();
  assert.equal(rows.length, 101);
  assert.equal(rows.at(-1)?.id, held.id);
  assert.equal(rows[0].id, "history-101");
  assert.ok(!rows.some((row) => row.id === "history-1"));
  t.messenger.decline(held.id!);
  assert.equal(t.messenger.journal.workbenchRows().length, 100);
});

test("subordinate sessions: at the final check, a recipient is refused or unavailable in the same words as any session; an unknown id is refused", async () => {
  // The recipient's place changes only at the last read (inside the transaction), after its own checks passed.
  const at = (n: number, value: string | Unavailable) => {
    const owners: Record<string, string | Unavailable> = {};
    let reads = 0;
    Object.defineProperty(owners, "beta:b2", { enumerable: true, get: () => (++reads >= n ? value : undefined) });
    return owners;
  };
  const refused = setup({}, [], at(3, "beta:b1"));
  unreachable(refused, await refused.send(A1, toB2, "hi"), /subordinate agent/);
  assert.equal(refused.beta.dispatched.length, 0);
  const unknown = setup({}, [], at(3, NOT_KNOWN));
  const r = await unknown.send(A1, toB2, "hi");
  assert.equal(r.unavailable, true);
  assert.equal(r.reason, "That session couldn't be checked now. Try again shortly.");
  // An id the recipient's agent doesn't have, and isn't classified either: refused, not "try again".
  const t = setup({}, [], { "beta:nope": NOT_KNOWN });
  const nope = await t.send(A1, { agent: "beta", sessionId: "nope" }, "hi");
  assert.equal(nope.state, "denied");
  assert.notEqual(nope.unavailable, true);
});

test('subordinate sessions: releasing a held message to an id its agent refuses is denied, not "try again"', async () => {
  const owners: Record<string, string | Unavailable> = {};
  const t = setup({ firstContactApproval: true }, [], owners);
  const held = await t.send(A1, toB2, "hi");
  assert.equal(held.state, "held");
  // The recipient is gone from its agent, and its place isn't known either: its agent's refusal is the answer.
  owners["beta:b2"] = NOT_KNOWN;
  t.beta.integration.sessions = fakeAgent("beta", { b1: P2 }).integration.sessions;
  const released = await t.messenger.approve(held.id!);
  assert.equal(released.state, "denied");
  assert.notEqual(released.unavailable, true);
  assert.equal(t.beta.dispatched.length, 0);
});
test("contact: unavailable release keeps the pair decision, later ask-again overrides it", async () => {
  const t = setup({ firstContactApproval: true });
  const id = (await t.send(A1, toB2, "hold")).id!;
  t.beta.state.unavailable = true;
  assert.ok((await t.messenger.approve(id)).unavailable);
  assert.equal(t.events.filter((e) => e.firstContact).length, 1, "a held update after failed delivery must not alert twice");
  assert.ok(t.projects.pairApproved("alpha:a1", "beta:b2"));
  const held = t.messenger.journal.get(id)!;
  assert.equal(held.state, "held");
  const key = t.messenger.heldInfo(held).decisionKey;
  t.beta.state.unavailable = false;
  t.projects.revokePair("alpha:a1", "beta:b2");
  assert.equal((await t.messenger.approve(id, Date.now(), key)).state, "held");
  assert.equal(t.beta.dispatched.length, 0);
});
test("contact: owner requests require an explicit current preview, opt-out preserves records and generic edits cannot grant", async () => {
  const t = setup(),
    policy = new PolicyStore(folder("contact-policy"));
  const post = async (body: unknown) => {
    let status = 0,
      answer: any;
    await handleMessagingWorkbench({} as any, {} as any, "/api/v1/messaging/contact", "POST", {
      ...t,
      policy,
      readBody: async () => body,
      json: (_: unknown, code: number, value: unknown) => {
        status = code;
        answer = value;
      },
    } as any);
    return { status, answer };
  };
  assert.equal(policy.update({ selections: [P1] }).ok, false);
  assert.equal((await post({ action: "add", path: P1, confirmed: true })).status, 409);
  const { answer } = await post({ action: "preview", path: P1 });
  assert.equal(answer.root, t.ids.P1);
  const add = { action: "add", confirmation: answer.confirmation };
  assert.equal((await post(add)).status, 409);
  assert.equal(t.projects.consents.list().length, 0);
  assert.equal((await post({ ...add, confirmed: true })).status, 200);
  assert.equal((await post({ ...add, confirmed: true })).status, 409);
  policy.update({ firstContactApproval: false });
  assert.equal((await post({ action: "preview", path: P2 })).status, 409);
  assert.equal(t.projects.consents.list().length, 1);
});
test("contact: canonical relay and differently spelled listing still release manually, with and without a selection", async () => {
  for (const selected of [false, true]) {
    const t = setup({ firstContactApproval: true });
    if (selected) {
      consent(t);
      t.projects.revokePair("alpha:a1", "beta:b2");
    }
    const alternate = t.ids.P1.slice(0, 1).toLowerCase() + t.ids.P1.slice(1) + "\\";
    t.alpha.integration.sessions!.eligibility = (id) => ({ ok: true, session: { agent: "alpha", sessionId: id, title: "same", workspace: alternate } });
    const hold = await t.send(who("alpha", "a1", t.ids.P1), toB2, "manual");
    assert.equal(hold.state, "held");
    t.beta.integration.sessions!.eligibility = (id) => ({ ok: true, session: { agent: "beta", sessionId: id, title: "same", workspace: alternate } });
    const released = await t.messenger.approve(hold.id!);
    assert.equal(released.state, "queued", released.reason);
    assert.ok(t.projects.pairApproved("beta:b2", "alpha:a1"));
  }
});
test("contact: optional sender evidence cannot block existing pair approval or unrelated manual contact", async () => {
  const t = setup({ firstContactApproval: true });
  consent(t);
  t.projects.approvePair("alpha:a1", "beta:b2");
  t.alpha.state.unavailable = true;
  assert.equal((await t.send(A1, toB2, "explicit")).state, "queued");
  assert.equal((await t.send(A2, toB2, "no evidence")).state, "held");
  t.projects.allow(t.ids.P1, t.ids.P2);
  assert.equal((await t.send(A1, toB1, "cross project")).state, "held");
  t.alpha.integration.sessions!.eligibility = () => ({ ok: false, reason: "session missing" });
  assert.equal((await t.send(A1, toB2, "still approved")).state, "queued");
  assert.equal((await t.send(A2, toB1, "manual")).state, "held");
  assert.equal(t.beta.dispatched.length, 2);
});
test("contact: a temporary strict placement error leaves the pending message intact", async () => {
  const t = setup({ firstContactApproval: true });
  consent(t);
  t.projects.revokePair("alpha:a1", "beta:b2");
  const hold = await t.send(A1, toB2, "keep this");
  const before = t.messenger.journal.get(hold.id!);
  const place = t.projects.placeUncached.bind(t.projects);
  t.projects.placeUncached = (path, strict) => {
    if (strict) throw new Error("offline");
    return place(path, strict);
  };
  const r = await t.messenger.approve(hold.id!);
  assert.equal(r.unavailable, true);
  assert.deepEqual(t.messenger.journal.get(hold.id!), before);
  assert.ok(t.projects.manualRevision("alpha:a1", "beta:b2"));
  t.projects.placeUncached = place;
  assert.equal((await t.messenger.approve(hold.id!)).state, "queued");
});

test("contact: a selection never bypasses disabled messaging or a denied direction", async () => {
  const t = setup({ firstContactApproval: true });
  consent(t);
  let calls = 0;
  t.alpha.integration.sessions!.eligibility = (id) => {
    calls++;
    return { ok: true, session: { agent: "alpha", sessionId: id, title: "Listed inside", workspace: P1 } };
  };
  t.setPolicy({ enabled: false });
  assert.equal((await t.send(A1, toB2, "off")).state, "denied");
  assert.equal(calls, 0);
  t.setPolicy({ enabled: true });
  assert.equal((await t.send(who("alpha", "a1", P2), toB2, "no direction")).state, "denied");
  assert.equal(t.beta.dispatched.length, 0);
  assert.equal(calls, 1);
  t.projects.approvePair("alpha:a1", "beta:b2");
  assert.equal((await t.send(A1, toB2, "approved")).state, "queued");
  t.projects.allow(t.ids.P1, t.ids.P2);
  assert.equal((await t.send(A2, toB1, "not selected")).state, "held");
  assert.equal(calls, 1);
});

test("Messages offers Send Again only where the engine takes it: for a wake-up it says where that is handled instead", async () => {
  // Were there another sender of the engine's own, the page would need a sentence that is true of it.
  assert.deepEqual(ENGINE_SENDERS, ["team-wakes", "development"]);
  const t = setup();
  t.alpha.integration.tools = ["send_message"];
  const wake = t.messenger.engineSender("team-wakes");
  const notice = t.messenger.engineSender("development");
  const says = {
    engine: /for a team run\. .*Needs you.* on the project(&#x27;|')s Team page\./,
    development: /about a branch or its checks\. .*under Development, on the project/,
  };
  const senders = {
    session: (key: string) => t.send(A1, toB2, "Please review it.", { key }),
    user: (key: string) => t.messenger.send({ from: { kind: "user" }, presenter: "user", idempotencyKey: key, to: toB2, text: "Please review it." }),
    engine: (key: string) => wake({ key, to: toB2, text: "There is work waiting for this session." }),
    development: (key: string) => notice({ key, to: toB2, text: "There is something about your branch." }),
  };
  const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
  try {
    const { MessageDetails } = await vite.ssrLoadModule("/src/Messages.tsx");
    for (const [answer, state] of [
      ["uncertain", "uncertain"],
      ["refused", "failed"],
    ] as const)
      for (const [sender, send] of Object.entries(senders)) {
        const about = `${sender}, ${state}`;
        t.beta.state.next = answer;
        const sent = (await send(about)) as { id: string; state: string };
        assert.equal(sent.state, state, about);
        let rows: WorkbenchMessage[] = [];
        await handleMessagingWorkbench({} as any, {} as any, "/api/v1/messaging/messages", "GET", {
          ...t,
          json: (_: unknown, _status: number, value: WorkbenchMessage[]) => (rows = value),
        } as any);
        const m = rows.find((r) => r.id === sent.id)!;
        const html = renderToStaticMarkup(createElement(MessageDetails, { m, rows, name: () => "Someone", mobileFeedback: null }));
        const taken = (await t.messenger.sendAgain(sent.id, about)).state !== "denied";
        assert.equal(/>Send Again</.test(html), taken, `${about}: the button is there exactly if the engine takes it`);
        assert.equal(taken, !(sender in says), about);
        for (const [by, words] of Object.entries(says)) assert.equal(words.test(html), sender === by, `${about}: what it says of ${by}`);
      }
  } finally {
    await vite.close();
  }
});
