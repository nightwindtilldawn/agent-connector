// Native ACP capabilities for one owner-launched Grok Build session.
import { buildUsage, recordBuildUsage } from "../../agents/grok-build-usage.ts";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import type { NativeConversation } from "../../native-session.ts";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { AcpPipe, object } from "../../acp-pipe.ts";
import type { Requests } from "../../requests.ts";
import { GROK_MANAGED_TOOLS, GROK_TEAM_TOOLS, managedRelay } from "./grok-acp-relay.ts";
import type { ConversationItem } from "../../agents/types.ts";
import type { StopStatus } from "../integration.ts";
import { AgentAccess } from "../access.ts";
import { grokBuildId } from "../../agents/grok-build.ts";
import { coversGrok, grokRevoked, type GrokCheckpoint } from "../../grok-recovery.ts";
import type { Db } from "../../db.ts";
import type { AgentIntegration, Delivery, Eligibility, SessionInfo } from "../integration.ts";
import { canonicalPath } from "../projects.ts";
import { addPlanReport, PLAN_LIMITS, planArguments } from "../../plan-reports.ts";

import { type CallState, peerCall, peerCatalog, peerReport, peerTools } from "./grok-peer-frames.ts";
import { nativeRead, readPath, readIdentity, workspaceRead } from "./grok-read.ts";
import { AuditLog } from "../audit.ts";
import { Journal } from "../journal.ts";
import type { Principal } from "../principal.ts";
import { type PremiumCheck, PREPAID_REASON } from "../../grok-prepaid.ts";

export const HOSTED_BLOCK = "Offline connection check only. Hosted billing cannot be verified, so turns and recovery are blocked in every billing mode.";
const AGENT = "grok-acp";
/** A coding read repeats the file about four times in one message. */
const CODING_FRAME_LIMIT = 8 * 1024 * 1024;
const MAX_READS = 64;
const RECENT_RECEIPTS = 128;
const CLOSED = "The managed Grok session is closed.";
const BUSY = "The managed Grok session is in a turn.";
/** How long an approval card may wait for the owner before the agent is told it was declined. */
const OWNER_DECISION_MS = 10 * 60_000;

// Unified 2.0.15 announces the model's arguments, then repeats them with its
// own defaults. Accept only that one replacement and compare what it changes.
function singleEdit(value: unknown) {
  const { file_path, old_string, new_string, replace_all = false, variant = "SearchReplace", ...rest } = object(value) ?? {};
  if (
    Object.keys(rest).length ||
    typeof file_path !== "string" ||
    typeof old_string !== "string" ||
    !old_string ||
    typeof new_string !== "string" ||
    new_string === old_string ||
    replace_all !== false ||
    variant !== "SearchReplace"
  )
    return;
  return { file_path, old_string, new_string };
}
type SingleEdit = NonNullable<ReturnType<typeof singleEdit>>;

function editShape(workspace: string, edit: SingleEdit) {
  const file = readIdentity(workspace, edit.file_path);
  if (!file) return;
  try {
    const stat = lstatSync(edit.file_path, { bigint: true });
    return JSON.stringify([file, String(stat.mtimeNs), String(stat.size), edit]);
  } catch {
    return;
  }
}

/** Whether a client report about an edit fits the exact edit it announced and the owner's decision so far. */
function editReport(update: Record<string, unknown>, edit: SingleEdit, state: CallState) {
  const { status, rawInput, rawOutput, content, locations } = update;
  if (locations !== undefined && (!Array.isArray(locations) || locations.length !== 1 || object(locations[0])?.path !== edit.file_path)) return false;
  if (rawInput !== undefined && JSON.stringify(singleEdit(rawInput)) !== JSON.stringify(edit)) return false;
  const item = Array.isArray(content) && content.length === 1 ? object(content[0]) : undefined;
  const diff = item?.type === "diff" && item.path === edit.file_path && item.oldText === edit.old_string && item.newText === edit.new_string;
  const notRun = object(update._meta)?.toolNotRun;
  if (status === undefined)
    return state === "announced" && rawOutput === undefined && notRun === undefined && (content === undefined ? rawInput !== undefined : diff);
  if (status === "failed") {
    // A declined edit must say that it did not run. An allowed one may only fail for its own reasons.
    if (rawOutput !== undefined || (content !== undefined && item?.type !== "content")) return false;
    return state === "denied" ? notRun === "cancelled" || notRun === "rejected" : state === "granted" && notRun === undefined;
  }
  if (state !== "granted" || notRun !== undefined || (content !== undefined && !diff)) return false;
  if (status === "in_progress") return rawOutput === undefined;
  if (status !== "completed") return false;
  if (rawOutput === undefined) return true;
  const applied = object(object(rawOutput)?.EditsApplied);
  return applied?.old_string === edit.old_string && applied.new_string === edit.new_string && applied.absolute_path === edit.file_path;
}

/** The client's to-do list. It never asks, touches no file and arrives separately as a plan. */
function planUpdate(update: Record<string, unknown>) {
  const tool = object(object(update._meta)?.["x.ai/tool"]);
  const { merge: _merge, todos, variant = "TodoWrite", ...rest } = object(update.rawInput) ?? {};
  return (
    tool?.version === 1 &&
    tool.namespace === "grok_build" &&
    tool.name === "todo_write" &&
    tool.kind === "plan" &&
    (update.title === "todo_write" || update.title === "Updating plan") &&
    variant === "TodoWrite" &&
    Array.isArray(todos) &&
    !Object.keys(rest).length
  );
}

// Compare the announced call, private permission request and final owner
// decision. Unknown contracts never get a card or a standing grant.
function approvedShape(mode: NativeConversation, workspace: string, call: Record<string, unknown>) {
  if (mode === "team") return peerCall(call, GROK_TEAM_TOOLS);
  if (mode === "collaboration") return peerCall(call);
  const raw = object(call.rawInput);
  if (!raw || call.content !== undefined || typeof call.title !== "string" || JSON.stringify(raw).length > 8000) return;
  if (mode !== "coding") return;
  const tool = object(object(call._meta)?.["x.ai/tool"]);
  const edit = singleEdit(raw);
  if (
    !edit ||
    tool?.version !== 1 ||
    tool.namespace !== "grok_build" ||
    tool.name !== "search_replace" ||
    (call.title !== "search_replace" && call.title !== "Edit `" + edit.file_path + "`")
  )
    return;
  return editShape(workspace, edit);
}

