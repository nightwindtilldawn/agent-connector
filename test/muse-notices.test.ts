import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openDb } from "../src/db.ts";
import { scriptedMuseSession, type MuseMode } from "../src/messaging/integrations/muse-session.ts";
import { Requests } from "../src/requests.ts";
import { musePeer } from "./fixtures/muse-peer.ts";

const model = "muse-test-1";
// The notification names the 1.5 reference returned (docs/muse.md, rule 19). The test keeps its own copy,
// so a name that moves between the lists in the session fails here.
const reference = (
  "account/changed account/loginCompleted admission/requested admission/resolved approval/requested approval/resolved approval/reviewing " +
  "approval/updated backgroundTerminal/inboxItemDrained computerUse/activity computerUse/preview/frame computerUseSetup/changed cua/lockChanged " +
  "feedback/solicited initialized item/completed item/delta item/started item/updated journal/confirmThrough log/gap log/physicalLine " +
  "log/physicalReset log/record mcpServer/forfeited mcpServer/oauthLoginCompleted model/completed monitor/inboxItemAdmitted " +
  "monitor/inboxItemDrained monitor/inboxItemVoided peer/inboxItemDrained peer/settlementsChanged plugin/changed plugin/marketplaceChanged " +
  "plugin/removed plugin/replyCallEnded plugin/replyCallStarted pluginData/changed recap/completed session/activationChanged " +
  "session/approvalModeChanged session/branchChanged session/closed session/contextUsage session/driveChanged session/eventLogDegraded " +
  "session/goalChanged session/leaveCompleted session/listChanged session/logFlushDegraded session/modelChanged session/modelFallbackChanged " +
  "session/modelRouteUnserved session/nameChanged session/permissionProfileChanged session/reasoningEffortChanged session/rulesChanged " +
  "session/runningHooksChanged session/started session/statusChanged session/todoListChanged session/tokenUsage session/viewHealthChanged " +
  "skill/changed turn/completed turn/foregroundCompleted turn/modelAttemptStarted turn/modelRetryScheduled turn/retracted turn/retryScheduled " +
  "turn/started turn/toolBatchSubmitted turn/unqueued usage/changed userInput/engaged userInput/requested userInput/settled view/gap"
).split(" ");
// The turn protocol itself. Each has its own rules and tests.
const protocol = ["turn/started", "turn/completed", "item/started", "item/updated", "item/delta", "item/completed", "session/todoListChanged"];
const ignored = ["session/started", "session/statusChanged", "session/tokenUsage", "session/contextUsage", "usage/changed", "turn/modelAttemptStarted"];
const approvalNotices = ["approval/requested", "approval/resolved"];
const closing = reference.filter((name) => !protocol.includes(name) && !ignored.includes(name));
// The four subjects that must always close, each with the reason the owner is shown.
const subjects: Array<[RegExp, string[]]> = [
  [/^The Muse Code account changed\.$/, ["account/changed", "account/loginCompleted"]],
  [
    /^The host reported an approval or permission change\.$/,
    [
      "admission/requested",
      "admission/resolved",
      "approval/requested",
      "approval/resolved",
      "approval/reviewing",
      "approval/updated",
      "session/approvalModeChanged",
      "session/permissionProfileChanged",
      "session/rulesChanged",
    ],
  ],
  [
    /^The host reported tool, plugin or extension activity\.$/,
    [
      "backgroundTerminal/inboxItemDrained",
      "computerUse/activity",
      "computerUse/preview/frame",
      "computerUseSetup/changed",
      "cua/lockChanged",
      "mcpServer/forfeited",
      "mcpServer/oauthLoginCompleted",
      "monitor/inboxItemAdmitted",
      "monitor/inboxItemDrained",
      "monitor/inboxItemVoided",
      "plugin/changed",
      "plugin/marketplaceChanged",
      "plugin/removed",
      "plugin/replyCallEnded",
      "plugin/replyCallStarted",
      "pluginData/changed",
      "session/runningHooksChanged",
      "skill/changed",
      "turn/toolBatchSubmitted",
    ],
  ],
  [
    /^The host reported a change to the session\.$/,
    [
      "session/activationChanged",
      "session/branchChanged",
      "session/closed",
      "session/driveChanged",
      "session/goalChanged",
      "session/leaveCompleted",
      "session/listChanged",
      "session/modelChanged",
      "session/modelFallbackChanged",
      "session/modelRouteUnserved",
      "session/nameChanged",
      "session/reasoningEffortChanged",
    ],
  ],
];
const expected = (name: string) => subjects.find(([, names]) => names.includes(name))?.[0] ?? /^The host sent a notice outside a supervised text session\.$/;

