// Test agents for the Team rehearsal (docs/adr/0007-team-coordination-loop.md, milestone M8).
//
// A test agent is an agent like any other to the engine: a transcript adapter the engine reads (src/agents/types.ts)
// and a messaging integration it registers (src/messaging/integration.ts), with identity, sessions, delivery and the
// owner's reply queue. Its sessions run no model. Each has a script, and a "turn" is one run of that script:
//
//   1. a message reaches the session through Delivery.dispatch or the owner's reply queue, and a turn is queued;
//   2. the scheduler starts the turn: the session writes a start mark to its own log, which the engine reads;
//   3. the script calls Agent Connector's tools through the real relay client (src/relay/relay.ts) and the agent API,
//      with a grant it bound for, exactly as a client's relay does. It never touches the engine's objects;
//   4. the session writes the end mark, and the engine reads it.
//
// Nothing here is random and nothing waits on the wall clock: turns run one at a time, in the order they were queued,
// and the same scripts give the same result every time.
import "./homes.ts";
import { AssertionError } from "node:assert";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { Agent, ConversationItem, Line, Sink, TurnMark } from "../../src/agents/types.ts";
import type { AgentIntegration, CallContext, DispatchResult, Eligibility, SessionInfo } from "../../src/messaging/integration.ts";
import { type IdentityEvidence, trustOf } from "../../src/messaging/principal.ts";
import { READINESS } from "../../src/messaging/readiness.ts";
import { LaunchRefusal, type NativeStart } from "../../src/native-start.ts";
import { RelayClient } from "../../src/relay/relay.ts";

/** The tools a test agent declares: what Claude Code's integration declares for the working state, and Team's own. */
export const TEST_AGENT_TOOLS = [
  "whoami",
  "list_sessions",
  "send_message",
  "get_replies",
  "list_tasks",
  "claim_task",
  "report_progress",
  "release_task",
  "assign_task",
  "review_task",
  "get_guidelines",
  // Team's own (docs/team.md): the engine offers it only while a project has Team on.
  "propose_plan",
  // Team autonomy's (docs/team-autonomy.md): offered only while a run has a policy that stands.
  "team_run",
  // Worker delegation's (docs/team-workers.md): offered only to the leader of a run the owner gave a delegation for.
  "team_workers",
  "team_skills",
  "team_report",
  // Session organization's (docs/session-organization.md): offered only while a project has it on.
  "organize_sessions",
  "team_overview",
  // Development coordination's (docs/development-coordination.md): offered only while a project coordinates its branches.
  "development",
] as const;

/** The environment variable a corroborated test agent's relay reads its session id from, as Claude Code's does. */
const SESSION_ENV = "TEST_AGENT_SESSION_ID";

export interface TestAgentSpec {
  id: string;
  name: string;
  /**
   * How the engine can identify its sessions. "corroborated": one relay per session, named by its environment and
   * confirmed from the agent's own table of running sessions (as Claude Code). "routing": the session is only named
   * in each call's `_meta` (as Codex).
   */
  identity: "corroborated" | "routing";
  /**
   * What its billing adapter attests for each operation. "included": the plan's included usage, with no paid
   * fallback. "unknown": nothing, so Subscription Only refuses its deliveries and replies.
   */
  billing?: "included" | "unknown";
  /**
   * Its client can run sessions with nobody at them: its integration declares the adapter contract a delegated start
   * goes through (NativeStart, src/native-start.ts) with headless sessions, and a provider-managed billing connection,
   * which that contract needs. Opening one makes a session here, and resuming one opens its client again. No process
   * is started for either.
   */
  headless?: true;
}

/** The one model a headless test agent offers, and what it calls its installation. */
export const TEST_HEADLESS = { model: "scripted-1", installation: "test-agent-1" } as const;

/** What woke a turn. A script may count and name these, and never acts on their text. */
export interface Arrival {
  id: string;
  via: "delivery" | "owner";
  text: string;
}

/** How a turn ended, in the session's own log: the endings a log can say (src/turn-records.ts). */
export type TurnEnd = NonNullable<TurnMark["ended"]>;

export interface ToolAnswer {
  /** Whether the engine ran the tool. A refusal the tool itself records is still `ok`, with the refusal in `result`. */
  ok: boolean;
  result: any;
}

