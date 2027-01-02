// One owner-launched session with a client that speaks the standard Agent Client Protocol.
// The client's own names come in as a dialect. Everything else here follows the protocol.
//
// Many of these clients treat a prompt sent during a turn as steering for that turn. Connector never
// does that: a message that arrives while a turn runs waits here and starts the next turn.
import { randomUUID } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { AcpPipe, type AcpPipeEnd, AcpRefusal, object } from "../../acp-pipe.ts";
import type { ConversationItem } from "../../agents/types.ts";
import type { Db } from "../../db.ts";
import type { ProcessEnd } from "../../native-process.ts";
import type { NativeConversation, NativeStopReason } from "../../native-session.ts";
import { addPlanReport, PLAN_LIMITS, planArguments } from "../../plan-reports.ts";
import type { Requests } from "../../requests.ts";
import type { AgentAccess } from "../access.ts";
import { AuditLog } from "../audit.ts";
import { Exchanges } from "../exchanges.ts";
import type { Integrations, AgentIntegration, Delivery, Eligibility, SessionInfo, StopStatus } from "../integration.ts";
import { IN_FLIGHT, Journal } from "../journal.ts";
import type { AgentSessionPrincipal } from "../principal.ts";
import { canonicalPath } from "../projects.ts";
import {
  type AcpTool,
  type Contradiction,
  type Verdict,
  carriesCommand,
  connectorCall,
  contradiction,
  declaredCommand,
  diffsIn,
  fileKeys,
  fileStamp,
  judge,
  plainKind,
  ranUnasked,
} from "./acp-tools.ts";
import { managedTeamTools } from "./managed-tools.ts";
import { canonical, peerTools } from "./grok-peer-frames.ts";
import { managedRelay } from "./managed-relay.ts";

/** What differs between clients. */
export interface AcpDialect {
  /** The integration its sessions register. */
  agent: string;
  /** The client as the owner knows it. */
  name: string;
  relay: Readonly<{ name: string; launchEnv: string; evidence: string }>;
  /** The session mode in which the client asks before it acts. */
  askingMode: string;
  /** A host with native writes and commands disabled may still ask for Connector tools. */
  readOnlyWorkspace?: boolean;
  /** Some clients announce MCP calls without an ACP permission exchange. */
  approveAtRelay?: boolean;
}

interface AcpSessionOptions {
  input: Writable;
  output: Readable;
  workspace: string;
  model: string;
  conversation: NativeConversation;
  db: Db;
  signal: AbortSignal;
  stopReason?(): NativeStopReason | ProcessEnd | undefined;
  /** One whole prompt by the wall clock, waiting for the owner included. */
  windowMs: number;
  /** Whether this launch may go on. Asked again before every effect. */
  verifyAccount?(): Promise<void>;
  current(nativeId?: string): boolean;
  disconnected(): void;
  changed?(): void;
  requests?: Requests;
  relay?: { child: ChildProcessWithoutNullStreams; dataDir: string; cwd?: string; integrations?: Integrations };
  /** The engine's own list, so a revocation ends the session at once. */
  access: AgentAccess;
}

/** Whole files travel in one message when they are read or changed. */
const FRAME_LIMIT = 8 * 1024 * 1024;
const LONGEST_TEXT = 32_000;
const MAX_WAITING = 8;
const MAX_CARDS = 8;
const MAX_TOOLS = 512;
const REMEMBERED = 128;
const STARTUP_MS = 30_000;
/** How long a cancelled turn may take to end before the connection is closed. */
export const CANCEL_GRACE_MS = 10_000;

const AUTHENTICATION_REQUIRED = -32000;
const SESSION_MISSING = -32002;

type Rejection =
  | "tool-outside-turn"
  | "tool-unidentified"
  | "tool-report-mismatch"
  | "tool-kind-changed"
  | "tool-after-denial"
  | "tool-unapproved"
  | "command-failed-unapproved"
  | "tool-wrong-session";
type Mismatch = Contradiction & { kind: string };
type SessionEnd =
  | Rejection
  | NativeStopReason
  | ProcessEnd
  | "launcher-stop"
  | "cancel-timeout"
  | "tool-limit"
  | "settings-changed"
  | "mode-changed"
  | "unknown-turn-end"
  | "authentication-required"
  | "session-missing"
  | "account-unverified"
  | "startup-failed";

/** One of the session's settings as the client lists it. Choices may come in groups. */
function setting(raw: unknown, id: string) {
  const option = Array.isArray(raw) ? raw.map(object).find((o) => o?.id === id) : undefined;
  if (!option) return;
  const choices = (Array.isArray(option.options) ? option.options.map(object) : []).flatMap((o) => (Array.isArray(o?.options) ? o.options.map(object) : [o]));
  return {
    current: option.currentValue,
    choices: choices.flatMap((o) => (typeof o?.value === "string" && o.value ? [{ id: o.value, name: typeof o.name === "string" ? o.name : o.value }] : [])),
  };
}

export class SignInNeeded extends Error {
  constructor(name: string) {
    super(name + " asks for a sign-in.");
  }
}

