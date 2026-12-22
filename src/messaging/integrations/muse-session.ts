// One supervised Muse Code session over MSP, for a scripted in-memory peer only
// (docs/muse.md). The caller owns the streams and proves its authority on every
// step. Every message shape here is an assumption until a real host confirms it.
import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { ConversationItem } from "../../agents/types.ts";
import type { Db } from "../../db.ts";
import { MspClient, type MspObject } from "../../msp-client.ts";
import { addPlanReport, PLAN_LIMITS, planArguments } from "../../plan-reports.ts";
import type { Requests } from "../../requests.ts";
import type { AgentIntegration, Delivery, DispatchResult, Eligibility, SessionInfo, StopStatus } from "../integration.ts";
import { canonicalPath } from "../projects.ts";
import { readIdentity } from "./grok-read.ts";
import { MUSE_PROVIDER, museHandshake, record } from "./muse.ts";

export const MUSE_MANAGED = "muse-managed";
/** owner: desktop owner text only. collaboration: peers can start turns. coding: one reviewed edit to an existing file. */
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

// The announced item, the approval request and the owner's decision must name
// the same file, the same bytes on disk and the same replacement.
function editShape(workspace: string, source: { path?: unknown; oldText?: unknown; newText?: unknown }) {
  const { path, oldText, newText } = source;
  if (typeof path !== "string" || typeof oldText !== "string" || !oldText || typeof newText !== "string" || newText === oldText) return;
  if (oldText.length + newText.length > 6000) return;
  const file = readIdentity(workspace, path);
  if (!file) return;
  try {
    const stat = lstatSync(path, { bigint: true });
    if (stat.size > 1_000_000n || !readFileSync(path, "utf8").includes(oldText)) return;
    return JSON.stringify([file, String(stat.mtimeNs), String(stat.size), oldText, newText]);
  } catch {
    return;
  }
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
  /** An approval request that arrived before the acknowledgement. It is presented only once the turn is confirmed. */
  approval?: MspObject;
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
interface Edit {
  shape: string;
  path: string;
  oldText: string;
  newText: string;
  state: "announced" | "requested" | "granted" | "denied";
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
  const announced = new Map<string, Edit>();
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
    active.approval = undefined;
    announced.clear();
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
    // Everything else is tool activity. Only one announced edit in coding mode qualifies.
    if (mode !== "coding" || item.kind !== "fileChange") return expire("The supervised session attempted tool use.");
    if (method === "item/started") {
      const shape = editShape(workspace as string, item);
      if (!shape || announced.size >= 1 || opened.has(id)) return expire("Unqualified native tool.");
      if (item.status !== "pending") return unapprovedTool();
      // An edit id is an item id like any other. It is never reopened, as an edit or as text.
      if (!open(id)) return;
      announced.set(id, { shape, path: item.path as string, oldText: item.oldText as string, newText: item.newText as string, state: "announced" });
      return;
    }
    const edit = announced.get(id);
    if (!edit) return expire("Unknown native tool.");
    // A committed edit takes no further progress and no second result.
    if (active.completed.has(id)) return expire("Changed native tool.");
    if (method === "item/completed") active.completed.add(id);
    // After approval the file itself changes, so compare the announced request and not the disk.
    const fields = ["path", "oldText", "newText"] as const;
    if (fields.some((key) => item[key] !== undefined) && fields.some((key) => item[key] !== edit[key])) return expire("Changed native tool.");
    if (edit.state === "denied" && method === "item/completed" && item.status === "declined") return;
    if (edit.state !== "granted") return unapprovedTool();
    const key = rowId("tool", active, id);
    if (method === "item/completed" && item.status === "completed" && !transcript.some((row) => row.id === key)) {
      show({ id: key, role: "tool", at: Date.now(), tool: { name: "Edit", input: edit.path.slice((workspace as string).length + 1) } });
      changed();
    }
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
      // A client can change a target without reporting progress. Recheck every edit that was not granted.
      for (const [id, edit] of announced) {
        if (edit.state === "granted") continue;
        if (editShape(workspace as string, edit) !== edit.shape) return unapprovedTool();
        announced.delete(id);
      }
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
  // Everything a request must satisfy, against the session as it is right now.
  function qualify(params: MspObject, state: "announced" | "requested") {
    const requests = options.requests;
    const subject = record(params.subject);
    const requirement = record(params.requirementId);
    const edit = typeof params.itemId === "string" ? announced.get(params.itemId) : undefined;
    const choices = Array.isArray(params.choices) ? params.choices.map(record) : [];
    const pick = (kind: string) => {
      const found = choices.filter((c) => c?.kind === kind);
      const id = found.length === 1 ? found[0]?.choiceId : undefined;
      return typeof id === "string" && id.trim() && choices.filter((c) => c?.choiceId === id).length === 1 ? id : undefined;
    };
    const allow = pick("allowOnce"),
      deny = pick("deny");
    const approvalId = params.approvalId;
    if (
      mode !== "coding" ||
      !requests ||
      !active?.turnId ||
      active.done ||
      permission ||
      stop?.status.state === "waiting" ||
      params.sessionId !== nativeId ||
      params.turnId !== active.turnId ||
      typeof approvalId !== "string" ||
      !approvalId ||
      requirement?.approvalId !== approvalId ||
      requirement.sourceIndex !== 0 ||
      !allow ||
      !deny ||
      subject?.kind !== "fileAccess" ||
      subject.access !== "write" ||
      edit?.state !== state ||
      editShape(workspace as string, subject) !== edit.shape
    )
      return;
    return { requests, turn: active, subject, edit, allow, deny, approvalId };
  }
  const UNQUALIFIED = "The supervised session attempted an unqualified tool request.";
  // Runs as the request arrives, in order with every other frame. A request that fits reserves its edit at once.
  function onApproval(params: MspObject) {
    if (!live()) return;
    const request = qualify(params, "announced");
    if (!request) return condemn(UNQUALIFIED);
    request.edit.state = "requested";
    // Before the host confirms this exact command and turn only the card and the decision
    // wait. The whole request is checked again at the acknowledgement.
    if (request.turn.acknowledged) present(request);
    else request.turn.approval = params;
  }
  function present({ requests, turn, subject, edit, allow, deny, approvalId }: NonNullable<ReturnType<typeof qualify>>) {
    const decisionUntil = Math.min(turn.until, Date.now() + (options.ownerDecisionMs ?? OWNER_DECISION_MS));
    const card = requests.add(
      MUSE_MANAGED,
      {
        kind: "permission",
        sessionId: info.sessionId,
        cwd: workspace as string,
        toolName: "Edit",
        summary: "Edit " + String(subject.path).slice((workspace as string).length + 1),
        detail: JSON.stringify({ file_path: subject.path, old_string: subject.oldText, new_string: subject.newText }),
        input: {},
        suggestions: [],
        questions: [],
      },
      (response) => {
        permission = undefined;
        clearTimeout(decisionTimer);
        if (!live() || active !== turn) return;
        const granted = response === grant && Date.now() < decisionUntil && editShape(workspace as string, subject) === edit.shape;
        // Record the decision before the host can report progress on it.
        edit.state = granted ? "granted" : "denied";
        client
          .request(
            "approval/decide",
            { sessionId: nativeId, commandId: uuidv7(), approvalId, requirementId: { approvalId, sourceIndex: 0 }, choiceId: granted ? allow : deny },
            15_000,
            // Judged where the answer stands, before any progress the host reports after it.
            (ack) => {
              if (ack?.status !== "accepted" || ack.approvalId !== approvalId) expire("The approval decision was not confirmed.");
            },
          )
          .catch(() => expire("The approval decision was not confirmed."));
        changed();
      },
      (_request, decision) => {
        if (decision.kind === "deny") return refuse;
        if (decision.kind !== "allow" || !live() || active !== turn || Date.now() >= decisionUntil || stop?.status.state === "waiting") return;
        // The file must still be the one the owner was shown.
        return editShape(workspace as string, subject) === edit.shape ? grant : undefined;
      },
    );
    permission = card;
    decisionTimer = setTimeout(
      () => {
        if (permission === card) requests.settle(card);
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
    announced.clear();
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
        if (turn.turnId !== undefined || turn.evidence || turn.done || turn.approval || turn.items.size || announced.size)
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
      const held = turn.approval;
      turn.approval = undefined;
      if (turn.done) endTurn();
      else if (held) {
        const request = qualify(held, "requested");
        if (!request) return expire(UNQUALIFIED);
        present(request);
      }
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

  const delivery: Delivery = {
    availability: (id) => (!matches(id) ? { ok: false, reason: CLOSED } : active ? { ok: false, reason: BUSY } : { ok: true, needsWake: false }),
    deferReply: (id) => matches(id) && active !== undefined,
    dispatch: (id, message) => dispatch(id, message),
    observe(id, { id: messageId, receipt }) {
      if (id !== info.sessionId || receipt !== messageId) return "unknown";
      if (receipts.has(messageId)) return "observed";
      return client.open && active?.messageId === messageId ? "pending" : "unknown";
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
            if (request.status.state === "waiting") request.status = { state: "refused", reason: "Muse Code refused the cancellation." };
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
      { commandId: uuidv7(), sessionId: nativeId, workspaceRoot: workspace, modelId: options.expectedModel },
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