export interface TurnContext {
  session: { key: string; agent: string; id: string; workspace: string };
  arrivals: readonly Arrival[];
  /** One tool call through this session's relay. */
  call(tool: string, args?: Record<string, unknown>): Promise<ToolAnswer>;
  /** Writes a file in the session's own folder. */
  write(path: string, text: string): void;
  /** Reads a file in the session's own folder, or null. A path that leaves the folder reads nothing. */
  read(path: string): string | null;
  /** Deletes a file in the session's own folder. */
  remove(path: string): void;
  /** A line of the session's own words, kept in its log only. */
  say(text: string): void;
  /** Ends the turn here with this ending. */
  end(how: TurnEnd): never;
}

export type Script = (turn: TurnContext) => Promise<void>;

/** One finished (or cut off) turn, as the harness records it. No text. */
export interface TurnTrace {
  session: string;
  turn: number;
  woken: Array<Arrival["via"]>;
  calls: Array<{ tool: string; outcome: string }>;
  /** Null when the session's process was gone before it could write an end mark. */
  ended: TurnEnd | null;
}

class EndTurn extends Error {
  readonly how: TurnEnd;
  constructor(how: TurnEnd) {
    super(`turn ended: ${how}`);
    this.how = how;
  }
}

/** Thrown inside a turn to end the session's process there: no end mark is written. */
export class AgentGone extends Error {
  constructor() {
    super("The test agent's process is gone.");
  }
}

interface Session {
  agent: string;
  id: string;
  key: string;
  title: string;
  workspace: string;
  script: Script;
  /** Whether its client is running: a closed session isn't eligible, takes no delivery and isn't opened by anything here. */
  open: boolean;
  running: boolean;
  inbox: Arrival[];
  /** Ids of the messages a turn of this session has taken: the session's own evidence that each arrived. */
  taken: Set<string>;
  turns: number;
  relay: RelayClient;
  /** What its relay tells the engine of its client's tool list (TestAgents.reporting), and whether the client listed once. */
  reports: "current" | "first-list" | "nothing";
  listed: boolean;
  log: string;
  stopAsked: boolean;
}

export interface Faults {
  /**
   * Runs when a delivery reaches a test agent, before the agent answers the engine. Return "refuse" for a definite
   * refusal or "uncertain" for an answer that can't say; throw to model the engine stopping right there. By default
   * the session takes the message.
   */
  onDispatch?: (session: string, message: { id: string }) => "take" | "refuse" | "uncertain" | undefined | Promise<"take" | "refuse" | "uncertain" | undefined>;
  /** Runs when the owner's reply from the app has reached a session, before the engine is answered. */
  onReply?: (session: string) => void;
  /** Runs as a turn begins: its start is in the session's log, and the engine hasn't read that yet. */
  onStart?: (at: { session: string; turn: number }) => void | Promise<void>;
  /** Runs before each tool call of a turn, with the calls made so far in it. Throw AgentGone to end the agent there. */
  beforeCall?: (at: { session: string; turn: number; made: number; tool: string }) => void | Promise<void>;
}

export interface TestAgentsOptions {
  /** Where each session keeps its own log, as a real agent keeps its transcripts. */
  logDir: string;
  /** The data folder of the engine the sessions' relays look for (its server.json and agent key). */
  dataDir: string;
  /** The clock every mark is written with. */
  now: () => number;
  /** Moves that clock on, so that no two marks share a time. */
  advance: (ms: number) => void;
  /** How long writing a file takes, on that clock. */
  workMs: number;
  /** Called after a session wrote to its log, so the engine reads it now instead of on its timer. */
  logged: () => void | Promise<void>;
}

/**
 * The test agents of one rehearsal: their sessions, the queue of turns and the faults a test injects. It outlives an
 * engine: the same agents meet a reopened engine, as real ones do after a restart.
 */