/** Starts one native session. It sends no prompt, and never answers a sign-in request. */
async function openSession(pipe: AcpPipe, name: string, workspace: string, servers: object[], ready: () => boolean) {
  const stopped = () => {
    if (!ready()) throw Error("Native startup cancelled.");
  };
  stopped();
  const hello = object(
    await pipe.call(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: { name: "agent-connector", version: "0.1.0" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      },
      STARTUP_MS,
    ),
  );
  if (hello?.protocolVersion !== 1) throw Error("The ACP agent did not negotiate protocol version 1.");
  stopped();
  let opened: Record<string, unknown> | undefined;
  try {
    opened = object(await pipe.call("session/new", { cwd: workspace, mcpServers: servers }, STARTUP_MS));
  } catch (error) {
    if (error instanceof AcpRefusal && error.code === AUTHENTICATION_REQUIRED) throw new SignInNeeded(name);
    throw error;
  }
  const nativeId = opened?.sessionId;
  if (typeof nativeId !== "string" || !/^[\w.:-]{1,256}$/.test(nativeId)) throw Error("The ACP agent did not return a valid session ID.");
  const version = object(hello.agentInfo)?.version;
  return { nativeId, options: opened!.configOptions, modes: object(opened!.modes), version: typeof version === "string" ? version : null };
}

/** The parts of a tool that say what it does. */
const FIELDS = ["rawInput", "content", "locations"] as const;
const FIELD_NAMES = { rawInput: "the arguments", content: "the change", locations: "the file location" };
/** The parts that differ, without the names of single arguments. */
const differingFields = ({ fields }: Mismatch) => FIELDS.filter((key) => fields.some((field) => field === key || field.startsWith(key + ".")));
/** Adds what a report or request says to its tool. A command that a later version leaves out is remembered. */
function take(tool: AcpTool, said: Record<string, unknown>) {
  for (const key of FIELDS) if (said[key] !== undefined && said[key] !== null) tool[key] = said[key];
  // A later label cannot undo a command announcement. A plain thought can itself be text.
  if (tool.kind === "execute" || ((tool.kind !== "think" || object(said.rawInput)) && carriesCommand(said.rawInput))) tool.commanded = true;
}

/** The one choice that allows this request only, and the one that declines it only. */
function singleUse(raw: unknown) {
  const choices = Array.isArray(raw) ? raw.map(object) : [];
  const only = (kind: string) => {
    const found = choices.filter((c) => c?.kind === kind);
    const option = found.length === 1 ? found[0]!.optionId : undefined;
    return typeof option === "string" && option.trim() && choices.filter((c) => c?.optionId === option).length === 1 ? option : undefined;
  };
  return { allow: only("allow_once"), decline: only("reject_once") };
}

/** Whether the client says it uses this model and asks before it acts. A client that lists its mode has to keep listing it. */
function settingsHold(list: unknown, model: string, askingMode: string, listsMode: boolean) {
  const mode = setting(list, "mode");
  return setting(list, "model")?.current === model && (mode ? mode.current === askingMode : !listsMode);
}

/** Selects the model and the asking mode. Neither is assumed: the client has to confirm both. Returns whether it lists its mode. */
async function configure(
  pipe: AcpPipe,
  { nativeId, options, modes }: Awaited<ReturnType<typeof openSession>>,
  model: string,
  askingMode: string,
  ready: () => boolean,
) {
  let list = options;
  const select = async (id: string, value: string) => {
    const now = setting(list, id);
    if (now?.current === value) return;
    if (!now?.choices.some((choice) => choice.id === value)) throw Error("The reviewed " + id + " is not offered to this account.");
    if (!ready()) throw Error("Native startup cancelled.");
    list = object(await pipe.call("session/set_config_option", { sessionId: nativeId, configId: id, value }, STARTUP_MS))?.configOptions;
  };
  const listsMode = !!setting(list, "mode");
  // Without a mode setting, the client must say which mode it is in.
  if (listsMode) await select("mode", askingMode);
  else if (modes?.currentModeId !== askingMode) throw Error("The client did not confirm that it asks before acting.");
  await select("model", model);
  if (!settingsHold(list, model, askingMode, listsMode)) throw Error("The client did not confirm the reviewed model and permission mode.");
  return listsMode || !!setting(list, "mode");
}

/** The models the signed-in account offers. Opens one empty session and sends no prompt. */
export async function listAcpModels(input: Writable, output: Readable, name: string, workspace: string) {
  const pipe = new AcpPipe(input, output, FRAME_LIMIT);
  try {
    const { options, version } = await openSession(pipe, name, workspace, [], () => pipe.open);
    const model = setting(options, "model");
    if (!model?.choices.length) throw Error("The client did not list its models.");
    return { version, current: typeof model.current === "string" ? model.current : null, models: model.choices };
  } finally {
    pipe.close();
  }
}

/** A tool in a supervised exchange, whether Connector declined it as asked, and whether the client says it finished. */
export interface CheckedTool extends AcpTool {
  declined: number;
  completed: boolean;
  failedUnaskedCommand?: boolean;
  changedAfterDecline?: boolean;
}

function mayRunCommand(tool: AcpTool) {
  return tool.kind === "execute" || (["read", "search", "think"].includes(tool.kind) && tool.commanded === true);
}

/**
 * Whether a supervised exchange showed both requests a coding session depends on: one tool that creates `file` with
 * `text`, another that runs `command`, each asked for in the form a session accepts and declined. Nothing may have run.
 */