/**
 * The client's answer to a cached sign-in. An xAI login gets an empty one. A
 * Cursor login must be confirmed as a personal account, because a team's login
 * or a gated account could change who pays: an empty answer says nothing about
 * that. The answer includes an email address and is not kept.
 */
function signedIn(result: unknown, route: "cursor" | "xai") {
  const answer = result === null ? {} : object(result);
  if (!answer) return false;
  if (route === "xai") return Object.keys(answer).length === 0;
  const facts = object(answer._meta);
  return (
    Object.keys(answer).length === 1 &&
    facts?.auth_mode === "Oidc" &&
    facts.is_team_principal === false &&
    facts.is_organization_principal === false &&
    facts.team_id === null &&
    facts.gate === null
  );
}

interface GrokOptions {
  input: Writable;
  output: Readable;
  workspace: string;
  db: Db;
  turnTimeoutMs?: number;
  ownerDecisionMs?: number;
  windowMs?: number;
  modelTurns?: number;
  requests?: Requests;
  relay?: { child: ChildProcessWithoutNullStreams; dataDir: string };
  register?: (integration: AgentIntegration) => void;
  expectedModel?: string;
  signal?: AbortSignal;
  access?: AgentAccess;
  recover?: GrokCheckpoint;
  externalId?: string;
  recheckReplay?: () => boolean;
  /** Independently observed text used to verify a restore. */
  expectedReplay?: ReadonlyArray<readonly [string, string]>;
  checkpoint?: (value: GrokCheckpoint) => void;
  beforeTurn?: () => Promise<PremiumCheck>;
  changed?: () => void;
  disconnected?: () => void;
  /** Offline product check. Owner text stays in the in-memory Workbench transcript. */
  localCheck?: () => boolean;
  /** Revalidate the supervised identity at the ACP boundary. Never rewrite the owner's text. */
  supervised?: (nativeId?: string) => boolean;
  /** The installed one-shot profile alone uses the native cached login. */
  installedTrial?: { expectedReply: string };
  /** Whose cached login the adapter admitted. Absent: xAI's, which is answered with nothing. */
  signIn?: "cursor" | "xai";
  conversation?: NativeConversation;
}

/** Workbench has no configuration switch for enabling native sessions. */
export function managedGrokSession(options: GrokOptions) {
  return connect(options, true);
}

/** Desktop-owner ACP requires a separate admission check before bootstrap. */
export function supervisedGrokSession(options: GrokOptions) {
  if (!options.supervised || !options.signal || !options.disconnected) throw Error(HOSTED_BLOCK);
  return connect(options, false);
}

/** Only for scripted localhost peers and protocol tests. */
export function scriptedGrokSession(options: GrokOptions) {
  return connect(options, false);
}