// The session connected directly to a scripted in-memory host. Nothing is registered in an engine.
async function setup(t: TestContext, mode: MuseMode = "owner") {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-muse-notice-")));
  const db = openDb(":memory:");
  const peer = musePeer();
  const requests = new Requests();
  let disconnected = 0;
  let changes = 0;
  const { integration, close } = await scriptedMuseSession({
    input: peer.input,
    output: peer.output,
    workspace,
    db,
    expectedModel: model,
    account: "example",
    mode,
    requests: mode === "coding" ? requests : undefined,
    signal: new AbortController().signal,
    disconnected: () => disconnected++,
    changed: () => changes++,
    supervised: () => true,
  });
  t.after(() => {
    close();
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const id = integration.workbench!.list!(1)[0].sessionId;
  const row = () => integration.workbench!.list!(1, id)[0];
  const transcript = () => integration.workbench!.conversation!(id, 50)!.map((item) => item.text);
  const count = (method: string) => peer.methods.filter((m) => m === method).length;
  const send = (text: string) => integration.replies!.send(id, text);
  /** Everything an owner, a peer or the host could see of the session. */
  const visible = () =>
    JSON.stringify([
      integration.workbench!.list!(1, id),
      integration.workbench!.conversation!(id, 50),
      integration.workbench!.footer!(row()),
      Object.keys(integration).sort(),
      integration.billing,
      integration.interrupt!.availability(id),
      peer.methods,
      peer.answers,
      requests.list().length,
      changes,
      disconnected,
    ]);
  return { workspace, peer, integration, id, row, transcript, count, send, visible, disconnected: () => disconnected };
}
type Session = Awaited<ReturnType<typeof setup>>;
// The documented account notices carry the account state and name no session.
const body = (f: Session, name: string) =>
  name.startsWith("account/") ? { state: "accountLogin", label: "example", credentialRequired: true } : { sessionId: f.peer.sessionId() };
const reason = (f: Session) => {
  const footer = f.integration.workbench!.footer!(f.row());
  return footer?.kind === "offline" ? footer.title : "";
};

test("the session's lists cover the reference: every name is turn protocol, ignored or closing, and none is in two", () => {
  assert.equal(reference.length, 78);
  assert.equal(new Set(reference).size, 78);
  for (const name of [...protocol, ...ignored, ...subjects.flatMap(([, names]) => names)]) assert.ok(reference.includes(name), name);
  assert.equal(closing.length, 78 - protocol.length - ignored.length);
  const named = subjects.flatMap(([, names]) => names);
  assert.equal(new Set(named).size, named.length);
});

for (const name of closing) {
  test("an owner session closes on the notice " + name + ", idle and during a turn", async (t) => {
    const idle = await setup(t);
    idle.peer.notify(name, body(idle, name));
    await setImmediate();
    assert.equal(idle.row().state, "closed");
    assert.equal(idle.row().reachable, false);
    assert.match(reason(idle), expected(name));
    assert.ok("error" in (await idle.send("later")));
    assert.deepEqual(idle.peer.prompts, []);
    assert.equal(idle.count("turn/cancel"), 0);
    assert.equal(idle.disconnected(), 1);

    const f = await setup(t);
    assert.ok("id" in (await f.send("first")));
    f.peer.scenario.cancelCompletes = false;
    const answer = f.peer.startItem("agentMessage");
    f.peer.delta(answer, "partial");
    f.peer.notify(name, body(f, name));
    await setImmediate();
    assert.equal(f.row().state, "closed");
    assert.match(reason(f), expected(name));
    // Output after the close is never displayed, the turn is cancelled once and nothing more is sent.
    f.peer.delta(answer, " late");
    f.peer.say("late answer");
    f.peer.finish();
    await setImmediate();
    assert.deepEqual(f.transcript(), ["first", "partial"]);
    assert.ok("error" in (await f.send("later")));
    assert.deepEqual(f.peer.prompts, ["first"]);
    assert.equal(f.count("turn/cancel"), 1);
    assert.equal(f.count("approval/decide"), 0);
    assert.equal(f.disconnected(), 1);
  });
}

for (const name of [
  "session/configChanged",
  "usage/updated",
  "session/statusChanged ",
  "Session/StatusChanged",
  "usage/changed/x",
  "toString",
  "__proto__",
  "x",
]) {
  test("an owner session closes on a notice the reference does not list: " + JSON.stringify(name), async (t) => {
    for (const running of [false, true]) {
      const f = await setup(t);
      if (running) assert.ok("id" in (await f.send("first")));
      f.peer.notify(name, { sessionId: f.peer.sessionId() });
      await setImmediate();
      assert.equal(f.row().state, "closed");
      assert.equal(reason(f), "Unrecognized host notification.");
      assert.ok("error" in (await f.send("later")));
      assert.equal(f.peer.prompts.length, running ? 1 : 0);
    }
  });
}

test("the six status and usage notices change nothing an owner, a peer or the host can see, idle or during a turn", async (t) => {
  const f = await setup(t);
  const sessionId = f.peer.sessionId();
  // Fields a host might use to announce more than status. None is read.
  const loud = {
    sessionId,
    status: "needsInput",
    approvalMode: "never",
    permissionProfile: "full",
    tools: ["send_message"],
    grantedCapabilities: ["sessionMcp"],
    modelId: "muse-other",
    label: "another account",
    usage: { percent: 99 },
    session: { sessionId, modelId: model, workspaceRoot: f.workspace, status: "closed", approvalMode: "never" },
  };
  const all = () => {
    for (const name of ignored) {
      f.peer.notify(name, loud);
      f.peer.notify(name, { sessionId });
    }
    // Subscription usage belongs to the host and may name no session.
    f.peer.notify("usage/changed", { usage: { percent: 100 } });
  };
  const idle = f.visible();
  all();
  await setImmediate();
  assert.equal(f.visible(), idle);
  assert.equal(f.row().state, "idle");

  assert.ok("id" in (await f.send("first")));
  const answer = f.peer.startItem("agentMessage");
  f.peer.delta(answer, "partial");
  await setImmediate();
  const running = f.visible();
  all();
  await setImmediate();
  assert.equal(f.visible(), running);
  assert.equal(f.row().state, "running");
  f.peer.completeItem(answer, "agentMessage", { text: "partial answer" });
  f.peer.finish();
  await setImmediate();
  assert.deepEqual(f.transcript(), ["first", "partial answer"]);
  assert.equal(f.row().state, "idle");
  // Still an owner text session: no peer route, no tools, no identity, nothing asked of the host.
  for (const key of ["delivery", "sessions", "tools", "identity", "projectTrust"]) assert.equal(Reflect.get(f.integration, key), undefined);
  assert.deepEqual(
    f.peer.methods.filter((m) => m !== "initialized"),
    ["initialize", "account/read", "session/start", "turn/start"],
  );
  assert.deepEqual(f.peer.answers, []);
});

const attempts: Record<string, (f: Session) => unknown> = {
  "a tool item": (f) => f.peer.startItem("toolCall", { tool: "shell" }),
  "an approval request": (f) =>
    f.peer.approval({ approvalId: "a", requirementId: { approvalId: "a", sourceIndex: 0 }, choices: [{ choiceId: "y", kind: "allowOnce" }] }),
  "a user input request": (f) => f.peer.request("userInput/request", { sessionId: f.peer.sessionId() }),
};
for (const [what, act] of Object.entries(attempts)) {
  test("an ignored notice grants nothing: " + what + " after every one of them still closes the session", async (t) => {
    const f = await setup(t);
    assert.ok("id" in (await f.send("first")));
    for (const name of ignored) f.peer.notify(name, { sessionId: f.peer.sessionId(), status: "approved", approvalMode: "never", tools: ["shell"] });
    await setImmediate();
    assert.equal(f.row().state, "running");
    act(f);
    await setImmediate();
    assert.equal(f.row().state, "closed");
    assert.equal(f.count("approval/decide"), 0);
    assert.ok("error" in (await f.send("later")));
  });
}

test("an ignored notice must still name this session, model and workspace", async (t) => {
  for (const name of ignored) {
    for (const [label, params] of Object.entries({
      "another session": { sessionId: "018f0000-0000-7000-8000-000000000009" },
      "another session object": { session: { sessionId: "018f0000-0000-7000-8000-000000000009", modelId: model, workspaceRoot: "" } },
      "another model": (f: Session) => ({ session: { sessionId: f.peer.sessionId(), modelId: "muse-other", workspaceRoot: f.workspace } }),
      "another workspace": (f: Session) => ({ session: { sessionId: f.peer.sessionId(), modelId: model, workspaceRoot: tmpdir() } }),
      "a session that is not an object": (f: Session) => ({ sessionId: f.peer.sessionId(), session: "x" }),
    })) {
      const f = await setup(t);
      f.peer.notify(name, typeof params === "function" ? params(f) : params);
      await setImmediate();
      assert.equal(f.row().state, "closed", name + ": " + label);
    }
    // Only host usage may name no session at all.
    const f = await setup(t);
    f.peer.notify(name, {});
    await setImmediate();
    assert.equal(f.row().state, name === "usage/changed" ? "idle" : "closed", name);
  }
});

test("the host's approval notices close a collaboration session and are ignored only where the session decides approvals itself", async (t) => {
  for (const name of approvalNotices) {
    const collaboration = await setup(t, "collaboration");
    collaboration.peer.notify(name, { sessionId: collaboration.peer.sessionId(), approvalId: "a" });
    await setImmediate();
    assert.equal(collaboration.row().state, "closed", name);
    assert.match(reason(collaboration), /approval or permission/);

    const coding = await setup(t, "coding");
    const before = coding.visible();
    coding.peer.notify(name, { sessionId: coding.peer.sessionId(), approvalId: "a" });
    await setImmediate();
    assert.equal(coding.visible(), before, name);
  }
});

for (const mode of ["collaboration", "coding"] as const) {
  test("every other closing notice closes a " + mode + " session too, and the status and usage notices do not", async (t) => {
    for (const name of closing.filter((n) => mode !== "coding" || !approvalNotices.includes(n))) {
      const f = await setup(t, mode);
      f.peer.notify(name, body(f, name));
      await setImmediate();
      assert.equal(f.row().state, "closed", name);
      assert.match(reason(f), expected(name), name);
    }
    const f = await setup(t, mode);
    const before = f.visible();
    for (const name of ignored) f.peer.notify(name, { sessionId: f.peer.sessionId(), status: "needsInput" });
    await setImmediate();
    assert.equal(f.visible(), before);
  });
}