export class TestAgents {
  readonly faults: Faults = {};
  readonly trace: TurnTrace[] = [];
  /** What a script, or a test's own part in a turn, threw. The harness throws the first when it closes; a test that means one takes it from here. */
  readonly errors: unknown[] = [];
  private readonly options: TestAgentsOptions;
  private readonly agents = new Map<string, TestAgentSpec>();
  private readonly sessions = new Map<string, Session>();
  private readonly queue: string[] = [];
  private running = false;
  /** When the sessions' relays last reported, on the rehearsal's clock. */
  private beatAt: number | undefined;
  /** Called when a turn is queued, for a harness that runs turns as they come (the demo). */
  onQueued: (() => void) | undefined;
  /**
   * What a headless test agent's adapter did (TestAgentSpec.headless): the sessions it opened and the ones it took
   * up again, by key, in order. And the script a session it opens begins with.
   */
  readonly headless = { opened: [] as string[], resumed: [] as string[], blank: (async (turn) => void (await turn.call("list_tasks"))) as Script };
  /** Sessions whose client no longer has their conversation (forget). */
  private readonly lost = new Set<string>();

  constructor(options: TestAgentsOptions) {
    this.options = options;
    mkdirSync(options.logDir, { recursive: true });
  }

  agent(spec: TestAgentSpec): this {
    if (this.agents.has(spec.id)) throw new Error(`Test agent ${spec.id} is defined twice.`);
    this.agents.set(spec.id, spec);
    mkdirSync(join(this.options.logDir, spec.id), { recursive: true });
    return this;
  }