async function connect(options: GrokOptions, offline: boolean): Promise<{ integration: AgentIntegration; close: () => void }> {
  const conversation = options.conversation;
  const cached = !!(options.installedTrial || conversation);
  const peers = conversation === "collaboration" || conversation === "team";
  const connectorTools = conversation === "team" ? GROK_TEAM_TOOLS : conversation === "collaboration" ? peerTools : GROK_MANAGED_TOOLS;
  const interactive = peers || conversation === "coding";
  if (cached && (!options.supervised || !options.disconnected || !options.signal || (options.installedTrial && conversation))) throw Error(HOSTED_BLOCK);
  if (
    options.supervised &&
    (offline ||
      options.localCheck ||
      !!options.relay !== peers ||
      !!options.requests !== interactive ||
      options.beforeTurn ||
      options.recover ||
      options.checkpoint ||
      options.register ||
      !options.expectedModel)
  )
    throw Error("Invalid supervised session capabilities.");
  if (options.localCheck && (offline || options.relay || options.requests || options.beforeTurn || options.recover || options.checkpoint))
    throw Error("The offline text check cannot attach other capabilities.");
  if (offline && (options.recover || options.relay || options.checkpoint)) throw Error(HOSTED_BLOCK);
  const workspace = isAbsolute(options.workspace) && canonicalPath(options.workspace);
  if (!workspace) throw new Error("A managed Grok session needs an existing absolute workspace.");
  options.signal?.throwIfAborted();
  const external = options.externalId;
  if (
    external !== undefined &&
    (!external ||
      grokBuildId(external) !== external ||
      !options.supervised ||
      (conversation !== "owner" && conversation !== "collaboration") ||
      !options.recheckReplay ||
      !options.expectedReplay?.length)
  )
    throw Error(HOSTED_BLOCK);
  const saved = external ? { workspace, nativeId: external, family: external } : options.recover;
  if (saved && saved.workspace !== workspace) throw Error("The saved Grok workspace changed.");
  const family = saved?.family ?? randomUUID();
  const pipe = new AcpPipe(options.input, options.output, conversation === "coding" ? CODING_FRAME_LIMIT : undefined);
  let remoteId: string | undefined;
  let initializedOnly = false;
  let loading = false;
  const info: SessionInfo = {
    agent: AGENT,
    sessionId: randomUUID() + "_" + family,
    title: offline ? "Grok Build (offline connection check)" : saved ? "Managed Grok (approximate history)" : "Managed Grok",
    workspace,
  };
  if (options.relay && (options.input !== options.relay.child.stdin || options.output !== options.relay.child.stdout || !isAbsolute(options.relay.dataDir))) {
    pipe.close();
    throw new Error("Managed messaging needs the launched child's private pipes and an absolute engine directory.");
  }
  const access = options.access ?? new AgentAccess(options.db);
  const closePipe = () => {
    if (options.supervised) cancel();
    pipe.close();
  };
  function authorized() {
    if (!pipe.open || options.signal?.aborted) return false;
    try {
      if ((!options.localCheck || options.localCheck()) && (!options.supervised || options.supervised(remoteId) === true) && !grokRevoked(access, family))
        return true;
    } catch {
      // Fail closed when the ledger cannot be checked.
    }
    expire("Access to this Grok conversation is unavailable.");
    return false;
  }
  const connected = () => initializedOnly || remoteId !== undefined;
  const live = () => connected() && authorized();
  const receipts = new Set<string>();
  let active: { messageId: string; promptId: string; ownerWaitUntil?: number; until: number; responses: number } | undefined;
  let windowTimer: ReturnType<typeof setTimeout> | undefined;
  let abortCheck: (() => void) | undefined;
  let cancelling: string | undefined;
  const relay =
    options.relay &&
    managedRelay(
      options.relay.child,
      options.relay.dataDir,
      info,
      () => live() && (!peers || (!!active && pipe.waiting && active.promptId !== cancelling && Date.now() < active.until)),
    );
  const cancel = () => {
    if (active && remoteId && cancelling !== active.promptId) {
      cancelling = active.promptId;
      pipe.cancel(remoteId);
    }
  };
  let closedReason = CLOSED;
  pipe.onTimeout = () => {
    closedReason = "Managed Grok reached its time limit.";
    cancel();
  };
  function expire(reason = "Managed Grok reached its overall time limit.") {
    closedReason = reason;
    cancel();
    pipe.close();
  }
  function armWindow(until: number) {
    clearTimeout(windowTimer);
    windowTimer = setTimeout(() => expire(), Math.max(0, until - Date.now()));
  }
  const expired = () => active !== undefined && Date.now() >= active.until;
  const totals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 };
  // Installed conversations have a private home outside the CLI reader.
  // Keep a bounded set of issued prompts for final notifications arriving
  // after the RPC result. This never extends delivery or tool permissions.
  const usageSession = conversation ? "grok-acp:" + randomUUID() : undefined;
  const pendingUsage = new Set<string>();
  function count(prompt: string, raw: unknown, ...frames: Record<string, unknown>[]) {
    if (!pendingUsage.has(prompt)) return;
    for (const frame of [...frames, object(raw) ?? {}]) {
      const meta = object(frame._meta);
      if (
        [frame.isReplay, meta?.isReplay].some((v) => v !== undefined && v !== false) ||
        [frame.promptId, frame.prompt_id, meta?.promptId, meta?.prompt_id].some((v) => v !== undefined && v !== prompt) ||
        [frame.sessionId, meta?.sessionId].some((v) => v !== undefined && v !== remoteId)
      )
        return;
    }
    const usage = buildUsage(raw, options.expectedModel ?? "Unknown");
    if (!usage || !Number.isSafeInteger(totals.total + usage.totals.total) || !Number.isSafeInteger(totals.calls + usage.totals.calls)) return;
    pendingUsage.delete(prompt);
    for (const k of Object.keys(totals) as (keyof typeof totals)[]) totals[k] += usage.totals[k];
    if (usageSession) recordBuildUsage(options.db, usageSession, prompt, usage);
    changed();
  }
  let plans = 0;
  const started = Date.now();
  let updated = started;
  const transcript: ConversationItem[] = [];
  let trialOutcome: string | undefined;
  let ambiguousOutput = false;
  let stop: { id: string; status: StopStatus } | undefined;
  const changed = () => {
    updated = Date.now();
    options.changed?.();
  };
  function append(item: ConversationItem) {
    transcript.push(item);
    if (transcript.length > 100) transcript.shift();
    changed();
  }

  function remember(messageId: string) {
    receipts.add(messageId);
    if (receipts.size > RECENT_RECEIPTS) receipts.delete(receipts.values().next().value!);
  }

  let historyMessage: string | undefined;
  let clippedReplay = false;
  const announced = new Map<string, { shape: string; rawInput: unknown; state: CallState }>();
  // Reads need no card, but the client must ask and Connector must have allowed the file first.
  const fileReads = new Map<string, { shape: string; state: "announced" | "granted" | "denied" | "done" }>();
  // To-do updates while coding, or looking up Connector's own tools while collaborating.
  const harmless = new Set<string>();
  const known = (id: string) => announced.has(id) || fileReads.has(id) || harmless.has(id);
  let answerPart = 0;
  const answerId = () => "answer:" + active?.promptId + (answerPart ? ":" + answerPart : "");
  function forgetTools() {
    announced.clear();
    fileReads.clear();
    harmless.clear();
    answerPart = 0;
  }
  /** False when the client's report does not follow from what Connector allowed. */
  function readReport(read: { shape: string; state: string }, update: Record<string, unknown>) {
    if (nativeRead(update)?.shape !== read.shape) return false;
    if (update.status === undefined) return read.state === "announced" && update.rawOutput === undefined && update.content === undefined;
    if (update.status === "in_progress") return read.state === "granted" && update.rawOutput === undefined;
    // A failed read without output disclosed nothing, whether or not it was allowed.
    if (update.status === "failed" ? update.rawOutput !== undefined || read.state === "done" : update.status !== "completed" || read.state !== "granted")
      return false;
    read.state = "done";
    return true;
  }
  function rejectTool(reason: string) {
    // Trusted Local cannot prevent a native side effect. Do not retain a claimed success, whether
    // it came before or after the report, or return this connection to the idle pool.
    const claimed = active && "answer:" + active.promptId;
    for (let i = transcript.length - 1; claimed && i >= 0; i--)
      if (transcript[i].id === claimed || transcript[i].id.startsWith(claimed + ":")) transcript.splice(i, 1);
    expire(reason);
  }
  const unapprovedTool = () => rejectTool("Native tool activity without approval. Inspect the workspace before continuing.");
  pipe.onNotice = (method, raw) => {
    if (!authorized()) return;
    const params = object(raw);
    if (
      external &&
      method === "session/update" &&
      (params?.sessionId !== external ||
        (!remoteId && (!(loading && pipe.waiting) || !["agent_message_chunk", "user_message_chunk"].includes(String(object(params?.update)?.sessionUpdate)))))
    )
      return expire("Unexpected saved session update.");
    if (options.supervised && (method === "session/update" || method === "_x.ai/session_notification" || method === "_x.ai/session/update")) {
      const update = object(params?.update);
      if (
        update?.sessionUpdate === "model_changed" &&
        (typeof update.model_id !== "string" || update.model_id !== options.expectedModel || (remoteId !== undefined && params?.sessionId !== remoteId))
      )
        return expire("The supervised model could not be verified.");
      if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") {
        const id = update.toolCallId;
        const promptId = object(params?._meta)?.promptId;
        // The client omits the prompt ID on its last preview of an edit. The
        // announced ID still binds it until the client asks for permission.
        const preview =
          conversation === "coding" &&
          promptId === undefined &&
          update.sessionUpdate === "tool_call_update" &&
          update.status === undefined &&
          announced.get(String(id))?.state === "announced";
        if (
          !interactive ||
          !active ||
          !pipe.waiting ||
          method !== "session/update" ||
          params?.sessionId !== remoteId ||
          (promptId !== active.promptId && !preview) ||
          typeof id !== "string" ||
          !id
        )
          return rejectTool("Unexpected native tool.");
        const isNew = update.sessionUpdate === "tool_call";
        const passive = peers ? peerCatalog(update) : planUpdate(update);
        if (harmless.has(id) || (isNew && !known(id) && harmless.size < MAX_READS && passive)) {
          if (!passive) return rejectTool("Unknown or changed native tool.");
          harmless.add(id);
          return;
        }
        if (conversation === "coding") {
          const read = fileReads.get(id);
          if (read) {
            if (isNew || !readReport(read, update))
              return rejectTool("Grok read a file without permission or changed a read. Its contents may already have been sent.");
            return;
          }
          const started = isNew && !known(id) ? nativeRead(update) : undefined;
          if (started) {
            if (fileReads.size >= MAX_READS || update.status !== undefined || update.rawOutput !== undefined) return rejectTool("Unqualified native tool.");
            fileReads.set(id, { shape: started.shape, state: "announced" });
            return;
          }
        }
        if (update.sessionUpdate === "tool_call") {
          const shape = approvedShape(conversation, workspace, update);
          if (!shape || known(id) || announced.size >= 16) return rejectTool("Unqualified native tool.");
          if (update.status !== undefined && update.status !== "pending") return unapprovedTool();
          announced.set(id, { shape, rawInput: update.rawInput, state: "announced" });
        } else {
          const tool = announced.get(id);
          const edit = conversation === "coding" && tool ? singleEdit(tool.rawInput) : undefined;
          if (tool && edit) {
            const decided = tool.state === "granted" || tool.state === "done";
            if (editReport(update, edit, tool.state) && (decided || editShape(workspace, edit) === tool.shape)) {
              if (update.status === "completed" || update.status === "failed") tool.state = tool.state === "denied" ? "denied" : "done";
              return;
            }
            if (decided || update.rawInput !== undefined || update.content !== undefined) return rejectTool("Unknown or changed native tool.");
            return unapprovedTool();
          }
          if (!tool) return rejectTool("Unknown or changed native tool.");
          if (!peerReport(update, tool.shape, tool.state, connectorTools))
            return tool.state === "announced" || tool.state === "requested" ? unapprovedTool() : rejectTool("Unknown or changed native tool.");
          if (update.status === "completed" || update.status === "failed") tool.state = "done";
        }
        return;
      }
      // With a Cursor login, build 2.0.15 ignores every configured retry limit.
      // It reports a retry before sending it, so close at the first report.
      if (update?.sessionUpdate === "retry_state") return expire("The request failed. Connector closed Grok before it could keep resending the prompt.");
      if (update?.sessionUpdate === "config_option_update" || update?.sessionUpdate === "current_mode_update") {
        return rejectTool("The supervised configuration changed or attempted tool use.");
      }
    }
    // Replay is display-only. It cannot acknowledge a message, create a plan, grant a read or count usage.
    if (saved && loading && pipe.waiting && method === "session/update" && params?.sessionId === saved.nativeId) {
      const update = object(params.update);
      const role = update?.sessionUpdate === "user_message_chunk" ? "user" : update?.sessionUpdate === "agent_message_chunk" ? "assistant" : undefined;
      const content = object(update?.content);
      const id = update?.messageId ?? object(update?._meta)?.messageId ?? object(params._meta)?.messageId;
      if (role && content?.type === "text" && typeof content.text === "string" && content.text) {
        const last = transcript.at(-1);
        if (historyMessage && id === historyMessage && last?.role === role) {
          if ((last.text?.length ?? 0) + content.text.length > 32000) clippedReplay = true;
          last.text = (last.text + content.text).slice(0, 32000);
        } else {
          if (content.text.length > 32000 || transcript.length >= 100) clippedReplay = true;
          transcript.push({ id: "history:" + randomUUID(), role, text: content.text.slice(0, 32000) });
          if (transcript.length > 100) transcript.shift();
        }
        historyMessage = typeof id === "string" && id ? id : undefined;
      } else {
        if (role && content?.type !== "text") clippedReplay = true;
        historyMessage = undefined;
      }
      return;
    }
    if (
      params &&
      remoteId &&
      params.sessionId === remoteId &&
      (method === "_x.ai/session_notification" || (conversation && (method === "_x.ai/session/update" || method === "session/update")))
    ) {
      const update = object(params.update);
      if (
        update?.sessionUpdate === "turn_completed" &&
        typeof update.prompt_id === "string" &&
        (conversation || (active?.promptId === update.prompt_id && pipe.waiting && !expired()))
      ) {
        count(update.prompt_id, update.usage, params, update);
        return;
      }
    }
    if (!active || !pipe.waiting || !params) return;
    // No other session or prompt may contribute an answer on the private
    // trial pipe. Reject mixed output even when the bound answer looks right.
    if (
      options.installedTrial &&
      method === "session/update" &&
      object(params.update)?.sessionUpdate === "agent_message_chunk" &&
      (params.sessionId !== remoteId || object(params._meta)?.promptId !== active.promptId)
    )
      ambiguousOutput = true;
    if (params.sessionId !== remoteId) return;
    if (expired()) return expire();
    // Build 2.0.15 emits these for intermediate responses without a prompt id.
    // Exactly one prompt may run on this private session at a time.
    if (method === "_x.ai/session_notification" && object(params.update)?.sessionUpdate === "response_completed") {
      active.responses++;
      if (options.modelTurns && active.responses >= options.modelTurns) return expire("Managed Grok reached its model turn limit.");
      return;
    }
    if (method === "_x.ai/session_notification") return;
    if (method === "_x.ai/queue/changed" && params.runningKind === "prompt" && params.runningPromptId === active.promptId) {
      remember(active.messageId);
      return;
    }
    if (method !== "session/update" || object(params._meta)?.promptId !== active.promptId) return;
    const update = object(params.update);
    if (options.supervised && update?.sessionUpdate !== "agent_message_chunk" && !(conversation && update?.sessionUpdate === "plan")) return;
    if (update?.sessionUpdate === "tool_call" && typeof update.toolCallId === "string") {
      const file = readPath(update);
      reads.delete(update.toolCallId);
      if (file && reads.size < 128) reads.set(update.toolCallId, file);
    }
    if (update?.sessionUpdate === "agent_message_chunk") {
      const content = object(update.content);
      if (content?.type !== "text" || typeof content.text !== "string") {
        if (options.installedTrial) ambiguousOutput = true;
        return;
      }
      const id = answerId();
      const last = transcript.at(-1);
      // Never accept a prefix if the retained transcript clipped a suffix.
      if (options.installedTrial && (last?.id === id ? (last.text?.length ?? 0) : 0) + content.text.length > 32000) ambiguousOutput = true;
      if (last?.id !== id) append({ id, role: "assistant", at: Date.now(), text: content.text.slice(0, 32000) });
      else if ((last.text?.length ?? 0) < 32000) {
        last.text = (last.text + content.text).slice(0, 32000);
        changed();
      }
      return;
    }
    if (update?.sessionUpdate !== "plan" || !Array.isArray(update.entries) || update.entries.length > PLAN_LIMITS.steps) return;
    const plan = planArguments({
      plan: update.entries.map((raw) => {
        const entry = object(raw);
        return { step: entry?.content, status: entry?.status };
      }),
    });
    if (plan.ok && addPlanReport(options.db, AGENT + ":" + info.sessionId, "acp:" + ++plans, plan.steps).ok) changed();
  };

  const grants = new Set<string>();
  const reads = new Map<string, string>();
  const audit = new AuditLog(options.db);
  let permission: string | undefined;
  let resumeExecution: (() => void) | undefined;
  let decisionTimer: ReturnType<typeof setTimeout> | undefined;
  const resume = () => {
    clearTimeout(decisionTimer);
    decisionTimer = undefined;
    resumeExecution?.();
    resumeExecution = undefined;
  };
  const withdraw = () => {
    resume();
    if (permission) options.requests?.withdraw(permission);
    permission = undefined;
  };
  // Observers run inside the write transaction. Recheck after commit, including
  // during load. Poll for other ledger writers and check again on every send.
  const unsubscribe = access.observeRevocations((subject) => {
    if (coversGrok(subject, family)) queueMicrotask(authorized);
  });
  const poll = setInterval(authorized, 1000);
  poll.unref();
  options.signal?.addEventListener("abort", closePipe, { once: true });
  pipe.onClosed = () => {
    clearInterval(poll);
    unsubscribe();
    options.signal?.removeEventListener("abort", closePipe);
    clearTimeout(windowTimer);
    grants.clear();
    reads.clear();
    forgetTools();
    abortCheck?.();
    withdraw();
    if (stop?.status.state === "waiting") stop.status = { state: "refused", reason: CLOSED };
    changed();
    options.disconnected?.();
  };
  pipe.onPermission = (raw, answer) => {
    if (!live() || !remoteId) return false;
    const params = object(raw);
    const call = object(params?.toolCall);
    const read = conversation === "coding" && typeof call?.toolCallId === "string" ? fileReads.get(call.toolCallId) : undefined;
    if (
      !active ||
      expired() ||
      stop?.status.state === "waiting" ||
      !pipe.waiting ||
      !options.requests ||
      (permission && !read) ||
      !params ||
      params.sessionId !== remoteId ||
      (object(params._meta)?.promptId !== undefined && object(params._meta)?.promptId !== active.promptId) ||
      typeof call?.title !== "string" ||
      !call.title.trim() ||
      !Array.isArray(params.options)
    )
      return false;
    const choices = params.options.map(object);
    const once = choices.filter((v) => v?.kind === "allow_once");
    if (once.length !== 1 || typeof once[0]?.optionId !== "string" || choices.filter((v) => v?.optionId === once[0]?.optionId).length !== 1) return false;
    const optionId = once[0].optionId;
    if (!optionId.trim()) return false;
    if (read) {
      const asked = nativeRead(call);
      if (!asked || asked.shape !== read.shape || read.state !== "announced" || object(call._meta)?.["x.ai/requestingSessionId"] !== remoteId) return false;
      const allowed = workspaceRead(workspace, asked.file);
      read.state = allowed ? "granted" : "denied";
      audit.record({ kind: "system", component: "grok-acp" }, "session-read", info.sessionId, allowed ? "allowed-once" : "declined");
      append({ id: "read:" + randomUUID(), role: "tool", at: Date.now(), tool: { name: "Read", input: JSON.stringify({ path: asked.file }) } });
      if (!allowed)
        append({
          id: "read:" + randomUUID(),
          role: "tool",
          at: Date.now(),
          text: "Declined. Grok may read ordinary files up to 1 MB in this workspace. Links, hidden files and files that look like secrets are excluded.",
        });
      answerPart++;
      answer(allowed ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
      return true;
    }
    const promptId = active.promptId;
    if (call.rawInput === undefined && call.content === undefined) return false;
    const detail = JSON.stringify(call.rawInput ?? call.content ?? {});
    if (detail.length > 8000 || call.title.length > 256) return false;
    const file = readPath(call, remoteId);
    const toolId = typeof call.toolCallId === "string" ? call.toolCallId : "";
    const tool = announced.get(toolId);
    if (conversation) {
      if (tool?.state !== "announced" || approvedShape(conversation, workspace, call) !== tool.shape) return false;
      tool.state = "requested";
    }
    const grant = !active.ownerWaitUntil && file && reads.get(toolId) === file ? readIdentity(workspace, file) : undefined;
    reads.delete(toolId);
    const selected = { outcome: { outcome: "selected", optionId } };
    if (grant && grants.has(grant) && !expired()) {
      audit.record({ kind: "system", component: "grok-acp" }, "session-read", info.sessionId, "allowed-once");
      answer(selected);
      return true;
    }
    // The turn's time limit bounds the agent's work, not the owner's decision. It stops while a card waits and the
    // rest of it resumes with the answer. A card nobody answers is withdrawn and the agent is told it was declined,
    // so the session stays usable. A supervised confirmation keeps its own, earlier deadline.
    const decisionMs = options.ownerDecisionMs ?? OWNER_DECISION_MS;
    const decisionUntil = Math.min(active.until, Date.now() + decisionMs);
    resumeExecution = pipe.waitForOwner(Math.min(active.until, decisionUntil + 5000));
    if (!resumeExecution) return false;
    const requests = options.requests;
    const card = requests.add(
      AGENT,
      {
        kind: "permission",
        sessionId: info.sessionId,
        cwd: workspace,
        toolName: conversation === "coding" ? "Edit" : call.title,
        summary: call.title,
        ...(grant ? { alwaysRule: "read this file for this session", sessionRead: true } : {}),
        detail,
        input: {},
        suggestions: [],
        questions: [],
      },
      (response) => {
        permission = undefined;
        resume();
        if (expired()) {
          expire();
          return;
        }
        if (!live() || !pipe.waiting || active?.promptId !== promptId) return;
        const result = response && Date.now() < decisionUntil ? response : { outcome: { outcome: "cancelled" } };
        if (tool) tool.state = result === selected ? "granted" : "denied";
        answer(result);
      },
      (_request, decision) => {
        if (decision.kind === "deny") return { outcome: { outcome: "cancelled" } };
        if (!live() || expired() || Date.now() >= decisionUntil || stop?.status.state === "waiting") return;
        if (conversation && (decision.kind !== "allow" || approvedShape(conversation, workspace, call) !== tool?.shape)) return;
        if (decision.kind === "allow") return selected;
        if (decision.kind === "always" && grant && grant === readIdentity(workspace, file)) {
          audit.record({ kind: "user" }, "session-read", info.sessionId, "granted");
          grants.add(grant);
          return selected;
        }
        return;
      },
    );
    permission = card;
    decisionTimer = setTimeout(
      () => {
        if (permission === card) requests.settle(card);
      },
      Math.max(0, decisionUntil - Date.now()),
    );
    return true;
  };

  const matches = (id: string) => live() && id === info.sessionId;
  // Discovery is synchronous. Refresh its status on demand, and always run a fresh check for dispatch.
  const checking = "Checking Grok Premium availability.";
  let premiumReason: PremiumCheck;
  let usedConfirmation = false;
  const journal = new Journal(options.db);
  function refusal(check: PremiumCheck, request?: { from: Principal; text?: unknown }) {
    if (typeof check !== "object") return check;
    const from = request?.from;
    return !usedConfirmation &&
      Date.now() < check.expiresAt &&
      from?.kind === "agent-session" &&
      from.agent === "codex" &&
      from.sessionId === check.codexSession &&
      (request?.text === undefined || request?.text === check.text)
      ? undefined
      : PREPAID_REASON;
  }
  let statusUntil = 0;
  let latestCheck: Promise<PremiumCheck> | undefined;
  async function checkPremium() {
    const pending = Promise.resolve()
      .then(() => options.beforeTurn?.())
      .catch(() => "Grok Premium usage could not be checked.");
    latestCheck = pending;
    const reason = await pending;
    if (latestCheck === pending) {
      latestCheck = undefined;
      premiumReason = reason;
      statusUntil = Date.now() + 60_000;
      if (live()) options.changed?.();
    }
    return reason;
  }
  function readiness(request?: { from: Principal; text?: unknown }) {
    if (offline) return HOSTED_BLOCK;
    if (!options.beforeTurn) return undefined;
    if (Date.now() < statusUntil) return refusal(premiumReason, request);
    if (!latestCheck) void checkPremium();
    // This is a routing hint only. A stale positive may keep a route
    // discoverable, but never skips the fresh preflight inside dispatch.
    return statusUntil === 0 ? checking : refusal(premiumReason, request);
  }
  /** Whether the session is taken, except for this message: while its usage is checked, that is no turn yet. */
  const taken = (message?: string) => active !== undefined && (message === undefined || active.messageId !== message);
  const availability: Delivery["availability"] = (id, request) => {
    const reason = !matches(id) ? CLOSED : taken(request?.message) ? BUSY : readiness(request);
    return reason ? { ok: false, reason } : { ok: true, needsWake: false };
  };

  const pendingActive = (id: string, messageId: string) => id === info.sessionId && pipe.open && active?.messageId === messageId;
  const delivery: Delivery = {
    nativeBlocked: offline ? HOSTED_BLOCK : undefined,
    availability,
    // Retaining a correlated reply starts no model work. Do not race a
    // refresh against that decision, or drop it while another turn starts.
    deferReply: (id) => {
      if (!matches(id) || !active || active.ownerWaitUntil !== undefined) return false;
      // A prior refusal is inconclusive while a new dispatch is checking.
      // Retain the reply until the check settles. One-shot grants never qualify.
      return premiumReason === undefined || (typeof premiumReason === "string" && latestCheck !== undefined);
    },
    async dispatch(id, message, opts) {
      if (offline) return { state: "refused", reason: HOSTED_BLOCK };
      if (!matches(id)) return { state: "refused", reason: CLOSED };
      if (active) return { state: "refused", reason: BUSY };
      if (conversation && (!message.text.trim() || message.text.length > 32000 || /^\s*[/@!]/.test(message.text) || message.text.includes("\0")))
        return { state: "refused", reason: "Unsupported native input." };
      forgetTools();
      active = { messageId: message.id, promptId: randomUUID(), responses: 0, until: Date.now() + (options.windowMs ?? 30 * 60_000) };
      reads.clear();
      armWindow(active.until);
      if (options.beforeTurn) {
        const check = await Promise.race([
          checkPremium(),
          new Promise<string>((resolve) => {
            abortCheck = () => resolve(CLOSED);
          }),
        ]);
        abortCheck = undefined;
        // What the engine's last look goes by, and has to be waited for.
        if (opts.beforeLook) await opts.beforeLook();
        if (expired()) expire();
        let reason: string | undefined;
        if (typeof check === "object") {
          const accepted = journal.get(message.id);
          reason =
            accepted?.state === "accepted" &&
            accepted.to.agent === AGENT &&
            accepted.to.sessionId === id &&
            accepted.requireReply &&
            !accepted.replyTo &&
            accepted.text === check.text
              ? refusal(check, accepted)
              : PREPAID_REASON;
        } else reason = check;
        // The engine's last look, after this delivery's waits and before the owner's one-time confirmation is
        // spent: a pause set during the usage check stops the message. Nothing is awaited from here to the prompt.
        if (!reason && live()) reason = opts.lastLook?.();
        // The look takes time too: a confirmation that ran out during it releases nothing.
        if (!reason && typeof check === "object" && Date.now() >= check.expiresAt) reason = PREPAID_REASON;
        if (typeof check === "object" && !reason && live()) {
          usedConfirmation = true;
          active.ownerWaitUntil = check.expiresAt;
          active.until = Math.min(active.until, check.expiresAt);
          armWindow(active.until);
        }
        if (reason || !live()) {
          clearTimeout(windowTimer);
          active = undefined;
          options.changed?.();
          return { state: "refused", reason: reason ?? CLOSED };
        }
      }
      if (!live()) return { state: "refused", reason: CLOSED };
      // Record the prompt in order, but defer change listeners until the write.
      transcript.push({ id: active.promptId, role: "user", at: Date.now(), text: message.text.slice(0, 32000) });
      if (transcript.length > 100) transcript.shift();
      const issued = active.promptId;
      if (pendingUsage.size >= 16) pendingUsage.delete(pendingUsage.values().next().value!);
      pendingUsage.add(issued);
      const turn = pipe.call(
        "session/prompt",
        {
          sessionId: remoteId,
          _meta: { promptId: active.promptId },
          // Do not give the native command parser an owner-supplied command or attachment.
          prompt: [{ type: "text", text: options.localCheck ? "Offline text check " + active.promptId : message.text }],
        },
        options.turnTimeoutMs ?? 120_000,
      );
      void turn
        .then(
          (raw) => {
            if (!live()) return;
            if (expired()) return expire();
            // Even a client that omits progress entirely can change a target
            // before ending or cancelling the turn. Recheck every ungranted edit.
            if (conversation === "coding") {
              for (const { state, shape, rawInput } of announced.values()) {
                const edit = singleEdit(rawInput);
                if (state !== "granted" && state !== "done" && (!edit || editShape(workspace, edit) !== shape)) return unapprovedTool();
              }
            }
            const result = object(raw);
            if (conversation && result && (result.stopReason === "end_turn" || result.stopReason === "cancelled"))
              count(issued, object(result._meta)?.usage, result);
            if (result?.stopReason === "end_turn") {
              if (options.installedTrial) {
                const answer = transcript.at(-1);
                const expected = options.installedTrial.expectedReply;
                const matches = answer?.text?.startsWith(expected) && !/[^ \t\r\n]/.test(answer.text.slice(expected.length));
                trialOutcome =
                  !ambiguousOutput && !cancelling && answer?.id === answerId() && matches
                    ? "Grok returned the expected text and ended the turn. Close the session and verify cleanup."
                    : "Grok response incomplete or unexpected. Do not retry. Close the session and verify cleanup.";
              }
              remember(message.id);
            } else if (result?.stopReason === "cancelled") {
              if (options.installedTrial) trialOutcome = "Grok cancelled the turn. Close the session and verify cleanup.";
              if (stop?.status.state === "waiting") stop.status = { state: "stopped" };
            } else {
              // Do not reuse a session after an unqualified completion status.
              pipe.close();
            }
          },
          () => pipe.close(),
        )
        .finally(() => {
          clearTimeout(windowTimer);
          forgetTools();
          withdraw();
          if (stop?.status.state === "waiting") stop.status = { state: "refused", reason: "The turn finished before cancellation." };
          active = undefined;
          changed();
        });
      changed();
      return { state: "queued", receipt: message.id };
    },
    pendingActive,
    observe(id, { id: messageId, receipt }) {
      if (id !== info.sessionId || receipt !== messageId) return "unknown";
      if (receipts.has(messageId)) return "observed";
      return pendingActive(id, messageId) ? "pending" : "unknown";
    },
    // A different routing identity will never become active on this pipe. Settle its pending replies
    // through Messenger's eligibility check instead of waiting for the unknown-turn timeout.
    turnActive: (id, message) => (id !== info.sessionId ? false : live() ? taken(message) : "unknown"),
  };

  const integration: AgentIntegration = {
    id: AGENT,
    name: "Managed Grok",
    teamOverview: true,
    ...(relay ? { identity: relay.identity, tools: connectorTools } : {}),
    sessions: {
      eligibility: (id): Eligibility => (matches(id) ? { ok: true, session: { ...info } } : { ok: false, reason: CLOSED }),
      // By what `eligibility` reads, which waits for nothing here (src/team-recipient.ts).
      openNow: (id) => (matches(id) ? { workspace: info.workspace } : false),
      list: () => (live() ? [{ ...info }] : []),
    },
    delivery,
    workbench: {
      list: (limit, id) =>
        !connected() || limit <= 0 || (id && id !== info.sessionId)
          ? []
          : [
              {
                key: AGENT + ":" + info.sessionId,
                ...info,
                ...(saved && { replay: clippedReplay ? ("incomplete" as const) : ("unverified" as const) }),
                cwd: workspace,
                client: "Grok Build ACP",
                startedAt: started,
                updatedAt: updated,
                state: !live() ? "closed" : permission ? "waiting" : active ? "running" : "idle",
                reachable: live(),
                model: offline ? null : (options.expectedModel ?? null),
                tokens: { ...totals },
              },
            ],
      conversation: (id, limit) => (connected() && id === info.sessionId ? transcript.slice(-Math.max(1, Math.min(100, limit))).map((i) => ({ ...i })) : null),
      footer: (s) => {
        if (!s.reachable || !live()) return { kind: "offline", title: closedReason };
        if (trialOutcome) return { kind: "readonly", title: trialOutcome };
        const reason = active ? undefined : readiness();
        return reason ? { kind: "readonly", title: reason } : { kind: "composer" };
      },
    },
    replies: {
      async send(id, text, _billingId, _ownerCurrent, beforePrompt) {
        const messageId = randomUUID();
        const result = await delivery.dispatch(id, { id: messageId, text }, { mayWake: false, ...(beforePrompt && { lastLook: beforePrompt }) });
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
      availability: (id) => (matches(id) && pipe.waiting && active ? { ok: true } : { ok: false, reason: "No active Grok turn." }),
      async request(id) {
        if (!matches(id) || !active || !pipe.waiting || !remoteId) return { error: "No active Grok turn." };
        if (stop?.status.state !== "waiting") {
          stop = { id: randomUUID(), status: { state: "waiting" } };
          if (permission) options.requests?.settle(permission);
          cancel();
        }
        return { id: stop.id };
      },
      status: (id, request) => (id === info.sessionId && stop?.id === request ? stop.status : undefined),
    },
  };
  try {
    if (!authorized()) throw Error(CLOSED);
    const initialized = object(
      await pipe.call(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "agent-connector", version: "0.1.0" },
          clientCapabilities: {},
        },
        15_000,
      ),
    );
    if (initialized?.protocolVersion !== 1) throw new Error("The ACP agent did not negotiate protocol version 1.");
    if (saved && object(initialized.agentCapabilities)?.loadSession !== true) throw Error("This Grok client cannot load saved sessions.");
    // Allow MCP discovery during startup. Eligibility stays closed until the handshake is verified.
    if (!authorized()) throw Error(CLOSED);
    options.register?.(integration);
    // session/new launches a background service. Even bootstrap is outside
    // the billing boundary. Keep only the negotiated, private ACP connection.
    if (offline) {
      initializedOnly = true;
      return { integration, close: closePipe };
    }
    if (cached) {
      // The native client owns its credential. Never send tokens, select the
      // API-key method, open an interactive login, or retry on failure.
      const methods = initialized.authMethods;
      if (!Array.isArray(methods) || methods.filter((m) => object(m)?.id === "cached_token").length !== 1 || !authorized())
        throw Error("Native login unavailable.");
      // The pipe rejects RPC errors and missing results before returning here.
      const result = await pipe.call("authenticate", { methodId: "cached_token", _meta: { headless: true } }, 15000);
      if (!signedIn(result, options.signIn ?? "xai") || !authorized()) throw Error("Native authentication unconfirmed.");
    }
    const params = { cwd: workspace, mcpServers: relay ? [relay.server] : [] };
    if (external) {
      // Never supply an id from the desktop to session/load. The authenticated
      // host must first enumerate the indexed id in this exact workspace.
      const seen = new Set<string>();
      let cursor: string | undefined;
      let found = false;
      const unavailable = "Grok did not confirm a unique saved chat in the selected workspace.";
      for (;;) {
        if (!authorized()) throw Error(CLOSED);
        const listing = object(await pipe.call("session/list", { cwd: workspace, ...(cursor && { cursor }) }, 15000));
        if (!authorized() || !Array.isArray(listing?.sessions)) throw Error(unavailable);
        for (const item of listing.sessions) {
          const row = object(item);
          if (typeof row?.sessionId !== "string") throw Error(unavailable);
          if (grokBuildId(row.sessionId) !== external) continue;
          if (
            found ||
            row.sessionId !== external ||
            canonicalPath(row.cwd) !== workspace ||
            row.isArchived ||
            row.busy ||
            (row.status !== undefined && row.status !== "idle")
          )
            throw Error(unavailable);
          found = true;
        }
        if (listing.nextCursor == null) break;
        if (typeof listing.nextCursor !== "string" || !listing.nextCursor || seen.has(listing.nextCursor) || seen.size >= 9) throw Error(unavailable);
        cursor = listing.nextCursor;
        seen.add(cursor);
      }
      if (!found || !options.recheckReplay?.() || !authorized()) throw Error(unavailable);
    }
    loading = !!saved;
    const opened = object(
      await (saved ? pipe.call("session/load", { ...params, sessionId: saved.nativeId }, 30_000) : pipe.call("session/new", params, 15_000)),
    );
    loading = false;
    if (external && (!options.recheckReplay?.() || !authorized())) throw Error(CLOSED);
    const meta = object(opened?._meta);
    const detail = object(meta?.["x.ai/sessionDetail"]);
    const nativeId = saved ? meta?.sessionId : opened?.sessionId;
    if (
      options.supervised &&
      (canonicalPath(opened?.cwd === undefined && cached ? (detail?.cwd ?? meta?.currentWorkingDirectory) : opened?.cwd) !== workspace ||
        (opened?._meta !== undefined && !meta) ||
        (meta?.["x.ai/sessionDetail"] !== undefined && !detail) ||
        (meta?.sessionId !== undefined && meta.sessionId !== nativeId) ||
        (meta?.currentWorkingDirectory !== undefined && canonicalPath(meta.currentWorkingDirectory) !== workspace) ||
        (detail?.sessionId !== undefined && detail.sessionId !== nativeId) ||
        (detail?.cwd !== undefined && canonicalPath(detail.cwd) !== workspace) ||
        (!external && meta?.["x.ai/resumeQuality"] !== undefined))
    )
      throw Error("The session did not confirm the approved identity and workspace.");
    if (!opened || typeof nativeId !== "string" || !nativeId || nativeId.length > 512) {
      throw new Error("The ACP agent did not return a valid session ID.");
    }
    if (
      saved &&
      (nativeId !== saved.nativeId ||
        (opened.sessionId !== undefined && opened.sessionId !== nativeId) ||
        detail?.sessionId !== nativeId ||
        canonicalPath(detail.cwd) !== workspace ||
        object(meta?.["x.ai/resumeQuality"])?.replay_disposition !== "full")
    ) {
      throw Error("Grok did not confirm the saved conversation and workspace with a full replay. History may be incomplete. Nothing was retried.");
    }
    // A provider's full label can accompany a missing streamed answer.
    // Do not checkpoint or publish a usable route on a known mismatch.
    if (saved && options.expectedReplay) {
      const expected = options.expectedReplay;
      if (
        clippedReplay ||
        transcript.length !== expected.length ||
        transcript.some((item, index) => item.role !== expected[index][0] || item.text !== expected[index][1])
      )
        throw Error("Incomplete history. The replay differs from the observed conversation. Nothing was retried.");
    }
    if (options.expectedModel) {
      const model =
        object(opened.models)?.currentModelId ??
        (Array.isArray(opened.configOptions)
          ? opened.configOptions.map(object).find((v) => v?.id === "model" || v?.category === "model")?.currentValue
          : undefined) ??
        (cached ? detail?.currentModelId : undefined);
      if (
        options.supervised &&
        ((cached && opened.models !== undefined && object(opened.models)?.currentModelId !== model) ||
          (detail?.currentModelId !== undefined && detail.currentModelId !== model) ||
          (opened.configOptions !== undefined &&
            (!Array.isArray(opened.configOptions) ||
              opened.configOptions.map(object).some((v) => (v?.id === "model" || v?.category === "model") && v.currentValue !== model))))
      )
        throw Error("Conflicting supervised model selection.");
      if (model !== options.expectedModel || (saved && detail?.currentModelId !== model))
        throw new Error("The managed session did not confirm the requested model.");
    }
    if (options.supervised && options.supervised(nativeId) !== true) throw Error("Native session identity unavailable.");
    if (options.beforeTurn) await checkPremium();
    if (!authorized()) throw Error(CLOSED);
    options.checkpoint?.({ workspace, nativeId, family });
    remoteId = nativeId;
  } catch (error) {
    pipe.close();
    throw error;
  }

  return { integration, close: () => pipe.close() };
}