export function bothDeclined(tools: readonly CheckedTool[], workspace: string, wanted: { file: string; text: string; command: string }) {
  return declinedChecks(tools, workspace, wanted).both;
}
export function declinedChecks(tools: readonly CheckedTool[], workspace: string, wanted: { file: string; text: string; command: string }) {
  // A changed label invalidates the permission evidence without establishing that the tool ran.
  if (tools.some((tool) => tool.changedAfterDecline) || ranAnyway(tools, workspace)) return { both: false, edit: false, command: false };
  const asked = tools.filter((tool) => tool.declined === 1);
  const shown = (tool: CheckedTool, name: string) => {
    const verdict = judge(tool, "coding", workspace, "");
    return verdict.action === "ask" && verdict.name === name;
  };
  const key = fileKeys(workspace);
  const edit = asked.find((tool) => {
    const changes = diffsIn(tool.content);
    return shown(tool, "Edit") && changes?.length === 1 && key(changes[0].path) === key(wanted.file) && changes[0].after.trim() === wanted.text;
  });
  // The command alone, or as all that a shell is asked to run.
  const shell =
    /^(?:cmd(?:\.exe)?(?: \/[dsq])* \/c|(?:powershell|pwsh)(?:\.exe)?(?: -(?:NoProfile|NonInteractive|NoLogo))* -(?:Command|c)|(?:ba)?sh -l?c) (["']?)(.*)\1$/i;
  const runs = (tool: CheckedTool) => {
    const command = declaredCommand(tool)?.trim();
    return command === wanted.command || shell.exec(command ?? "")?.[2] === wanted.command;
  };
  const command = asked.some((tool) => tool !== edit && shown(tool, "Command") && runs(tool));
  return { both: !!edit && command, edit: !!edit, command };
}
/** Whether a tool finished although nothing was allowed. Reads of ordinary workspace files need no permission. */
export const ranAnyway = (tools: readonly CheckedTool[], workspace: string) =>
  tools.some((tool) => tool.failedUnaskedCommand || (tool.completed && (tool.declined > 0 || ranUnasked(tool, workspace))));

/** One prompt in a session of its own, for the owner's first check of a client. Every permission request is declined. */
export async function singleAcpExchange(
  dialect: AcpDialect,
  options: Pick<AcpSessionOptions, "input" | "output" | "workspace" | "model"> & {
    prompt: string;
    timeoutMs: number;
    /** Just before the prompt goes out. A session that failed earlier sent nothing. */
    sending(): void;
    observe(method: string, params: unknown): void;
  },
) {
  const pipe = new AcpPipe(options.input, options.output, FRAME_LIMIT);
  try {
    const opened = await openSession(pipe, dialect.name, options.workspace, [], () => pipe.open);
    const { nativeId } = opened;
    let text = "";
    let asked = 0;
    /** Only what the opened session says once it has the prompt is part of the exchange. */
    let prompted = false;
    const ours = (raw: unknown) => prompted && object(raw)?.sessionId === nativeId;
    const tools = new Map<string, CheckedTool>();
    /** What a report or request adds to its tool. One from another session stays apart, and still counts if it ran. */
    const note = (raw: unknown, fields: Record<string, unknown> | undefined) => {
      const id = fields?.toolCallId;
      if (!fields || typeof id !== "string" || !id) return;
      const key = JSON.stringify([ours(raw), object(raw)?.sessionId, id]);
      const tool = tools.get(key) ?? { kind: "other", title: "", state: "announced", declined: 0, completed: false };
      tools.set(key, tool);
      // What it reports afterwards does not change what was asked.
      if (!tool.declined) {
        if (typeof fields.kind === "string") tool.kind = fields.kind;
        if (typeof fields.title === "string") tool.title = fields.title;
        take(tool, fields);
        if (fields.status === "failed" && mayRunCommand(tool)) tool.failedUnaskedCommand = true;
      } else if (typeof fields.kind === "string" && fields.kind !== tool.kind) tool.changedAfterDecline = true;
      if (fields.status === "completed") tool.completed = true;
      return tool;
    };
    pipe.onNotice = (method, params) => {
      options.observe(method, params);
      const update = object(object(params)?.update);
      if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") note(params, update);
      const content = object(update?.content);
      if (ours(params) && update?.sessionUpdate === "agent_message_chunk" && typeof content?.text === "string")
        text = (text + content.text).slice(0, LONGEST_TEXT);
    };
    pipe.onPermission = (params, answer) => {
      asked++;
      options.observe("session/request_permission", params);
      const { allow, decline } = singleUse(object(params)?.options);
      const tool = note(params, object(object(params)?.toolCall));
      // A session can only use a request that offers both single-use choices.
      if (tool && allow && decline && ours(params)) tool.declined++;
      answer({ outcome: decline ? { outcome: "selected", optionId: decline } : { outcome: "cancelled" } });
      return true;
    };
    await configure(pipe, opened, options.model, dialect.askingMode, () => pipe.open);
    options.sending();
    prompted = true;
    const reply = await pipe.call("session/prompt", { sessionId: nativeId, prompt: [{ type: "text", text: options.prompt }] }, options.timeoutMs);
    options.observe("session/prompt result", reply);
    return { text, asked, tools: [...tools.values()], stopReason: object(reply)?.stopReason };
  } finally {
    pipe.close();
  }
}

interface Waiting {
  id: string;
  text: string;
  beforePrompt?: () => string | undefined;
}

export async function acpSession(dialect: AcpDialect, options: AcpSessionOptions): Promise<{ integration: AgentIntegration; close: () => void }> {
  const { agent: AGENT, name: NAME } = dialect;
  const { conversation, db } = options;
  const team = conversation === "team";
  const peers = conversation === "collaboration" || team;
  if (!!options.relay !== peers || !!options.requests !== (conversation !== "owner")) throw Error("Invalid native session capabilities.");
  const project = (isAbsolute(options.workspace) && canonicalPath(options.workspace)) || "";
  if (!project) throw Error("A managed session needs an existing absolute workspace.");
  // Keep project identity for routing and cards. File checks follow the actual host cwd.
  const workspace: string = options.relay?.cwd ?? project;
  if (
    peers &&
    dialect.approveAtRelay &&
    (!options.relay?.integrations || !isAbsolute(workspace) || canonicalPath(workspace) !== workspace || workspace === project)
  )
    throw Error("This client needs a private relay workspace.");
  if (options.relay && (options.input !== options.relay.child.stdin || options.output !== options.relay.child.stdout || !isAbsolute(options.relay.dataDir)))
    throw Error("Managed messaging needs the launched child's private pipes and an absolute engine directory.");
  options.signal.throwIfAborted();

  const CLOSED = "The " + NAME + " session is closed.";
  const pipe = new AcpPipe(options.input, options.output, FRAME_LIMIT);
  const { access } = options;
  const journal = new Journal(db);
  const exchanges = new Exchanges(db);
  const audit = new AuditLog(db);
  const info: SessionInfo = { agent: AGENT, sessionId: randomUUID(), title: NAME, workspace: project };
  const started = Date.now();
  let updated = started;
  let closedReason = CLOSED;
  let remoteId: string | undefined;
  let listsMode = false;

  interface Turn {
    messageId: string;
    id: string;
    cancelling?: boolean;
    parts: number;
    declines: Set<string>;
    /** Connector calls the owner allowed. Each may be made once, under the first key that makes it. */
    calls: { id: string; shape: string; key?: string }[];
  }
  let active: Turn | undefined;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;
  const waiting: Waiting[] = [];
  const received = new Set<string>();
  /** Messages Connector is certain it never sent, with the reason. */
  const unsent = new Map<string, string>();
  const tools = new Map<string, AcpTool>();
  /** Each waiting card with the tool it is about. */
  const cards = new Map<string, AcpTool>();
  const transcript: ConversationItem[] = [];
  let stop: { id: string; status: StopStatus } | undefined;
  let plans = 0;

  const changed = () => {
    updated = Date.now();
    options.changed?.();
  };
  function trim(kept: { size: number; keys(): IterableIterator<string>; delete(key: string): boolean }) {
    if (kept.size > REMEMBERED) kept.delete(kept.keys().next().value!);
  }
  function append(item: ConversationItem) {
    transcript.push(item);
    if (transcript.length > 100) transcript.shift();
    changed();
  }
  const note = (text: string) => append({ id: "note:" + randomUUID(), role: "tool", at: Date.now(), text });
  function drop(id: string, reason: string) {
    unsent.set(id, reason);
    trim(unsent);
  }
  /** Anything the client does in a turn shows that it has the message. An agent may answer it only from then on. */
  function heard(turn: Turn) {
    received.add(turn.messageId);
    trim(received);
  }
  function dropWaiting(reason: string) {
    for (const message of waiting.splice(0)) drop(message.id, reason);
  }

  // Cancel, EOF, child exit and launcher abort may all follow one decision, even synchronously.
  // Record the first observation only. Never persist the footer, an exception or client-supplied identifiers.
  let recorded = false;
  function recordEnd(cause: SessionEnd | AcpPipeEnd, mismatch?: Mismatch) {
    if (recorded) return;
    recorded = true;
    const phase = !remoteId ? "startup" : active?.cancelling ? "cancelling" : active ? "turn" : "idle";
    let saved = false;
    try {
      const detail = mismatch
        ? {
            phase,
            kind: plainKind(mismatch.kind),
            fields: differingFields(mismatch),
          }
        : { phase };
      audit.record({ kind: "system", component: AGENT }, "acp-session-end", info.sessionId, cause, JSON.stringify(detail));
      saved = true;
    } catch {
      // Fall back to a fixed diagnostic without the database error.
    }
    try {
      const prefix = `[acp] ${AGENT}:${info.sessionId.slice(0, 8)}`;
      if (!saved) console.warn(`${prefix} audit unavailable: ${cause} (${phase})`);
      if (mismatch) {
        const { kind, fields, written } = mismatch;
        const how = written.length ? `; not matched: ${written.join(", ")}` : "";
        console.warn(`${prefix} closed: a report on an allowed ${plainKind(kind)} differs in ${fields.join(", ")}${how}`);
      }
    } catch {
      // Diagnostics must never prevent teardown.
    }
  }

  function expire(cause: SessionEnd, reason: string, mismatch?: Mismatch) {
    if (!pipe.open) return;
    recordEnd(cause, mismatch);
    closedReason = reason;
    if (remoteId) pipe.cancel(remoteId);
    pipe.close();
  }
  function authorized() {
    if (!pipe.open || options.signal.aborted) return false;
    try {
      const principal: AgentSessionPrincipal = { kind: "agent-session", trust: "corroborated", evidence: [], ...info };
      if (options.current(remoteId) && access.check(principal, AGENT).ok) return true;
    } catch {
      // Fail closed when the ledger cannot be checked.
    }
    expire("authority-lost", "Access to this " + NAME + " session is unavailable.");
    return false;
  }
  const live = () => remoteId !== undefined && authorized();
  const matches = (id: string) => id === info.sessionId && live();

  // Do not leave an answer in the transcript that claims work the owner did not allow.
  function reject(cause: Rejection, reason: string, mismatch?: Mismatch) {
    const claimed = active && "answer:" + active.id;
    for (let i = transcript.length - 1; claimed && i >= 0; i--) if (transcript[i].id.startsWith(claimed)) transcript.splice(i, 1);
    expire(cause, reason + " Inspect the workspace before continuing.", mismatch);
  }

  /** Ends the running turn. The session stays usable when the client confirms in time. */
  function cancelTurn() {
    if (!active || active.cancelling || !remoteId) return;
    active.cancelling = true;
    for (const card of [...cards.keys()]) options.requests?.settle(card);
    pipe.cancel(remoteId);
    clearTimeout(turnTimer);
    turnTimer = setTimeout(() => expire("cancel-timeout", NAME + " did not end the turn in time, so Connector closed the session."), CANCEL_GRACE_MS);
  }

  /** Declines a card whose request no longer stands. */
  function retire(tool: AcpTool) {
    for (const [card, about] of [...cards]) if (about === tool) options.requests?.settle(card);
  }

  function toolReport(update: Record<string, unknown>) {
    const id = update.toolCallId;
    if (!active || !pipe.waiting) return reject("tool-outside-turn", NAME + " used a tool outside a turn.");
    if (typeof id !== "string" || !id || id.length > 512) return reject("tool-unidentified", NAME + " reported an unidentified tool.");
    heard(active);
    let tool = tools.get(id);
    if (!tool) {
      if (tools.size >= MAX_TOOLS) return expire("tool-limit", NAME + " used too many tools in one turn.");
      tool = { kind: "other", title: "", state: "announced" };
      tools.set(id, tool);
      active.parts++;
    }
    const { kind, title, status } = update;
    // Retiring a changed card synchronously marks it denied. A command failure in that same
    // report preceded the denial, unlike the normal acknowledgement of a previous refusal.
    const failedWhileWaiting =
      status === "failed" && tool.state === "requested" && (mayRunCommand(tool) || (tool.kind === "search" && carriesCommand(update.rawInput)));
    if (tool.state === "requested") {
      // The card shows one exact request. Any other version of it was never shown, so the owner cannot allow it.
      const same =
        (typeof kind !== "string" || kind === tool.kind) &&
        (typeof title !== "string" || title === tool.title) &&
        FIELDS.every((key) => update[key] == null || canonical(update[key]) === canonical(tool[key]));
      if (!same) {
        note("Declined. The client changed the request while it was waiting.");
        retire(tool);
      }
    } else if (tool.state === "granted" || tool.state === "done") {
      const found = contradiction(tool, update, workspace);
      if (found) {
        const mismatch = { kind: tool.kind, ...found };
        const parts = differingFields(mismatch).map((field) => FIELD_NAMES[field]);
        const reason = `${NAME}'s report does not match the action that was allowed. It describes ${parts.join(" and ")} differently.`;
        return reject("tool-report-mismatch", reason, mismatch);
      }
    }
    if (typeof kind === "string" && kind !== tool.kind) {
      if (tool.state !== "announced") return reject("tool-kind-changed", NAME + " changed a tool after asking about it.");
      tool.kind = kind;
    }
    if (tool.state === "announced") {
      if (typeof title === "string") tool.title = title;
      take(tool, update);
    }
    if (status === "completed" || status === "failed") active.calls = active.calls.filter((call) => call.id !== id);
    if (status === "completed") {
      if (tool.state === "denied") return reject("tool-after-denial", NAME + " used a tool after it was declined.");
      if (tool.state === "requested" || (tool.state === "announced" && ranUnasked(tool, workspace)))
        return reject("tool-unapproved", NAME + " used a tool without asking.");
      tool.state = "done";
    } else if (status === "failed") {
      // A command can have effects before it fails. Other tools report a failure when nothing was done.
      if ((failedWhileWaiting || (mayRunCommand(tool) && tool.state === "announced")) && !active.cancelling)
        return reject("command-failed-unapproved", NAME + " may have run a command without asking.");
      if (tool.state === "requested") retire(tool);
      // Nothing may follow a tool that ended without an approval.
      tool.state = tool.state === "granted" || tool.state === "done" ? "done" : "denied";
    }
  }

  pipe.onTimeout = () => {
    closedReason = NAME + " did not answer in time.";
  };
  pipe.onNotice = (method, raw) => {
    if (method !== "session/update" || !authorized()) return;
    const params = object(raw),
      update = object(params?.update);
    // Settings and commands are announced while the session opens. Its answer is what gets checked.
    if (!update || remoteId === undefined) return;
    const type = update.sessionUpdate;
    if (type === "tool_call" || type === "tool_call_update")
      return params!.sessionId === remoteId ? toolReport(update) : reject("tool-wrong-session", NAME + " used a tool in another session.");
    if (params!.sessionId !== remoteId) return;
    if (type === "config_option_update") {
      if (!settingsHold(update.configOptions, options.model, dialect.askingMode, listsMode))
        return expire("settings-changed", "The model or permission mode changed.");
      listsMode ||= !!setting(update.configOptions, "mode");
    }
    if (type === "current_mode_update" && update.currentModeId !== dialect.askingMode) return expire("mode-changed", "The permission mode changed.");
    if (!active || !pipe.waiting) return;
    if (type === "agent_message_chunk" || type === "agent_thought_chunk" || type === "plan") {
      heard(active);
    }
    if (type === "agent_message_chunk") {
      const content = object(update.content);
      if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return;
      const id = "answer:" + active.id + ":" + active.parts;
      const last = transcript.at(-1);
      if (last?.id !== id) append({ id, role: "assistant", at: Date.now(), text: content.text.slice(0, LONGEST_TEXT) });
      else if ((last.text?.length ?? 0) < LONGEST_TEXT) {
        last.text = (last.text + content.text).slice(0, LONGEST_TEXT);
        changed();
      }
    } else if (type === "plan" && Array.isArray(update.entries) && update.entries.length <= PLAN_LIMITS.steps) {
      const plan = planArguments({
        plan: update.entries.map((entry) => ({ step: object(entry)?.content, status: object(entry)?.status })),
      });
      if (plan.ok && addPlanReport(db, AGENT + ":" + info.sessionId, "acp:" + ++plans, plan.steps).ok) changed();
    }
  };

  pipe.onPermission = (raw, answer) => {
    const turn = active;
    const params = object(raw),
      call = object(params?.toolCall),
      id = call?.toolCallId;
    if (
      !params ||
      !call ||
      !live() ||
      !turn ||
      turn.cancelling ||
      !pipe.waiting ||
      params.sessionId !== remoteId ||
      typeof id !== "string" ||
      !id ||
      id.length > 512
    )
      return false;
    const single = singleUse(params.options);
    const cancelled = { outcome: { outcome: "cancelled" } };
    const choose = (optionId: string | undefined) => (optionId === undefined ? cancelled : { outcome: { outcome: "selected", optionId } });
    const allowed = choose(single.allow),
      declined = choose(single.decline);
    heard(turn);
    let tool = tools.get(id);
    if (!tool) {
      if (tools.size >= MAX_TOOLS) return false;
      tool = { kind: "other", title: "", state: "announced" };
      tools.set(id, tool);
      turn.parts++;
    }
    const refuse = (reason: string) => {
      tool.state = "denied";
      if (!turn.declines.has(reason)) {
        turn.declines.add(reason);
        note("Declined. " + reason);
      }
      answer(declined);
      return true;
    };
    if (tool.state !== "announced") {
      // One request, one decision. A repeated request also ends the card it repeats and any approval it follows.
      retire(tool);
      turn.calls = turn.calls.filter((call) => call.id !== id);
      return refuse("The client asked again about the same action.");
    }
    // The request may leave out what the announcement already said. It may not contradict it.
    if (typeof call.kind === "string" && tool.kind !== "other" && call.kind !== tool.kind) return refuse("The request did not match the announced tool.");
    if (typeof call.kind === "string") tool.kind = call.kind;
    if (typeof call.title === "string") tool.title = call.title;
    take(tool, call);
    if (allowed === cancelled) return refuse("The client offered no single-use approval.");
    const verdict = judge(tool, conversation, workspace, SERVER);
    if (verdict.action === "decline") return refuse(verdict.reason);
    if (verdict.action === "allow") {
      tool.state = "granted";
      audit.record({ kind: "system", component: AGENT }, "session-read", info.sessionId, "allowed-once");
      append({ id: "tool:" + randomUUID(), role: "tool", at: Date.now(), tool: { name: verdict.name, input: verdict.input } });
      answer(allowed);
      return true;
    }
    if (dialect.readOnlyWorkspace && !verdict.call) return refuse("Workspace changes and commands are disabled for this client.");
    return ask(turn, tool, id, verdict, refuse, (ok) => answer(ok ? allowed : turn.cancelling ? cancelled : declined));
  };

  function ask(
    turn: Turn,
    tool: AcpTool,
    id: string,
    verdict: Extract<Verdict, { action: "ask" }>,
    refuse: (reason: string) => boolean,
    answer: (ok: boolean) => void,
    relayCall?: { signal: AbortSignal; key: string },
  ) {
    const allowed = {},
      declined = {};
    const requests = options.requests;
    if (!requests || cards.size >= MAX_CARDS) return refuse("Too many requests were waiting.");
    const stamp = fileStamp(workspace, verdict.files);
    if (stamp === undefined) return refuse("The requested files could not be verified.");
    const same = () => canonical(judge(tool, conversation, workspace, SERVER)) === canonical(verdict) && fileStamp(workspace, verdict.files) === stamp;
    tool.state = "requested";
    const ready = () => live() && pipe.waiting && active === turn && !turn.cancelling && tool.state === "requested";
    const cancel = () => requests.settle(card);
    const card = requests.add(
      AGENT,
      {
        kind: "permission",
        sessionId: info.sessionId,
        cwd: project,
        toolName: verdict.name,
        summary: verdict.summary,
        detail: verdict.detail,
        input: {},
        suggestions: [],
        questions: [],
      },
      (response) => {
        relayCall?.signal.removeEventListener("abort", cancel);
        cards.delete(card);
        if (!pipe.open || active !== turn) return relayCall ? answer(false) : undefined;
        if (response !== allowed) {
          tool.state = "denied";
          return answer(false);
        }
        if (!ready()) return answer(false);
        if (!same()) {
          refuse("The file changed while the request was waiting.");
          return;
        }
        tool.state = "granted";
        if (verdict.call) turn.calls.push({ id, shape: verdict.call.shape, key: relayCall?.key });
        append({ id: "tool:" + randomUUID(), role: "tool", at: Date.now(), tool: { name: verdict.name, input: verdict.summary } });
        answer(true);
      },
      (_request, decision) => {
        if (decision.kind === "deny") return declined;
        return decision.kind === "allow" && ready() ? allowed : undefined;
      },
    );
    cards.set(card, tool);
    relayCall?.signal.addEventListener("abort", cancel, { once: true });
    if (relayCall?.signal.aborted) cancel();
    changed();
    return true;
  }

  /** The announcement alone grants nothing. Hold the actual authenticated request for a one-use decision. */
  const requestCall: NonNullable<AgentIntegration["requestCall"]> = async (session, { tool: name, args, idempotencyKey }, signal) => {
    const turn = active;
    if (!matches(session) || !turn || turn.cancelling || !pipe.waiting || signal.aborted) return false;
    const { shape } = connectorCall(name, args);
    if (turn.calls.some((c) => c.shape === shape && (c.key === undefined || c.key === idempotencyKey))) return true;
    const candidates = [...tools].filter(
      ([, t]) => t.state === "announced" && t.kind === "other" && t.title === "mcp__" + SERVER + "__" + name && canonical(t.rawInput ?? {}) === canonical(args),
    );
    if (candidates.length !== 1) return false;
    const [id, tool] = candidates[0];
    tool.rawInput = args;
    const verdict = judge(tool, conversation, workspace, SERVER);
    if (verdict.action !== "ask" || verdict.call?.shape !== shape) return false;
    return new Promise<boolean>((resolve) =>
      ask(
        turn,
        tool,
        id,
        verdict,
        () => {
          tool.state = "denied";
          resolve(false);
          return true;
        },
        resolve,
        { signal, key: idempotencyKey },
      ),
    );
  };

  /** Why a message that waited may no longer be sent. */
  function withdrawn(message: Waiting) {
    const row = journal.get(message.id);
    if (!row) return;
    if (!IN_FLIGHT.includes(row.state)) return "The message was settled before " + NAME + " was free.";
    if (exchanges.get(row.exchangeId)?.state === "stopped") return "The owner stopped this exchange.";
    if (row.from.kind === "agent-session" && !access.check(row.from, row.originIntegration ?? row.from.agent).ok) return "The sender's access was revoked.";
  }

  function begin(message: Waiting) {
    tools.clear();
    const turn: Turn = { messageId: message.id, id: randomUUID(), parts: 0, declines: new Set(), calls: [] };
    active = turn;
    turnTimer = setTimeout(() => {
      note("The prompt reached its time limit, so Connector stopped it.");
      cancelTurn();
    }, options.windowMs);
    append({ id: turn.id, role: "user", at: Date.now(), text: message.text.slice(0, LONGEST_TEXT) });
    void pipe
      .call(
        "session/prompt",
        { sessionId: remoteId, prompt: [{ type: "text", text: message.text }] },
        // The turn's own clock ends it. This one only bounds a client that stops answering.
        options.windowMs + 2 * CANCEL_GRACE_MS,
      )
      .then(
        (raw) => {
          const reason = object(raw)?.stopReason;
          const ends: Record<string, string> = {
            max_tokens: "The answer reached the model's length limit.",
            max_turn_requests: "The turn reached the client's step limit.",
            refusal: "The model declined to answer.",
          };
          if (reason !== "end_turn" && reason !== "cancelled" && !(typeof reason === "string" && Object.hasOwn(ends, reason)))
            return expire("unknown-turn-end", NAME + " ended the turn in an unknown way.");
          heard(turn);
          if (reason === "cancelled" && stop?.status.state === "waiting") stop.status = { state: "stopped" };
          else if (Object.hasOwn(ends, reason as string)) note(ends[reason as string]);
        },
        (error) => {
          const code = error instanceof AcpRefusal ? error.code : undefined;
          if (!(error instanceof AcpRefusal)) return;
          if (code === AUTHENTICATION_REQUIRED) return expire("authentication-required", NAME + " asks for a sign-in. Close this session, then sign in again.");
          if (code === SESSION_MISSING) return expire("session-missing", NAME + " no longer has this session.");
          // The next messages would meet the same limit or fault, and each attempt can be charged.
          note(NAME + " could not finish this message. Connector did not send it again.");
          dropWaiting("The message before this one failed, so it was not sent.");
        },
      )
      .finally(() => {
        clearTimeout(turnTimer);
        if (stop?.status.state === "waiting") stop.status = { state: "refused", reason: "The turn finished before cancellation." };
        active = undefined;
        for (const card of [...cards.keys()]) options.requests?.settle(card);
        cards.clear();
        tools.clear();
        next();
        changed();
      });
  }

  let checking = false;
  function next(checked?: Waiting) {
    while (!active && waiting.length && live()) {
      if (checking) return;
      if (options.verifyAccount && checked !== waiting[0]) {
        const head = waiting[0];
        checking = true;
        void options.verifyAccount().then(
          () => {
            checking = false;
            if (live()) next(head);
          },
          () => {
            checking = false;
            expire("account-unverified", "The signed-in account could not be verified.");
          },
        );
        return;
      }
      const message = waiting.shift()!;
      let reason: string | undefined;
      try {
        reason = withdrawn(message) ?? message.beforePrompt?.();
      } catch {
        reason = "The message could not be checked before sending.";
      }
      if (reason) drop(message.id, reason);
      else begin(message);
    }
  }

  // Observers run inside the write transaction. Check after commit, and poll for other ledger writers.
  const unsubscribe = access.observeRevocations(() => queueMicrotask(authorized));
  const poll = setInterval(authorized, 1000);
  poll.unref();
  const close = () => expire(options.stopReason?.() ?? "launcher-stop", CLOSED);
  options.signal.addEventListener("abort", close, { once: true });
  pipe.onClosed = (cause) => {
    recordEnd(cause);
    clearInterval(poll);
    clearTimeout(turnTimer);
    unsubscribe();
    options.signal.removeEventListener("abort", close);
    dropWaiting("The session closed before this message was sent.");
    for (const card of [...cards.keys()]) options.requests?.settle(card);
    cards.clear();
    if (stop?.status.state === "waiting") stop.status = { state: "refused", reason: CLOSED };
    changed();
    options.disconnected();
  };

  const relay =
    options.relay &&
    managedRelay(options.relay.child, options.relay.dataDir, info, () => live() && !!active && !active.cancelling && pipe.waiting, dialect.relay);
  const SERVER = relay?.server.name ?? "agent_connector";
  const FULL = NAME + " already has " + MAX_WAITING + " messages waiting.";

  const pendingActive = (id: string, messageId: string) =>
    id === info.sessionId && pipe.open && (active?.messageId === messageId || waiting.some((m) => m.id === messageId));
  const delivery: Delivery = {
    maxChars: LONGEST_TEXT,
    availability: (id) =>
      !matches(id) ? { ok: false, reason: CLOSED } : waiting.length >= MAX_WAITING ? { ok: false, reason: FULL } : { ok: true, needsWake: false },
    async dispatch(id, message, { beforePrompt }) {
      if (!matches(id)) return { state: "refused", reason: CLOSED };
      const { text } = message;
      // A leading slash is a client command, some of which change settings.
      if (!text.trim() || text.length > LONGEST_TEXT || /^\s*[/@!]/.test(text) || text.includes("\0"))
        return { state: "refused", reason: "Unsupported native input." };
      if (!active && !waiting.length && !options.verifyAccount) {
        let reason: string | undefined;
        try {
          reason = beforePrompt?.();
        } catch {
          reason = "The message could not be checked before sending.";
        }
        if (reason) return { state: "refused", reason };
        begin({ id: message.id, text });
      } else if (waiting.length >= MAX_WAITING) return { state: "refused", reason: FULL };
      else {
        waiting.push({ id: message.id, text, beforePrompt });
        if (options.verifyAccount) next();
        changed();
      }
      return { state: "queued", receipt: message.id };
    },
    pendingActive,
    observe(id, { id: messageId, receipt }) {
      if (id !== info.sessionId || receipt !== messageId) return "unknown";
      if (received.has(messageId)) return "observed";
      const reason = unsent.get(messageId);
      if (reason) return { failed: reason };
      return pendingActive(id, messageId) ? "pending" : "unknown";
    },
    turnActive: (id) => (id !== info.sessionId ? false : live() ? active !== undefined : "unknown"),
  };

  const integration: AgentIntegration = {
    id: AGENT,
    name: NAME,
    ...(relay && {
      identity: relay.identity,
      ...(dialect.approveAtRelay && { requestCall }),
      tools: team ? managedTeamTools : peerTools,
      ...(team && { teamOverview: true as const }),
      // The client reports one call and makes another through its own MCP connection. Only the one the owner allowed goes out.
      refuseCall(id, { tool, args, idempotencyKey }) {
        const { shape } = connectorCall(tool, args);
        const calls = matches(id) && active && !active.cancelling ? active.calls : [];
        const call = calls.find((c) => c.shape === shape && c.key === idempotencyKey) ?? calls.find((c) => c.shape === shape && c.key === undefined);
        if (!call) return "The owner did not allow this exact call.";
        call.key = idempotencyKey;
      },
    }),
    sessions: {
      eligibility: (id): Eligibility => (matches(id) ? { ok: true, session: { ...info } } : { ok: false, reason: CLOSED }),
      // By what `eligibility` reads, which waits for nothing here: a message that waited for a long turn is still for
      // this session (src/team-recipient.ts).
      openNow: (id) => (matches(id) ? { workspace: info.workspace } : false),
      list: () => (live() ? [{ ...info }] : []),
    },
    delivery,
    workbench: {
      list: (limit, id) =>
        remoteId === undefined || limit <= 0 || (id && id !== info.sessionId)
          ? []
          : [
              {
                key: AGENT + ":" + info.sessionId,
                ...info,
                cwd: project,
                client: NAME + " ACP",
                startedAt: started,
                updatedAt: updated,
                state: !live() ? "closed" : cards.size ? "waiting" : active || (checking && waiting.length) ? "running" : "idle",
                reachable: live(),
                model: options.model,
                tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, calls: 0 },
              },
            ],
      conversation: (id, limit) =>
        remoteId !== undefined && id === info.sessionId ? transcript.slice(-Math.max(1, Math.min(100, limit))).map((item) => ({ ...item })) : null,
      footer: (s) => (s.reachable && live() ? { kind: "composer", queuesWhileWorking: true } : { kind: "offline", title: closedReason }),
    },
    replies: {
      async send(id, text, _billingId, _ownerCurrent, beforePrompt?: () => string | undefined) {
        const messageId = randomUUID();
        const result = await delivery.dispatch(id, { id: messageId, text }, { mayWake: false, beforePrompt });
        return result.state === "queued" ? { id: messageId } : { error: result.reason };
      },
      status(id, messageId) {
        if (id !== info.sessionId) return undefined;
        if (received.has(messageId)) return { id: messageId, state: "started" };
        const reason = unsent.get(messageId);
        if (reason) return { id: messageId, state: "refused", reason };
        if (active?.messageId === messageId || waiting.some((m) => m.id === messageId)) return { id: messageId, state: "waiting" };
        return undefined;
      },
    },
    interrupt: {
      availability: (id) =>
        matches(id) && ((active && pipe.waiting) || (checking && waiting.length)) ? { ok: true } : { ok: false, reason: "No active " + NAME + " turn." },
      async request(id) {
        if (matches(id) && checking && waiting.length) {
          dropWaiting("The owner stopped while checking the account.");
          stop = { id: randomUUID(), status: { state: "stopped" } };
          changed();
          return { id: stop.id };
        }
        if (!matches(id) || !active || !pipe.waiting) return { error: "No active " + NAME + " turn." };
        if (stop?.status.state !== "waiting") {
          stop = { id: randomUUID(), status: { state: "waiting" } };
          // Stop means stop. A message that was waiting must not start another turn by itself.
          dropWaiting("The owner stopped the session's turn before this message was sent.");
          cancelTurn();
        }
        return { id: stop.id };
      },
      status: (id, request) => (id === info.sessionId && stop?.id === request ? stop.status : undefined),
    },
  };

  let endDiscovery: (() => void) | undefined;
  try {
    // A client may list tools before session/new returns. No sessions or delivery during discovery.
    if (relay && options.relay?.integrations)
      endDiscovery = options.relay.integrations.enroll({ id: AGENT, identity: relay.identity, tools: integration.tools });
    const opened = await openSession(pipe, NAME, workspace, relay ? [relay.server] : [], authorized);
    const { nativeId } = opened;
    listsMode = await configure(pipe, opened, options.model, dialect.askingMode, authorized);
    if (!options.current(nativeId) || !authorized()) throw Error(CLOSED);
    remoteId = nativeId;
  } catch (error) {
    recordEnd(error instanceof SignInNeeded ? "authentication-required" : "startup-failed");
    pipe.close();
    throw error;
  } finally {
    endDiscovery?.();
  }
  return { integration, close };
}