  /** Opens a session of a test agent in a folder, with its script. Returns its key, "<agent>:<session id>". */
  open(agent: string, id: string, options: { workspace: string; title: string; script: Script }): string {
    const spec = this.agents.get(agent);
    if (!spec) throw new Error(`No test agent ${agent}.`);
    const key = `${agent}:${id}`;
    if (this.sessions.has(key)) throw new Error(`Session ${key} is open twice.`);
    const relay =
      spec.identity === "corroborated"
        ? new RelayClient({ client: agent, sessionEnv: SESSION_ENV, bindWaitMs: 0 }, { AGENT_CONNECTOR_DATA: this.options.dataDir, [SESSION_ENV]: id })
        : new RelayClient({ client: agent, bindWaitMs: 0 }, { AGENT_CONNECTOR_DATA: this.options.dataDir });
    const log = join(this.options.logDir, agent, `${id}.jsonl`);
    // A session opened before, by a harness that has closed since, goes on from its own log: its turns are numbered on,
    // as no agent gives two turns one id, and what it took before it still has.
    const before = existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { kind: string; turn?: number; took?: string[] })
      : [];
    const session: Session = {
      agent,
      id,
      key,
      title: options.title,
      workspace: options.workspace,
      script: options.script,
      open: true,
      running: false,
      inbox: [],
      taken: new Set(before.flatMap((line) => line.took ?? [])),
      turns: Math.max(0, ...before.map((line) => line.turn ?? 0)),
      relay,
      reports: "current",
      listed: false,
      log,
      stopAsked: false,
    };
    this.sessions.set(key, session);
    this.append(session, { kind: "session", cwd: options.workspace, title: options.title });
    return key;
  }

  /** Closes a session's client. What waits in its inbox stays there; nothing here opens it again but reopen(). */
  close(key: string) {
    this.session(key).open = false;
  }

  reopen(key: string) {
    const s = this.session(key);
    s.open = true;
    if (s.inbox.length) this.enqueue(s);
  }

  /** The session's client no longer has its conversation: its headless adapter says it can't be taken up again. */
  forget(key: string) {
    this.session(key);
    this.lost.add(key);
  }

  /**
   * A headless test agent's side of the adapter contract. A start is a new session of the agent in the reviewed
   * folder, with nothing in it. A resume opens the same session's client again, and only that one: a session it
   * never had, one in another folder or one whose conversation is lost is not resumable. Each asks the caller's own
   * check as the last thing before it acts, as a real adapter does right before its client is reached.
   */
  private nativeStart(spec: TestAgentSpec): NativeStart {
    const of = (id: string, root: string) => {
      const s = this.sessions.get(`${spec.id}:${id}`);
      return s && resolve(s.workspace).toLowerCase() === resolve(root).toLowerCase() && !this.lost.has(s.key) ? s : undefined;
    };
    const begin = (root: string, name: string, check: () => void) => {
      check();
      const id = `b1a9b1a9-0000-4000-8000-${String(this.headless.opened.length + 1).padStart(12, "0")}`;
      const key = this.open(spec.id, id, { workspace: root, title: name, script: this.headless.blank });
      this.headless.opened.push(key);
      return id;
    };
    return {
      blankWorker: true,
      note: "A test agent: it starts no process.",
      unavailable: () => undefined,
      models: async () => ({ models: [{ id: TEST_HEADLESS.model, name: "Scripted" }], current: () => true, installation: TEST_HEADLESS.installation }),
      open: async (root, name, check) => begin(root, name, check),
      headless: {
        open: async (root, name, check) => begin(root, name, check),
        resumable: (id, root) => !!of(id, root),
        resume: async (id, root, check) => {
          const s = of(id, root);
          if (!s) throw new LaunchRefusal("The test agent has no such conversation.");
          check();
          this.headless.resumed.push(s.key);
          this.reopen(s.key);
        },
      },
    };
  }

  /**
   * What each open session's relay tells the engine by itself, as a connected client's does at startup and then on
   * its own timer (src/relay/relay.ts, reportReadiness): that its client listed the tools, and which list it holds.
   * A relay told that the list has changed since has its client list again, as a client that honours that notice
   * does. A closed session's relay says nothing, so what it reported goes stale. Evidence only: nothing here binds.
   * Asked at every pass of the engine's timers, it reports as often as a relay's own timer does, by the rehearsal's
   * clock, and at once for an engine that has just started (`again`).
   */
  async heartbeat(again = false) {
    const now = this.options.now();
    if (!again && this.beatAt !== undefined && now - this.beatAt < READINESS.heartbeatMs) return;
    this.beatAt = now;
    for (const s of this.sessions.values()) {
      if (!s.open || s.reports === "nothing") continue;
      if (!(await s.relay.ready("listed")).listChanged || (s.reports === "first-list" && s.listed)) continue;
      await s.relay.listTools();
      s.listed = true;
      await s.relay.ready("listed");
    }
  }

  /**
   * How a session's client keeps the engine told of its tools from now on. `current` (every session at first): it
   * lists again whenever the list changed. `first-list`: it keeps the list it first took, as a client that ignores
   * the notice of a changed list does. `nothing`: its relay reports nothing, as when it isn't connected while the
   * session stays open.
   */
  reporting(key: string, how: Session["reports"]) {
    this.session(key).reports = how;
  }

  /** Replaces a session's script, for a test that changes how it behaves part way. */
  script(key: string, script: Script) {
    this.session(key).script = script;
  }

  keys(): string[] {
    return [...this.sessions.keys()];
  }

  /** The turns waiting to run, by session key, in order. */
  queued(): readonly string[] {
    return this.queue;
  }

  /** Whether a session's own log shows that a message reached one of its turns. */
  took(key: string, message: string): boolean {
    return this.session(key).taken.has(message);
  }

  private session(key: string): Session {
    const s = this.sessions.get(key);
    if (!s) throw new Error(`No test session ${key}.`);
    return s;
  }

  private append(session: Session, line: Record<string, unknown>) {
    this.options.advance(1000);
    mkdirSync(dirname(session.log), { recursive: true });
    appendFileSync(session.log, `${JSON.stringify({ ...line, session: session.id, at: this.options.now() })}\n`);
  }

  private enqueue(session: Session) {
    if (!session.open || session.running || this.queue.includes(session.key)) return;
    this.queue.push(session.key);
    this.onQueued?.();
  }

  /**
   * Runs queued turns one at a time, in order, until none is queued. Returns how many ran. `inside`: called from
   * inside a running turn (a fault), so that two sessions are at work at once; otherwise a second call does nothing.
   * `turns`: at most this many now.
   */
  async run({ inside = false, turns = Number.POSITIVE_INFINITY }: { inside?: boolean; turns?: number } = {}): Promise<number> {
    if (this.running !== inside) return 0;
    this.running = true;
    let ran = 0;
    try {
      while (ran < turns && this.queue.length) {
        const key = this.queue.shift()!;
        const session = this.session(key);
        if (!session.open || !session.inbox.length) continue;
        await this.turn(session);
        ran++;
      }
    } finally {
      this.running = inside;
    }
    return ran;
  }

  private async turn(session: Session) {
    const arrivals = session.inbox.splice(0);
    const turn = ++session.turns;
    const trace: TurnTrace = { session: session.key, turn, woken: arrivals.map((a) => a.via), calls: [], ended: null };
    this.trace.push(trace);
    session.running = true;
    session.stopAsked = false;
    // The start mark names what it took: the session's own record that each message arrived.
    // What the owner wrote stands in it too, as a client's log holds what its user typed.
    const heard = arrivals.filter((a) => a.via === "owner").map((a) => a.text);
    this.append(session, { kind: "turn", phase: "start", turn, took: arrivals.map((a) => a.id), woken: arrivals.map((a) => a.via), heard });
    for (const a of arrivals) session.taken.add(a.id);
    let gone = false;
    let ended: TurnEnd = "finished";
    try {
      await this.faults.onStart?.({ session: session.key, turn });
      await this.options.logged();
      const context: TurnContext = {
        session: { key: session.key, agent: session.agent, id: session.id, workspace: session.workspace },
        arrivals,
        call: async (tool, args = {}) => {
          if (session.stopAsked) throw new EndTurn("stopped");
          await this.faults.beforeCall?.({ session: session.key, turn, made: trace.calls.length, tool });
          const spec = this.agents.get(session.agent)!;
          const answer = await session.relay.call(tool, args, spec.identity === "routing" ? { threadId: session.id } : undefined);
          const outcome = outcomeOf(answer);
          trace.calls.push({ tool, outcome });
          this.append(session, { kind: "call", turn, tool, outcome });
          return answer;
        },
        write: (path, text) => {
          const file = inside(session.workspace, path);
          if (!file) throw new Error(`${path} is outside the session's folder.`);
          this.options.advance(this.options.workMs);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, text);
        },
        read: (path) => {
          const file = inside(session.workspace, path);
          return file && existsSync(file) ? readFileSync(file, "utf8") : null;
        },
        remove: (path) => {
          const file = inside(session.workspace, path);
          if (!file) throw new Error(`${path} is outside the session's folder.`);
          rmSync(file);
        },
        say: (text) => this.append(session, { kind: "say", turn, text }),
        end: (how) => {
          throw new EndTurn(how);
        },
      };
      await session.script(context);
    } catch (error) {
      if (error instanceof AgentGone) gone = true;
      else if (error instanceof EndTurn) ended = error.how;
      else {
        // A script that threw: the agent's own error, recorded as one. The harness throws it when it closes.
        ended = "error";
        this.errors.push(error);
        trace.calls.push({ tool: "(script)", outcome: `threw: ${(error as Error).message}` });
      }
    }
    session.running = false;
    if (gone) {
      // Its process ended mid-turn: no end mark, and the session is closed.
      session.open = false;
      return;
    }
    trace.ended = ended;
    this.append(session, { kind: "turn", phase: "end", turn, ended });
    await this.options.logged();
    // A message that arrived while the turn ran starts the next one.
    if (session.inbox.length) this.enqueue(session);
  }

  // ---- what the engine is given ----

  /** The transcript adapters, for the engine that reads agents' logs. */
  transcriptAgents(): Agent[] {
    return [...this.agents.values()].map((spec): Agent => {
      const dir = join(this.options.logDir, spec.id);
      return {
        id: spec.id,
        name: spec.name,
        discover: () =>
          existsSync(dir)
            ? readdirSync(dir)
                .filter((f) => f.endsWith(".jsonl"))
                .map((f) => join(dir, f))
            : [],
        parseLine(value: any, line: Line, sink: Sink) {
          if (typeof value?.session !== "string") return;
          const at = typeof value.at === "number" ? value.at : undefined;
          if (value.kind === "session")
            sink.session({ sessionId: value.session, file: line.path, cwd: value.cwd, at, title: { text: String(value.title), rank: 0 }, parent: "none" });
          else sink.session({ sessionId: value.session, at });
          if (value.kind === "turn" && (value.phase === "start" || value.phase === "end"))
            sink.turn?.({
              sessionId: value.session,
              phase: value.phase,
              at,
              // As Codex, whose log names each turn. The other's turns are told apart by time, as Claude Code's.
              ...(spec.identity === "routing" && { turn: String(value.turn) }),
              ...(value.phase === "end" && { ended: value.ended }),
            });
        },
        items(value: any, offset: number): ConversationItem[] {
          const id = `${value?.session}:${offset}`;
          if (value?.kind === "turn" && value.phase === "start") {
            const heard = (value.heard ?? []) as string[];
            const other = (value.woken as string[]).filter((via) => via !== "owner" || !heard.length);
            // Agent Connector's own message reaches a conversation under its heading, which says that nobody typed it.
            return [...(other.length || !heard.length ? [`[Agent Connector · test agent] Woken by ${other.join(", ") || "nothing"}.`] : []), ...heard].map(
              (text, i) => ({ id: i ? `${id}:${i}` : id, role: "user" as const, at: value.at, text }),
            );
          }
          if (value?.kind === "call") return [{ id, role: "tool", at: value.at, tool: { name: String(value.tool), input: String(value.outcome) } }];
          if (value?.kind === "say") return [{ id, role: "assistant", at: value.at, text: String(value.text) }];
          return [];
        },
      };
    });
  }

  /** The messaging integrations, for the engine's registry. New objects each time: a reopened engine registers them again. */
  integrations(): AgentIntegration[] {
    return [...this.agents.values()].map((spec) => this.integration(spec));
  }

  private integration(spec: TestAgentSpec): AgentIntegration {
    const mine = (id: string) => {
      const s = this.sessions.get(`${spec.id}:${id}`);
      return s?.open ? s : undefined;
    };
    const info = (s: Session): SessionInfo => ({ agent: spec.id, sessionId: s.id, title: s.title, workspace: s.workspace });
    const eligibility = (id: string): Eligibility => {
      const s = this.sessions.get(`${spec.id}:${id}`);
      if (!s) return { ok: false, reason: `No such ${spec.name} session.` };
      if (!s.open) return { ok: false, reason: `That ${spec.name} session isn't open.` };
      return { ok: true, session: info(s) };
    };
    /** The session a call names: by its relay's environment, or only by the call's own `_meta`. */
    const named = (context: CallContext) => (spec.identity === "corroborated" ? context.envSessionId : context.meta?.threadId);
    const arrive = (s: Session, arrival: Arrival) => {
      s.inbox.push(arrival);
      this.enqueue(s);
    };
    return {
      id: spec.id,
      name: spec.name,
      tools: TEST_AGENT_TOOLS,
      teamOverview: true,
      billing: {
        note: "A test agent: it runs a script and makes no request to any provider.",
        ...(spec.headless && { providerManaged: true as const }),
        verify: () => (spec.billing === "unknown" ? { source: "unknown" } : { source: "subscription", paidFallback: false }),
      },
      ...(spec.headless && { workbench: { nativeStart: this.nativeStart(spec) } }),
      identity: {
        resolve: async (context) => {
          const id = named(context);
          if (typeof id !== "string") return { ok: false, reason: `The call didn't say which ${spec.name} session it came from.` };
          const eligible = eligibility(id);
          if (!eligible.ok) return eligible;
          const evidence: IdentityEvidence[] =
            spec.identity === "corroborated"
              ? [
                  { kind: "client-asserted", source: `env:${SESSION_ENV}` },
                  // The agent's own table of running sessions names this one: the test stand-in for a process tree.
                  { kind: "runtime-corroborated", source: "test-agent:running-sessions" },
                ]
              : [{ kind: "client-asserted", source: "mcp:_meta.threadId" }];
          return {
            ok: true,
            principal: { kind: "agent-session", agent: spec.id, sessionId: id, workspace: eligible.session.workspace, evidence, trust: trustOf(evidence) },
          };
        },
        stillMatches: (principal, _anchor, context) => named(context) === principal.sessionId && !!mine(principal.sessionId),
        grantContextKey: (context) => (spec.identity === "corroborated" ? "session" : `thread:${String(context.meta?.threadId ?? "none")}`),
      },
      sessions: {
        eligibility,
        // The same answer without waiting, as Codex's source and Claude Code's give: a closed client is closed.
        openNow: (id) => {
          const e = eligibility(id);
          return e.ok ? { workspace: e.session.workspace } : false;
        },
        list: () => [...this.sessions.values()].filter((s) => s.agent === spec.id && s.open).map(info),
      },
      delivery: {
        availability: (id) => (mine(id) ? { ok: true, needsWake: false } : { ok: false, reason: `That ${spec.name} session isn't open.` }),
        dispatch: async (id, message): Promise<DispatchResult> => {
          const s = mine(id);
          if (!s) return { state: "refused", reason: `That ${spec.name} session isn't open.` };
          const fault = await (async () => this.faults.onDispatch?.(s.key, { id: message.id }))().catch((error: unknown) => {
            // A test's own check that failed here is no model of an engine that stops.
            if (error instanceof AssertionError) this.errors.push(error);
            throw error;
          });
          if (fault === "refuse") return { state: "refused", reason: "The test agent refused this delivery." };
          if (fault === "uncertain") return { state: "uncertain", reason: "The test agent couldn't say whether this arrived." };
          arrive(s, { id: message.id, via: "delivery", text: message.text });
          return { state: "queued", receipt: message.id };
        },
        // From the session's own log of what its turns took and its own inbox, never from the engine's records. Of a
        // message in neither it can't say, as a real client can't.
        observe: (id, message) => {
          const s = this.sessions.get(`${spec.id}:${id}`);
          if (s?.taken.has(message.id)) return "observed";
          return s?.inbox.some((a) => a.id === message.id) ? "pending" : "unknown";
        },
        turnActive: (id) => this.sessions.get(`${spec.id}:${id}`)?.running ?? "unknown",
      },
      replies: {
        send: (id, text) => {
          const s = mine(id);
          if (!s) return { error: `That ${spec.name} session isn't open.` };
          // A name no message of this session's had, also before the engine or the harness was opened again.
          let n = s.taken.size + s.inbox.length + 1;
          while (s.taken.has(`reply-${s.id}-${n}`)) n++;
          const reply = `reply-${s.id}-${n}`;
          arrive(s, { id: reply, via: "owner", text });
          this.faults.onReply?.(s.key);
          return { id: reply };
        },
        status: (id, reply) => {
          const s = this.sessions.get(`${spec.id}:${id}`);
          if (!s) return undefined;
          if (s.taken.has(reply)) return { id: reply, state: "started" };
          return s.inbox.some((a) => a.id === reply) ? { id: reply, state: "waiting" } : undefined;
        },
        checkedIn: () => new Set([...this.sessions.values()].filter((s) => s.agent === spec.id && s.open).map((s) => s.id)),
        canQueue: () => true,
      },
      // A closed session's process is gone: a turn it left open in its log was cut off.
      turnEvidence: (id) => {
        const s = this.sessions.get(`${spec.id}:${id}`);
        return !s ? "unknown" : !s.open ? "gone" : s.running ? "busy" : "idle";
      },
      interrupt: {
        availability: (id) => (this.sessions.get(`${spec.id}:${id}`)?.running ? { ok: true } : { ok: false, reason: "That session isn't in a turn." }),
        request: async (id) => {
          const s = this.sessions.get(`${spec.id}:${id}`);
          if (!s?.running) return { error: "That session isn't in a turn." };
          s.stopAsked = true;
          return { id: `stop-${s.id}-${s.turns}` };
        },
        status: (id, stop) => {
          const s = this.sessions.get(`${spec.id}:${id}`);
          return s && stop === `stop-${s.id}-${s.turns}` ? { state: s.running ? "waiting" : "stopped" } : undefined;
        },
      },
    };
  }
}

/** The folder-bound path of a file a session names, or null when it would leave the folder. */
function inside(folder: string, path: string): string | null {
  const root = resolve(folder);
  const file = resolve(root, path);
  return file === root || file.startsWith(root + sep) ? file : null;
}

/** One word or two for a tool's answer, for traces: never the answer's text. */
export function outcomeOf(answer: ToolAnswer): string {
  if (!answer.ok) return `refused: ${String(answer.result).slice(0, 80)}`;
  const r = answer.result;
  if (r && typeof r === "object") {
    if (r.ok === false) return `not-applied: ${String(r.code ?? r.refused ?? "refused")}`;
    if (typeof r.state === "string") return r.state;
    if (r.ok === true) return "ok";
  }
  return "answered";
}
