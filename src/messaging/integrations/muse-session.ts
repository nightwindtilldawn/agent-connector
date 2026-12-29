// One supervised Muse Code session over MSP, for a scripted in-memory peer only
// (docs/muse.md). The caller owns the streams and proves its authority on every
// step. Every message shape here is an assumption until a real host confirms it.
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { ConversationItem } from "../../agents/types.ts";
import type { Db } from "../../db.ts";
import { MspClient, type MspObject } from "../../msp-client.ts";
import { addPlanReport, PLAN_LIMITS, planArguments } from "../../plan-reports.ts";
import type { Requests } from "../../requests.ts";
import type { AgentIntegration, Delivery, DispatchResult, Eligibility, SessionInfo, StopStatus } from "../integration.ts";
import { canonicalPath } from "../projects.ts";
import { described, fileKeys, fileStamp, visible } from "./acp-tools.ts";
import { workspaceRead } from "./grok-read.ts";
import { MUSE_PROVIDER, museHandshake, record } from "./muse.ts";

export const MUSE_MANAGED = "muse-managed";
/** owner: desktop owner text only. collaboration: peers can start turns. coding: each change to a workspace file is reviewed. */
export type MuseMode = "owner" | "collaboration" | "coding";
const CLOSED = "The Muse Code session is closed.";
const BUSY = "The Muse Code session is in a turn.";
const UNSUPPORTED = "Unsupported native input.";
const NOTE = "Scripted offline check. Connector cannot limit provider charges on a real route.";
const RECENT_RECEIPTS = 128;
// Sixty-four turns at the per-turn maximum of sixty-four items. The session closes at this count (docs/muse.md).
const ITEM_LIMIT = 4096;
const TEXT_LIMIT = 32000;
const OWNER_DECISION_MS = 10 * 60_000;
// Every notification name read from the 1.5 reference has a place here or in the handler (docs/muse.md).
// A name found in neither closes the session.
// Ignored: status or usage. Nothing in these can change what the session may do, and nothing is read from them.
const IGNORED = new Set([
  "session/started",
  "session/statusChanged",
  "session/tokenUsage",
  "session/contextUsage",
  "usage/changed",
  "turn/modelAttemptStarted",
]);
// The host's own account of an approval. The coding mode decides approvals itself. Every other mode closes on one.
const APPROVAL_NOTICES = new Set(["approval/requested", "approval/resolved"]);
const ACCOUNT = "The Muse Code account changed.";
const PERMISSION = "The host reported an approval or permission change.";
const TOOLS = "The host reported tool, plugin or extension activity.";
const SESSION = "The host reported a change to the session.";
const OUTSIDE = "The host sent a notice outside a supervised text session.";
const CLOSING = new Map<string, string>();
function closes(reason: string, names: string) {
  for (const name of names.split(" ")) CLOSING.set(name, reason);
}
closes(ACCOUNT, "account/changed account/loginCompleted");
closes(
  PERMISSION,
  "admission/requested admission/resolved approval/reviewing approval/updated session/approvalModeChanged session/permissionProfileChanged session/rulesChanged",
);
closes(
  TOOLS,
  "backgroundTerminal/inboxItemDrained computerUse/activity computerUse/preview/frame computerUseSetup/changed cua/lockChanged " +
    "mcpServer/forfeited mcpServer/oauthLoginCompleted monitor/inboxItemAdmitted monitor/inboxItemDrained monitor/inboxItemVoided " +
    "plugin/changed plugin/marketplaceChanged plugin/removed plugin/replyCallEnded plugin/replyCallStarted pluginData/changed " +
    "session/runningHooksChanged skill/changed turn/toolBatchSubmitted",
);
closes(
  SESSION,
  "session/activationChanged session/branchChanged session/closed session/driveChanged session/goalChanged session/leaveCompleted " +
    "session/listChanged session/modelChanged session/modelFallbackChanged session/modelRouteUnserved session/nameChanged session/reasoningEffortChanged",
);
closes(
  OUTSIDE,
  "feedback/solicited initialized journal/confirmThrough log/gap log/physicalLine log/physicalReset log/record model/completed " +
    "peer/inboxItemDrained peer/settlementsChanged recap/completed session/eventLogDegraded session/logFlushDegraded session/viewHealthChanged " +
    "turn/foregroundCompleted turn/modelRetryScheduled turn/retracted turn/retryScheduled turn/unqueued " +
    "userInput/engaged userInput/requested userInput/settled view/gap",
);
const planStatus: Record<string, string> = { pending: "pending", inProgress: "in_progress", in_progress: "in_progress", completed: "completed" };

