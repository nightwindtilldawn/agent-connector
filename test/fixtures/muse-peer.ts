// A scripted MSP host on in-memory streams. It encodes this project's
// assumptions about the protocol (docs/muse.md). It is not a recording of a
// real Muse Code host, and nothing here starts or locates one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

export const FINGERPRINT = "sha256:" + "a".repeat(64);
type Json = Record<string, any>;

/**
 * An editing call as the host reports it: the tool's name and the model's arguments, verbatim. The reference
 * names neither for edits, so both are this project's invention and Connector may not depend on them.
 */
export const editCall = (edit: object, extra: object = {}) => ({ tool: "edit_file", args: JSON.stringify(edit), status: "inProgress", ...extra });
export const MENU = [
  { choiceId: "once", label: "Allow", decision: "approved", scope: "once" },
  { choiceId: "always", label: "Allow for this session", decision: "approvedForSession", scope: "session" },
  { choiceId: "no", label: "Reject", decision: "denied", scope: "once" },
];
/** The approval request for such a call. The path is the host's own, relative to the workspace. */
export const editApproval = (edit: object, path: string, approvalId = "approval-1") => ({
  approvalId,
  currentRequirementId: { approvalId, sourceIndex: 0 },
  toolName: "edit_file",
  rawArgs: JSON.stringify(edit),
  subject: { kind: "fileAccess", access: "write", path, toolName: "edit_file" },
  availableChoices: MENU,
  judgeEscalated: false,
  protectedWrite: false,
});