/** Commands and new sessions are identified by client-minted UUIDv7 values. */
export function uuidv7(now = Date.now()) {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = 0x70 | (bytes[6] & 0x0f);
  bytes[8] = 0x80 | (bytes[8] & 0x3f);
  const hex = bytes.toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

// The host's own read tool. It may finish without asking when it read an ordinary workspace file.
const READ_TOOL = "read_file";
const MAX_CALLS = 64;
const MAX_WAITING = 8;
const LONGEST_ARGS = 32_000;
/** A mode the host already defines. Neither lets a tool the policy does not know run without a decision. */
const approvalMode = (mode: MuseMode) => (mode === "coding" ? "promptUnmatched" : "denyUnmatched");

/** The arguments the model wrote, as fields. They are usually JSON, and always shown as they are. */
function fields(args: string) {
  try {
    return record(JSON.parse(args));
  } catch {
    return undefined;
  }
}
/** An ordinary file in the workspace, or a new one there. Links, hidden files and secret-looking names are not. */
const ordinary = (workspace: string, path: unknown): path is string => typeof path === "string" && workspaceRead(workspace, path);
/** Ordinary workspace files the arguments name. The host's own words, used only to notice a change on disk. */
function filesIn(workspace: string, args: string) {
  return Object.entries(fields(args) ?? {}).flatMap(([key, value]) =>
    /path|file/i.test(key) && ordinary(workspace, value) ? [resolve(workspace, value)] : [],
  );
}

export interface MuseSessionOptions {
  input: Writable;
  output: Readable;
  workspace: string;
  db: Db;
  expectedModel: string;
  /** The account the owner stated. No session is created unless the host reports exactly this sign-in. */
  account: string;
  /** The data folder a started host was given. The host must report exactly this folder. */
  home?: string;
  mode?: MuseMode;
  /** Owner cards. Required for coding and refused in every other mode. */
  requests?: Requests;
  signal: AbortSignal;
  disconnected: () => void;
  /** Revalidate the supervised identity at the protocol boundary. */
  supervised: (nativeId?: string) => boolean;
  changed?: () => void;
  turnTimeoutMs?: number;
  ownerDecisionMs?: number;
}

interface Turn {
  messageId: string;
  commandId: string;
  turnId?: string;
  acknowledged: boolean;
  /** The host reported this turn as started or completed. Counted only with a valid acknowledgement. */
  evidence?: true;
  /** The host reported a terminal state, possibly before acknowledging the command. */
  done?: true;
  /** Approval requests that wait for the acknowledgement or for the card before them. */
  approvals: MspObject[];
  /** Each file the turn's calls name: its last explained state, and the approved calls that may be changing it now. */
  files: Tracked[];
  /** The name of a file, however the host writes it. Two spellings can turn out to be one file later. */
  key: (path: string) => string;
  cancelling?: true;
  /** The host refused the one cancellation this turn gets. */
  cancelRefused?: true;
  until: number;
  timer: ReturnType<typeof setTimeout>;
  /** This turn's text items by id. Only agent text is displayed. */
  items: Map<string, "agentMessage" | "hidden">;
  /** Items the host committed. Nothing more is accepted for them. */
  completed: Set<string>;
}
interface Tracked {
  /** As first written. Every check looks here, so another spelling is never taken for a change. */
  path: string;
  stamp: string | undefined;
  /** When the state was last explained, in order. */
  at: number;
  writers: Set<Call>;
}
/** One tool call as the host announced it. */
interface Call {
  tool: string;
  /** Verbatim. The approval request must carry the same text. */
  args: string;
  /** The files the arguments name. */
  files: string[];
  state: "announced" | "requested" | "granted" | "denied";
  /** What the owner or the read rule let it do. */
  name?: "Edit" | "Read";
}

/** Offline qualification only. Never register this in the engine. */
export async function scriptedMuseSession(options: MuseSessionOptions): Promise<{ integration: AgentIntegration; close: () => void }> {
  if (options.db.prepare("PRAGMA database_list").get()?.file !== "") throw Error("A disposable in-memory ledger is required.");
  const mode = options.mode ?? "owner";
  if (!["owner", "collaboration", "coding"].includes(mode) || !options.supervised || !options.signal || !options.disconnected || !options.expectedModel)
    throw Error("Invalid supervised session capabilities.");
  if (typeof options.account !== "string" || !options.account.trim()) throw Error("Invalid supervised session capabilities.");
  if (!!options.requests !== (mode === "coding")) throw Error("Invalid supervised session capabilities.");
  const workspace = isAbsolute(options.workspace) && canonicalPath(options.workspace);
  if (!workspace) throw Error("A Muse Code session needs an existing absolute workspace.");
  options.signal.throwIfAborted();
  const client = new MspClient(options.input, options.output);
  const nativeId = uuidv7();
  let ready = false;
  const info: SessionInfo = { agent: MUSE_MANAGED, sessionId: randomUUID(), title: "Muse Code (scripted)", workspace };
  const started = Date.now();
  let updated = started;
  let closedReason = CLOSED;
  let active: Turn | undefined;
  let stop: { id: string; status: StopStatus } | undefined;
  let permission: string | undefined;
  /** The call the waiting card is about. */
  let carded: Call | undefined;
  let decisionTimer: ReturnType<typeof setTimeout> | undefined;
  let plans = 0;
  const receipts = new Set<string>();
  // Every item id the session has seen, text or edit. An id belongs to the turn that opened it and
  // is never forgotten, so no later turn can reopen one.
  const opened = new Set<string>();
  const transcript: ConversationItem[] = [];
  // A row is written only through the turn that opened its item.
  const rowId = (kind: "answer" | "tool", turn: Turn, id: string) => kind + ":" + turn.commandId + ":" + id;
  /** False once the session has seen as many ids as it can remember. It closes instead of forgetting one. */
  function open(id: string) {
    if (opened.size >= ITEM_LIMIT) {
      expire("The Muse Code session reached its item limit. Start a new session to continue.");
      return false;
    }
    opened.add(id);
    return true;
  }
  function show(row: ConversationItem) {
    transcript.push(row);
    if (transcript.length > 100) transcript.shift();
  }
  const calls = new Map<string, Call>();
  // Decisions identify a requirement by approval id and source index, without its item or turn.
  // There can be at most one accepted request per opened item, so ITEM_LIMIT bounds both sets.
  const approvalIds = new Set<string>();
  const grant = Object.freeze({ decision: "allow" });
  const refuse = Object.freeze({ decision: "deny" });
  const changed = () => {
    updated = Date.now();
    options.changed?.();
  };

  // One cancellation per turn. Terminal evidence is the host's own completion, never this acknowledgement.
  function cancel(refused?: () => void) {
    const turn = active;
    if (!turn?.turnId || turn.cancelling || !client.open) return;
    turn.cancelling = true;
    // The refusal counts where its frame stands, so a later completion in the same read cannot overtake it.
    const settle = () => {
      if (turn.cancelRefused) return;
      turn.cancelRefused = true;
      refused?.();
    };
    client.request("turn/cancel", { commandId: uuidv7(), sessionId: nativeId, turnId: turn.turnId }, 15_000, (ack) => ack || settle()).catch(settle);
  }
  // An in-memory host can answer the cancellation before the pipe closes. Nothing it says after the decision to close counts.
  let closing = false;
  function shut(reason?: string) {
    if (closing || !client.open) return;
    closing = true;
    cancel();
    client.close(reason);
  }
  function expire(reason: string) {
    if (closing || !client.open) return;
    closedReason = condemned ?? reason;
    shut();
  }
  // A host request is judged the moment it arrives, so the verdict cannot depend on how frames
  // are grouped. Only the close waits, until the response to that request has been written.
  let condemned: string | undefined;
  function condemn(reason: string) {
    if (closing || condemned || !client.open) return;
    condemned = reason;
    queueMicrotask(() => expire(reason));
    changed();
  }
  function authorized() {
    if (closing || condemned || !client.open || options.signal.aborted) return false;
    try {
      if (options.supervised(ready ? nativeId : undefined) === true) return true;
    } catch {
      // Fail closed when authority cannot be checked.
    }
    expire("Access to this Muse Code conversation is unavailable.");
    return false;
  }
  const live = () => ready && authorized();
  const matches = (id: string) => id === info.sessionId && live();
  function remember(messageId: string) {
    receipts.add(messageId);
    if (receipts.size > RECENT_RECEIPTS) receipts.delete(receipts.values().next().value!);
  }
  function withdraw() {
    clearTimeout(decisionTimer);
    decisionTimer = undefined;
    if (permission) options.requests?.withdraw(permission);
    permission = undefined;
    carded = undefined;
  }
  /** Whether a file changed that no approved call can explain. */
  const unexplained = (turn: Turn) =>
    reconciled(turn).some(({ path, stamp, writers }) => !writers.size && (stamp === undefined || fileStamp(workspace as string, [path]) !== stamp));
  let explained = 0;
  /**
   * The turn's files, with the spellings joined that by now are known to be one file. Until then its folder held no
   * name to tell by, so neither was there. The state explained last is the file's.
   */
  function reconciled(turn: Turn) {
    const files = new Map<string, Tracked>();
    for (const file of turn.files) {
      const key = turn.key(file.path);
      const other = files.get(key);
      const [kept, joined] = other && other.at > file.at ? [other, file] : [file, other];
      for (const writer of joined?.writers ?? []) kept.writers.add(writer);
      files.set(key, kept);
    }
    turn.files = [...files.values()];
    return turn.files;
  }
  function track(turn: Turn, path: string): Tracked {
    const key = turn.key(path);
    const known = reconciled(turn).find((file) => turn.key(file.path) === key);
    if (known) return known;
    const file = { path, stamp: fileStamp(workspace as string, [path]), at: ++explained, writers: new Set<Call>() };
    turn.files.push(file);
    return file;
  }
  /** The host ended a call. It asks for nothing more, and later changes are not its own. */
  function ended(turn: Turn, id: string, call: Call) {
    for (const file of turn.files)
      if (file.writers.delete(call)) {
        file.stamp = fileStamp(workspace as string, [file.path]);
        file.at = ++explained;
      }
    if (call.state !== "requested") return;
    call.state = "denied";
    turn.approvals = turn.approvals.filter((params) => params.itemId !== id);
    if (carded === call) withdraw();
    changed();
    present();
  }
  function unapprovedTool() {
    // A local client can act before asking. Never keep a claimed success or
    // return this connection to the idle pool.
    if (active) {
      const answers = rowId("answer", active, "");
      for (let i = transcript.length - 1; i >= 0; i--) if (transcript[i].id.startsWith(answers)) transcript.splice(i, 1);
    }
    expire("Native tool activity without approval. Inspect the workspace before continuing.");
  }
  // A turn the host finished before acknowledging it keeps the slot until the acknowledgement confirms it.
  function endTurn(release = active?.acknowledged) {
    if (!active) return;
    active.done = true;
    active.approvals = [];
    calls.clear();
    withdraw();
    if (stop?.status.state === "waiting") stop.status = { state: "refused", reason: "The turn finished before cancellation." };
    if (release) {
      clearTimeout(active.timer);
      active = undefined;
    }
    changed();
  }

  function onItem(method: string, params: MspObject) {
    const item = record(params.item);
    const id = item?.itemId;
    // An item belongs to a turn the host has named. Before that nothing binds it.
    if (
      !active?.turnId ||
      active.done ||
      params.turnId !== active.turnId ||
      !item ||
      typeof id !== "string" ||
      !id ||
      id.length > 128 ||
      typeof item.kind !== "string"
    )
      return expire("Unexpected native output.");
    if (item.kind === "agentMessage" || item.kind === "userMessage" || item.kind === "reasoning") {
      const known = active.items.get(id);
      const kind = item.kind === "agentMessage" ? "agentMessage" : "hidden";
      if (method === "item/started" ? opened.has(id) || active.items.size >= 64 : known !== kind || active.completed.has(id))
        return expire("Unexpected native output.");
      if (method === "item/started" && !open(id)) return;
      active.items.set(id, kind);
      if (method === "item/completed") active.completed.add(id);
      if (kind !== "agentMessage" || method !== "item/completed") return;
      // Committed text replaces the streamed preview.
      if (typeof item.text !== "string") return expire("Unexpected native output.");
      const key = rowId("answer", active, id);
      const row = transcript.find((r) => r.id === key);
      if (row) row.text = item.text.slice(0, TEXT_LIMIT);
      else if (item.text) show({ id: key, role: "assistant", at: Date.now(), text: item.text.slice(0, TEXT_LIMIT) });
      return changed();
    }
    // Everything else is tool activity. Only announced calls in coding mode qualify.
    if (mode !== "coding" || item.kind !== "toolCall") return expire("The supervised session attempted tool use.");
    const known = calls.get(id);
    if (method === "item/started") {
      const { tool, args } = item;
      if (typeof tool !== "string" || !tool || tool.length > 128 || typeof args !== "string" || args.length > LONGEST_ARGS)
        return expire("Unqualified native tool.");
      if (calls.size >= MAX_CALLS || opened.has(id)) return expire("Unqualified native tool.");
      // A call's id is an item id like any other. It is never reopened, as a call or as text.
      if (!open(id)) return;
      const files = filesIn(workspace as string, args);
      for (const file of files) track(active, file);
      calls.set(id, { tool, args, files, state: "announced" });
    } else if (!known) return expire("Unknown native tool.");
    const call = calls.get(id)!;
    // A committed call takes no further progress and no second result.
    if (active.completed.has(id)) return expire("Changed native tool.");
    if ((item.tool !== undefined && item.tool !== call.tool) || (item.args !== undefined && item.args !== call.args)) return expire("Changed native tool.");
    // An open call has not run yet, or is running with its approval. Any other status is final.
    if (item.status === "inProgress" && method !== "item/completed") return;
    active.completed.add(id);
    // These say that the tool did not do its work. The files are still checked when the turn ends.
    if (["failed", "cancelled", "rejected", "timedOut"].includes(String(item.status))) return ended(active, id, call);
    if (call.state === "announced" && call.tool === READ_TOOL && ordinary(workspace as string, fields(call.args)?.path)) call.name = "Read";
    else if (call.state !== "granted") return unapprovedTool();
    if (item.status !== "completed" || !call.name) return unapprovedTool();
    ended(active, id, call);
    const files = call.files.map((file) => relative(workspace as string, file));
    show({ id: rowId("tool", active, id), role: "tool", at: Date.now(), tool: { name: call.name, input: files.join(", ") || call.tool } });
    changed();
  }

  client.onNotification = (method, params) => {
    if (!authorized()) return;
    // A closing notice closes the session whichever session it names. The account notices name none.
    const fatal = CLOSING.get(method) ?? (mode !== "coding" && APPROVAL_NOTICES.has(method) ? PERMISSION : undefined);
    if (fatal) return expire(fatal);
    const session = record(params.session);
    // One private pipe carries one session. Every identifier supplied must name it.
    // Subscription usage belongs to the host, so that one notice may name no session.
    if (
      (params.sessionId === undefined && !session && method !== "usage/changed") ||
      (params.sessionId !== undefined && params.sessionId !== nativeId) ||
      (params.session !== undefined && session?.sessionId !== nativeId)
    )
      return expire("Unexpected native session.");
    if (session && (session.modelId !== options.expectedModel || canonicalPath(session.workspaceRoot) !== workspace))
      return expire("The supervised model or workspace could not be verified.");
    if (IGNORED.has(method) || (mode === "coding" && APPROVAL_NOTICES.has(method))) return;
    if (method === "turn/started") {
      if (!active || active.done || typeof params.turnId !== "string" || !params.turnId || (active.turnId !== undefined && params.turnId !== active.turnId))
        return expire("Unexpected native turn.");
      active.turnId = params.turnId;
      // The host began this exact command. It counts once the acknowledgement names the same turn.
      active.evidence = true;
      if (active.acknowledged) remember(active.messageId);
      return changed();
    }
    if (method === "item/started" || method === "item/updated" || method === "item/completed") return onItem(method, params);
    if (method === "item/delta") {
      const kind = typeof params.itemId === "string" ? active?.items.get(params.itemId) : undefined;
      if (
        !active?.turnId ||
        active.done ||
        !kind ||
        typeof params.delta !== "string" ||
        (params.turnId !== undefined && params.turnId !== active.turnId) ||
        active.completed.has(params.itemId as string)
      )
        return expire("Unexpected native output.");
      if (kind !== "agentMessage" || (params.field !== undefined && params.field !== "text")) return;
      const id = rowId("answer", active, params.itemId as string);
      const row = transcript.find((r) => r.id === id);
      if (!row) show({ id, role: "assistant", at: Date.now(), text: params.delta.slice(0, TEXT_LIMIT) });
      else if ((row.text?.length ?? 0) < TEXT_LIMIT) row.text = (row.text + params.delta).slice(0, TEXT_LIMIT);
      return changed();
    }
    if (method === "session/todoListChanged") {
      // A whole-list replacement. Owner text sessions do not report plans.
      if (mode === "owner" || !Array.isArray(params.items) || !params.items.length || params.items.length > PLAN_LIMITS.steps) return;
      const plan = planArguments({
        plan: params.items.map((raw) => {
          const entry = record(raw);
          return { step: entry?.content, status: planStatus[String(entry?.status)] };
        }),
      });
      if (plan.ok && addPlanReport(options.db, MUSE_MANAGED + ":" + info.sessionId, "msp:" + ++plans, plan.steps).ok) changed();
      return;
    }
    if (method === "turn/completed") {
      if (!active?.turnId || active.done || params.turnId !== active.turnId) return expire("Unexpected native turn.");
      // A client can change a file without reporting it.
      if (unexplained(active)) return unapprovedTool();
      if (params.terminal === "completed") {
        active.evidence = true;
        if (active.acknowledged) remember(active.messageId);
      } else if (params.terminal === "cancelled") {
        if (stop?.status.state === "waiting") stop.status = { state: "stopped" };
      } else return expire("The Muse Code turn failed.");
      return endTurn();
    }
    // A name the reference does not list. Fail closed.
    expire("Unrecognized host notification.");
  };

  client.onRequest = (method, params) => {
    // The response is only a presentation receipt. The decision is a separate command.
    if (method === "approval/request") {
      // Nothing can be asked of a session that has not opened.
      if (ready) onApproval(params);
      else condemn(UNQUALIFIED);
      return {};
    }
    // User input, elicitation and every other host request are outside this session.
    condemn("The supervised session attempted an unsupported request.");
    return undefined;
  };
  // What ties a request to this session, turn and call, against the session as it is right now.
  function qualify(params: MspObject, state: "announced" | "requested") {
    const requests = options.requests;
    const subject = record(params.subject);
    const requirement = record(params.currentRequirementId);
    const call = typeof params.itemId === "string" ? calls.get(params.itemId) : undefined;
    const choices = Array.isArray(params.availableChoices) ? params.availableChoices.map(record) : [];
    // Only a choice for this one request. The labels are the host's, the decision and scope are the protocol's.
    const pick = (decision: string) => {
      const found = choices.filter((c) => c?.decision === decision && c.scope === "once");
      const id = found.length === 1 ? found[0]?.choiceId : undefined;
      return typeof id === "string" && id.trim() && choices.filter((c) => c?.choiceId === id).length === 1 ? id : undefined;
    };
    const allow = pick("approved"),
      deny = pick("denied");
    const approvalId = params.approvalId;
    if (
      mode !== "coding" ||
      !requests ||
      !active?.turnId ||
      active.done ||
      stop?.status.state === "waiting" ||
      params.sessionId !== nativeId ||
      params.turnId !== active.turnId ||
      typeof approvalId !== "string" ||
      !approvalId.trim() ||
      approvalId.length > 256 ||
      requirement?.approvalId !== approvalId ||
      requirement.sourceIndex !== 0 ||
      !allow ||
      !deny ||
      typeof subject?.kind !== "string" ||
      call?.state !== state ||
      active.completed.has(params.itemId as string) ||
      params.toolName !== call.tool ||
      params.rawArgs !== call.args
    )
      return;
    return { requests, turn: active, subject, call, allow, deny, approvalId };
  }
  type Request = NonNullable<ReturnType<typeof qualify>>;
  const UNQUALIFIED = "The supervised session attempted an unqualified tool request.";
  // Runs as the request arrives, in order with every other frame. A request that fits reserves its call at once.
  function onApproval(params: MspObject) {
    if (!live()) return;
    const request = qualify(params, "announced");
    if (!request || approvalIds.has(request.approvalId) || request.turn.approvals.length >= MAX_WAITING) return condemn(UNQUALIFIED);
    approvalIds.add(request.approvalId);
    request.call.state = "requested";
    request.turn.approvals.push(params);
    present();
  }
  // One request at a time, and none before the host confirms this exact command and turn.
  // The whole request is checked again when its turn comes.
  function present() {
    while (active?.acknowledged && !active.done && !permission && stop?.status.state !== "waiting" && active.approvals.length) {
      const request = qualify(active.approvals.shift()!, "requested");
      if (!request) return condemn(UNQUALIFIED);
      judge(request);
    }
  }
  // Both the tool arguments and the host's permission subject must identify the same eligible file.
  function matchesFile({ call, subject, turn }: Request) {
    const root = workspace as string;
    const args = fields(call.args);
    if (!ordinary(root, subject.path) || !ordinary(root, args?.path)) return false;
    const key = turn.key(subject.path);
    return Object.entries(args!).every(([field, value]) => !/path|file/i.test(field) || (ordinary(root, value) && turn.key(value) === key));
  }
  /** Reads of ordinary workspace files go ahead. A change to one needs the owner. Everything else is declined. */
  function judge(request: Request) {
    const { subject, call, turn } = request;
    const { path } = subject;
    if (subject.kind !== "fileAccess" || typeof path !== "string" || !matchesFile(request)) return decide(request, false);
    const file = resolve(workspace as string, path);
    if (subject.access === "read") {
      if (call.tool !== READ_TOOL && call.tool !== "search_files") return decide(request, false);
      call.name = "Read";
      return decide(request, true);
    }
    if (subject.access !== "write" || call.tool === READ_TOOL || call.tool === "search_files") return decide(request, false);
    const seen = track(turn, file);
    const stamp = fileStamp(workspace as string, [seen.path]);
    if (stamp === undefined || (!seen.writers.size && seen.stamp !== stamp)) return unapprovedTool();
    card(request, file, seen.path, stamp);
  }
  function decide({ turn, call, allow, deny, approvalId }: Request, granted: boolean) {
    // Record the decision before the host can report progress on it.
    call.state = granted ? "granted" : "denied";
    client
      .request(
        "approval/decide",
        { sessionId: nativeId, commandId: uuidv7(), approvalId, requirementId: { approvalId, sourceIndex: 0 }, choiceId: granted ? allow : deny },
        15_000,
        // Judged where the answer stands, before any progress the host reports after it.
        (ack) => {
          if (ack?.status !== "accepted" || ack.approvalId !== approvalId || (granted && ack.terminal !== true))
            expire("The approval decision was not confirmed.");
        },
      )
      .catch(() => expire("The approval decision was not confirmed."));
    if (active === turn) changed();
  }
  function card(request: Request, file: string, checked: string, stamp: string) {
    const { requests, turn, call } = request;
    const unchanged = () => matchesFile(request) && ordinary(workspace as string, checked) && fileStamp(workspace as string, [checked]) === stamp;
    const decisionUntil = Math.min(turn.until, Date.now() + (options.ownerDecisionMs ?? OWNER_DECISION_MS));
    const name = relative(workspace as string, file);
    const id = requests.add(
      MUSE_MANAGED,
      {
        kind: "permission",
        sessionId: info.sessionId,
        cwd: workspace as string,
        toolName: "Edit",
        summary: "Edit " + visible(name),
        // The host sends no separate before and after. The owner sees the tool's whole arguments.
        detail: visible(file + (existsSync(file) ? "" : "  (new file)") + "\n\n" + call.tool + "\n" + described(fields(call.args) ?? call.args)),
        input: {},
        suggestions: [],
        questions: [],
      },
      (response) => {
        permission = undefined;
        carded = undefined;
        clearTimeout(decisionTimer);
        if (!live() || active !== turn || call.state !== "requested") return;
        const granted = response === grant && Date.now() < decisionUntil && unchanged();
        if (granted) {
          call.name = "Edit";
          track(turn, file).writers.add(call);
        }
        decide(request, granted);
        present();
      },
      (_request, decision) => {
        if (decision.kind === "deny") return refuse;
        if (
          decision.kind !== "allow" ||
          !live() ||
          active !== turn ||
          call.state !== "requested" ||
          Date.now() >= decisionUntil ||
          stop?.status.state === "waiting"
        )
          return;
        // The file must still be the one the owner was shown.
        return unchanged() ? grant : undefined;
      },
    );
    permission = id;
    carded = call;
    decisionTimer = setTimeout(
      () => {
        if (permission === id) requests.settle(id);
      },
      Math.max(0, decisionUntil - Date.now()),
    );
    changed();
  }
  const poll = setInterval(authorized, 1000);
  poll.unref();
  // Ask the host to stop the turn before the pipe goes away.
  const aborted = () => shut("aborted");
  options.signal.addEventListener("abort", aborted, { once: true });
  client.onClosed = () => {
    clearInterval(poll);
    options.signal.removeEventListener("abort", aborted);
    if (active) clearTimeout(active.timer);
    calls.clear();
    withdraw();
    if (stop?.status.state === "waiting") stop.status = { state: "refused", reason: CLOSED };
    changed();
    options.disconnected();
  };

  async function dispatch(id: string, message: { id: string; text: string }): Promise<DispatchResult> {
    if (!matches(id)) return { state: "refused", reason: CLOSED };
    if (active) return { state: "refused", reason: BUSY };
    const text = message.text;
    if (typeof text !== "string" || !text.trim() || text.length > TEXT_LIMIT || /^\s*[/@!]/.test(text) || text.includes("\0"))
      return { state: "refused", reason: UNSUPPORTED };
    const commandId = uuidv7();
    const until = Date.now() + (options.turnTimeoutMs ?? 120_000);
    const turn: Turn = {
      messageId: message.id,
      commandId,
      acknowledged: false,
      until,
      timer: setTimeout(() => expire("Muse Code reached its time limit."), until - Date.now()),
      items: new Map(),
      completed: new Set(),
      approvals: [],
      files: [],
      key: fileKeys(workspace as string),
    };
    active = turn;
    show({ id: commandId, role: "user", at: Date.now(), text });
    changed();
    // The host's answer takes effect where its frame stands among the others, so frames that follow it
    // in the same read are judged against the acknowledged or refused turn. Anything it leaves undecided is uncertain.
    let outcome: DispatchResult | undefined;
    const settled = (ack?: MspObject) => {
      if (outcome || active !== turn || !live()) return;
      if (!ack) {
        // An error for a turn the host already reported as started contradicts it.
        if (turn.turnId !== undefined || turn.evidence || turn.done || turn.approvals.length || turn.items.size || calls.size)
          return expire("The Muse Code host did not start exactly this turn.");
        // A typed refusal started nothing.
        const at = transcript.findIndex((row) => row.id === commandId);
        if (at >= 0) transcript.splice(at, 1);
        endTurn(true);
        outcome = { state: "refused", reason: "Muse Code refused the turn." };
        return;
      }
      if (
        ack.commandId !== commandId ||
        typeof ack.turnId !== "string" ||
        !ack.turnId ||
        ack.disposition !== "started" ||
        (turn.turnId !== undefined && turn.turnId !== ack.turnId)
      ) {
        turn.turnId ??= typeof ack.turnId === "string" ? ack.turnId : undefined;
        return expire("The Muse Code host did not start exactly this turn.");
      }
      turn.turnId = ack.turnId;
      turn.acknowledged = true;
      if (turn.evidence) remember(message.id);
      if (turn.done) endTurn();
      else present();
      outcome = { state: "queued", receipt: message.id };
    };
    try {
      // No queue, steer or replace disposition, no attachments, no shell action.
      await client.request("turn/start", { sessionId: nativeId, commandId, input: [{ type: "text", text }] }, 15_000, settled);
    } catch {
      // A request that was never sent started nothing. A typed refusal was already settled above.
      if (client.open) settled();
    }
    return outcome ?? { state: "uncertain", reason: CLOSED };
  }

  const pendingActive = (id: string, messageId: string) => id === info.sessionId && client.open && active?.messageId === messageId;
  const delivery: Delivery = {
    availability: (id) => (!matches(id) ? { ok: false, reason: CLOSED } : active ? { ok: false, reason: BUSY } : { ok: true, needsWake: false }),
    deferReply: (id) => matches(id) && active !== undefined,
    dispatch: (id, message) => dispatch(id, message),
    pendingActive,
    observe(id, { id: messageId, receipt }) {
      if (id !== info.sessionId || receipt !== messageId) return "unknown";
      if (receipts.has(messageId)) return "observed";
      return pendingActive(id, messageId) ? "pending" : "unknown";
    },
    turnActive: (id) => (id !== info.sessionId ? false : live() ? active !== undefined : "unknown"),
  };

  const integration: AgentIntegration = {
    id: MUSE_MANAGED,
    name: "Muse Code",
    // No identity and no tools in any mode. Nothing binds an outbound call to this session.
    billing:
      mode === "collaboration"
        ? { provider: MUSE_PROVIDER, providerManaged: true, note: NOTE }
        : { provider: MUSE_PROVIDER, providerManaged: true, ownerLaunch: true, note: NOTE },
    ...(mode === "collaboration" && {
      sessions: {
        eligibility: (id): Eligibility => (matches(id) ? { ok: true, session: { ...info } } : { ok: false, reason: CLOSED }),
        // By what `eligibility` reads, which waits for nothing here (src/team-recipient.ts).
        openNow: (id) => (matches(id) ? { workspace: info.workspace } : false),
        list: () => (live() ? [{ ...info }] : []),
      },
      delivery,
    }),
    workbench: {
      desktopOnly: true,
      list: (limit, id) =>
        !ready || limit <= 0 || (id && id !== info.sessionId)
          ? []
          : [
              {
                key: MUSE_MANAGED + ":" + info.sessionId,
                ...info,
                cwd: workspace,
                client: "Muse Code MSP",
                startedAt: started,
                updatedAt: updated,
                state: !live() ? "closed" : permission ? "waiting" : active ? "running" : "idle",
                reachable: live(),
                model: options.expectedModel,
                tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 },
              },
            ],
      conversation: (id, limit) => (ready && id === info.sessionId ? transcript.slice(-Math.max(1, Math.min(100, limit))).map((i) => ({ ...i })) : null),
      footer: (s) => (!s.reachable || !live() ? { kind: "offline", title: closedReason } : { kind: "composer" }),
    },
    replies: {
      async send(id, text) {
        const messageId = randomUUID();
        const result = await dispatch(id, { id: messageId, text });
        return result.state === "queued" ? { id: messageId } : { error: result.reason };
      },
      status(id, messageId) {
        if (id !== info.sessionId) return undefined;
        if (receipts.has(messageId)) return { id: messageId, state: "started" };
        if (active?.messageId === messageId) return { id: messageId, state: "waiting" };
        return undefined;
      },
    },
    interrupt: {
      availability: (id) => (matches(id) && active?.acknowledged ? { ok: true } : { ok: false, reason: "No active Muse Code turn." }),
      async request(id) {
        if (!matches(id) || !active?.acknowledged || !active.turnId) return { error: "No active Muse Code turn." };
        if (stop?.status.state !== "waiting") {
          const request = { id: randomUUID(), status: { state: "waiting" } as StopStatus };
          stop = request;
          // The turn's one cancellation was already refused. Nothing more is sent, so nothing is left waiting.
          if (active.cancelRefused) {
            request.status = { state: "refused", reason: "Muse Code refused the cancellation." };
            return { id: request.id };
          }
          if (permission) options.requests?.settle(permission);
          // A refusal is final for this request. A closed pipe already settled it.
          cancel(() => {
            if (request.status.state !== "waiting") return;
            request.status = { state: "refused", reason: "Muse Code refused the cancellation." };
            // Stop settled the displayed card while presentation was suspended. The turn is still live.
            if (stop === request && live()) present();
          });
        }
        return { id: stop.id };
      },
      status: (id, request) => (id === info.sessionId && stop?.id === request ? stop.status : undefined),
    },
  };

  try {
    if (!authorized()) throw Error(CLOSED);
    const host = await museHandshake(client);
    // A host that ignored its private data folder may be serving another profile.
    if (options.home !== undefined && (canonicalPath(options.home) !== options.home || canonicalPath(host.museHome) !== options.home))
      throw Error("The MSP host serves a different profile.");
    if (!authorized()) throw Error(CLOSED);
    // The sign-in in effect must be the owner-stated account, through a stored login and not a key.
    // Judged where the answer stands. Only the verdict is kept, never the answer.
    let same = false;
    await client
      .request("account/read", {}, 15_000, (answer) => {
        same = answer?.state === "accountLogin" && answer.credentialRequired === true && answer.label === options.account;
      })
      .catch(() => {});
    if (!same) throw Error("The MSP host did not confirm the approved account.");
    if (!authorized()) throw Error(CLOSED);
    // A new root session under an id this client mints. It never selects an existing one.
    // The session opens where the host's answer stands, so frames after it in the same read meet an open session.
    let confirmed = false;
    await client.request(
      "session/start",
      { commandId: uuidv7(), sessionId: nativeId, workspaceRoot: workspace, modelId: options.expectedModel, approvalMode: approvalMode(mode) },
      15_000,
      (opened) => {
        const session = record(opened?.session);
        confirmed =
          session?.sessionId === nativeId &&
          canonicalPath(session.workspaceRoot) === workspace &&
          session.modelId === options.expectedModel &&
          session.activeTurnId === null &&
          session.forkedFrom === null &&
          session.parentSessionId === undefined &&
          (session.kind === undefined || session.kind === "root");
        try {
          ready = confirmed && options.supervised(nativeId) === true;
        } catch {
          // Fail closed when authority cannot be checked.
        }
      },
    );
    if (!confirmed) throw Error("The session did not confirm the approved identity, model and workspace.");
    // A frame that followed the answer may already have condemned the session. It is never handed out.
    if (!ready || condemned || closing || !client.open) throw Error("Native session identity unavailable.");
  } catch (error) {
    ready = false;
    client.close();
    throw error;
  }
  return {
    integration,
    close: () => shut(),
  };
}