export function musePeer() {
  // The client writes requests to `input` and reads the host from `output`.
  const input = new PassThrough(),
    output = new PassThrough();
  const methods: string[] = [];
  const calls: Json[] = [];
  const answers: Json[] = [];
  const decisions: Json[] = [];
  const prompts: string[] = [];
  const scenario = {
    home: "",
    workspace: "",
    model: "muse-test-1",
    fingerprint: FINGERPRINT as unknown,
    /** The account/read result. The documented account state: a lane, a display label and whether a credential is needed. */
    account: { state: "accountLogin", label: "example", credentialRequired: true } as unknown,
    /** A request that never gets a response. */
    stall: undefined as string | undefined,
    /** A request answered with a typed error. */
    refuse: undefined as string | undefined,
    sessions: [] as any[],
    items: {} as Record<string, unknown>,
    /** Merged over the session/start result. */
    session: {} as Json,
    /** Merged over the turn/start acknowledgement. */
    startAck: {} as Json,
    announceTurn: true,
    /** Send turn/started before the acknowledgement, as the session/start fixture does for sessions. */
    noticeFirst: false,
    cancelCompletes: true,
    decideAck: {} as Json,
    /** Host frames sent right after the session/start result: in the same write, or one event-loop turn later. */
    afterStart: undefined as (() => void) | undefined,
    afterStartPacked: true,
    onMethod: undefined as ((method: string, params: Json) => void) | undefined,
  };
  let initialized = false;
  let sessionId = "";
  let turnId = "";
  let hostId = 0;
  let buffer = "";
  let packed: string[] | undefined;
  const send = (fields: object) => {
    const line = JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n";
    if (packed) packed.push(line);
    else output.write(line);
  };
  const notify = (method: string, params: object) => send({ method, params, emittedAtMs: Date.now() });
  /** Every frame the callback sends reaches the client in one write. */
  function pack(frames: () => void) {
    packed = [];
    try {
      frames();
    } finally {
      const lines = packed;
      packed = undefined;
      if (lines.length) output.write(lines.join(""));
    }
  }
  input.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (line) receive(JSON.parse(line));
    }
  });
  function finish(terminal = "completed", turn = turnId) {
    notify("turn/completed", { sessionId, turnId: turn, terminal, viewCursor: randomUUID() });
  }
  function receive(msg: Json) {
    assert.equal(msg.jsonrpc, "2.0");
    if (msg.method === undefined) {
      answers.push(msg);
      return;
    }
    methods.push(msg.method);
    calls.push(msg);
    scenario.onMethod?.(msg.method, msg.params);
    if (msg.id === undefined) {
      if (msg.method === "initialized") initialized = true;
      return;
    }
    assert.ok(Number.isSafeInteger(msg.id));
    if (scenario.stall === msg.method) return;
    if (scenario.refuse === msg.method) return send({ id: msg.id, error: { code: -32602, message: "private host detail", data: { secret: "host" } } });
    // Until the handshake completes the host rejects every other request.
    if (msg.method !== "initialize" && !initialized) return send({ id: msg.id, error: { code: -32600, message: "not initialized" } });
    const reply = (result: object) => send({ id: msg.id, result });
    const p: Json = msg.params;
    switch (msg.method) {
      case "initialize":
        assert.deepEqual(p, { clientInfo: { name: "agent-connector", version: "0.1.0" } });
        return reply({
          schema: { fingerprint: scenario.fingerprint, version: 1 },
          serverInfo: { name: "muse-fixture", version: "0.0.0-fixture" },
          museHome: scenario.home,
          platformOs: "windows",
          grantedCapabilities: [],
        });
      case "account/read":
        assert.deepEqual(p, {});
        return send({ id: msg.id, result: scenario.account });
      case "session/list": {
        const from = p.cursor ? Number(p.cursor) : 0;
        const page = scenario.sessions.slice(from, from + p.limit);
        return reply({ sessions: page, nextCursor: from + p.limit < scenario.sessions.length ? String(from + p.limit) : null });
      }
      case "session/read":
        return reply({ session: scenario.sessions.find((s) => s.sessionId === p.sessionId) ?? { sessionId: "other" }, items: scenario.items[p.sessionId] });
      case "session/start": {
        sessionId = p.sessionId;
        const session = {
          sessionId,
          workspaceRoot: p.workspaceRoot,
          modelId: p.modelId,
          providerId: null,
          activeTurnId: null,
          forkedFrom: null,
          path: "",
          status: "loaded",
          turnCount: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...scenario.session,
        };
        notify("session/started", { session });
        const after = scenario.afterStart;
        if (!after) return reply({ session });
        if (scenario.afterStartPacked)
          return pack(() => {
            reply({ session });
            after();
          });
        reply({ session });
        setImmediate(after);
        return;
      }
      case "turn/start": {
        assert.deepEqual(Object.keys(p).sort(), ["commandId", "input", "sessionId"]);
        assert.equal(p.sessionId, sessionId);
        assert.equal(p.input.length, 1);
        assert.equal(p.input[0].type, "text");
        prompts.push(p.input[0].text);
        turnId = p.commandId;
        const ack = { commandId: p.commandId, turnId, disposition: "started", ...scenario.startAck };
        if (scenario.noticeFirst && scenario.announceTurn) notify("turn/started", { sessionId, turnId });
        reply(ack);
        if (!scenario.noticeFirst && scenario.announceTurn) notify("turn/started", { sessionId, turnId });
        return;
      }
      case "turn/cancel":
        assert.equal(p.sessionId, sessionId);
        reply({ commandId: p.commandId, status: "accepted" });
        if (scenario.cancelCompletes) finish("cancelled", p.turnId);
        return;
      case "approval/decide":
        decisions.push(p);
        reply({ commandId: p.commandId, status: "accepted", approvalId: p.approvalId, terminal: true, ...scenario.decideAck });
        notify("approval/resolved", { sessionId, approvalId: p.approvalId, decidedByCommandId: p.commandId });
        return;
      default:
        return send({ id: msg.id, error: { code: -32601, message: "unknown method" } });
    }
  }
  return {
    input,
    output,
    methods,
    calls,
    answers,
    decisions,
    prompts,
    scenario,
    send,
    notify,
    finish,
    pack,
    sessionId: () => sessionId,
    turnId: () => turnId,
    startItem(kind: string, extra: object = {}, turn = turnId) {
      const itemId = randomUUID();
      notify("item/started", { sessionId, turnId: turn, item: { itemId, kind, ...extra }, viewCursor: randomUUID() });
      return itemId;
    },
    delta: (itemId: string, delta: string, field?: string) =>
      notify("item/delta", { sessionId, itemId, delta, ...(field && { field }), viewCursor: randomUUID() }),
    updateItem: (itemId: string, kind: string, extra: object = {}) => notify("item/updated", { sessionId, turnId, item: { itemId, kind, ...extra } }),
    completeItem: (itemId: string, kind: string, extra: object = {}) =>
      notify("item/completed", { sessionId, turnId, item: { itemId, kind, ...extra }, viewCursor: randomUUID() }),
    /** One streamed agent message whose committed text is the concatenation. */
    say(...parts: string[]) {
      const itemId = randomUUID();
      notify("item/started", { sessionId, turnId, item: { itemId, kind: "agentMessage" } });
      for (const part of parts) notify("item/delta", { sessionId, itemId, delta: part });
      notify("item/completed", { sessionId, turnId, item: { itemId, kind: "agentMessage", text: parts.join("") } });
      return itemId;
    },
    /** A host-initiated approval request. The response is a receipt only. */
    approval(params: object) {
      const id = ++hostId;
      send({ id, method: "approval/request", params: { sessionId, turnId, ...params } });
      return id;
    },
    request(method: string, params: object) {
      const id = ++hostId;
      send({ id, method, params });
      return id;
    },
  };
}
export type MusePeer = ReturnType<typeof musePeer>;
