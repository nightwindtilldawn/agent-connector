// Three of the owner's 36 scenarios (test/team/scenarios.ts), on a real engine: a reply that arrives while the one it
// is for is in another turn (13), a reply that has arrived while the one it is for goes on waiting (14), and a session
// whose context ran out (20).
import "./homes.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { TRANSCRIPT_AGENTS } from "../../src/agents/index.ts";
import type { Agent, TurnMark } from "../../src/agents/types.ts";
import type { Script } from "./agents.ts";
import { once } from "./checks.ts";
import { type Harness, rehearse } from "./harness.ts";
import { measured } from "./scenarios-evidence.ts";
import { leader, worker } from "./scripts.ts";
import { night } from "./streams.ts";
import { finish, GOAL, goalToPlan, problems, setUpTeam, shown, sideBySide, type Team } from "./team.ts";

/** Every message of these two sessions, as the journal has it. */
const between = (h: Harness, from: string, to: string) =>
  h.parts.db
    .prepare(
      "SELECT id, state, reply_to FROM agent_messages WHERE from_agent || ':' || from_session = ? AND to_agent || ':' || to_session = ? ORDER BY created_at",
    )
    .all(from, to) as Array<{ id: string; state: string; reply_to: string | null }>;
/** The turns of a session: what started each, and how it ended. */
const turnsOf = (h: Harness, session: string) => h.agents.trace.filter((t) => t.session === session);
/** The run's end, whatever has to pass until then. */
const ended = (h: Harness, team: Team) => async () => (await shown(h, team)).run.state === "ended";

test("Scenario 13: the leader's answer arrives while its worker is in another task's turn: it waits for that turn to end, starts the next one once, and both tasks finish", () =>
  rehearse(async (h) => {
    // The worker is blocked on x until its leader answers, and leaves x alone until then. Its turn for y only starts a
    // test run.
    const ANSWER = "It is the one your task names.";
    const plan = (_: string, s: { worker: string; reviewer: string }) => sideBySide(GOAL, s.reviewer, { x: s.worker, y: s.worker });
    const team = await setUpTeam(h, { firstContactApproval: false, plan });
    const works = worker({ asksFirst: ["x"], runsTests: { y: 20 } });
    h.agents.script(team.worker, (turn) =>
      works({
        ...turn,
        call: async (tool, args) => {
          const answer = await turn.call(tool, args);
          if (tool === "list_tasks" && !turn.arrivals.some((a) => a.text.includes(ANSWER)))
            answer.result.tasks = (answer.result.tasks as any[]).filter((t) => t.claim?.progress !== "blocked");
          return answer;
        },
      }),
    );
    h.agents.script(team.leader, leader({ plan: (goal) => plan(goal, team), answer: ANSWER }));
    const { card } = await goalToPlan(h, team);
    // Its client refuses what the engine sends it until the worker is at work on y, so the answer can't come sooner.
    let busy = false;
    h.agents.faults.onDispatch = (to) => (to === team.leader && !busy ? "refuse" : "take");
    const during: Array<{ state: string; turns: number }> = [];
    const answered = once(h, { session: team.worker, turn: 2, tool: "report_progress" }, async () => {
      busy = true;
      // Both work in one folder, where the engine starts nobody beside a turn for half an hour. After that it does.
      for (let i = 0; i < 40 && !during.length; i++) {
        h.advance(61_000);
        await h.tick();
        await h.agents.run({ inside: true });
        await h.tick();
        for (const { state } of between(h, team.leader, team.worker)) during.push({ state, turns: turnsOf(h, team.worker).length });
      }
    });
    await h.owner.approvePlan(card.plan);
    await night(h, 120, ended(h, team));
    assert.equal(answered(), true);
    // While the turn for y went on: one answer, handed to its client and not read yet, and no turn begun for it.
    assert.deepEqual(during, [{ state: "queued", turns: 2 }]);
    // The next turn took it, and did x in it.
    const turns = turnsOf(h, team.worker);
    assert.deepEqual(turns[1].woken, ["delivery"]);
    assert.deepEqual(turns[2].woken, ["delivery"]);
    assert.ok(turns[2].calls.filter((c) => c.tool === "report_progress").length >= 2, "it goes on with x in that turn");
    const messages = between(h, team.leader, team.worker);
    assert.deepEqual(
      messages.map((m) => m.state),
      ["observed"],
      "it was sent once, and nothing was sent again",
    );
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    measured("The answer", { whileTheWorkerWasBusy: during[0].state, afterwards: messages[0].state, sent: messages.length, workerTurns: turns.length });
  }));

// A worker that asks with reply_delivery "pull" is told to collect the answer itself. This one never does: it says it
// is blocked and ends its turn, with the answer already there.
test("Scenario 14: the answer is there before its worker says it is blocked, and the worker never collects it: the engine delivers it once as the turn ends, and the work goes on", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, {
      firstContactApproval: false,
      plan: (goal, s) => sideBySide(goal, s.reviewer, { x: s.worker }),
    });
    const works = worker();
    let question = "";
    const asks: Script = async (turn) => {
      if (question) return works(turn);
      const { result } = await turn.call("list_tasks");
      const { id, offer } = (result.tasks as any[]).find((t) => t.offer);
      const { claim } = (await turn.call("claim_task", { task: id, offer: offer.id })).result;
      const sent = await turn.call("send_message", { to: team.leader, text: "Which file is it?", require_reply: true, reply_delivery: "pull" });
      question = sent.result.id;
      assert.ok(question, JSON.stringify(sent.result));
      await turn.call("whoami");
      await turn.call("report_progress", { claim, progress: "blocked", blocker: "Which file is it?" });
    };
    h.agents.script(team.worker, asks);
    const leads = leader({ plan: (goal) => sideBySide(goal, team.reviewer, { x: team.worker }) });
    h.agents.script(team.leader, async (turn) => {
      await leads(turn);
      // It answers the question it was woken by, once.
      if (question && !between(h, team.leader, team.worker).length) await turn.call("send_message", { reply_to: question, text: "The one your task names." });
    });
    const { card } = await goalToPlan(h, team);
    let there: ReturnType<typeof between> = [];
    const answered = once(h, { session: team.worker, turn: 1, tool: "whoami" }, async () => {
      await h.tick();
      await h.agents.run({ inside: true });
      await h.tick();
      there = between(h, team.leader, team.worker);
    });
    await h.owner.approvePlan(card.plan);
    await night(h, 120, ended(h, team));
    assert.equal(answered(), true);
    assert.deepEqual(
      there.map((m) => [m.state, m.reply_to]),
      [["retrievable", question]],
      "it waits to be collected, and is not pushed into the turn",
    );
    const messages = between(h, team.leader, team.worker);
    assert.deepEqual(
      messages.map((m) => [m.id, m.state]),
      [[there[0].id, "observed"]],
      "delivered once, by the engine",
    );
    assert.equal(turnsOf(h, team.worker)[1].woken[0], "delivery", "the turn after it begins with it");
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    measured("The answer", { beforeItsWorkerEndedItsTurn: there[0].state, afterwards: messages[0].state, sent: messages.length });
  }));

// ---- 20: context exhaustion ----

const T = Date.UTC(2026, 11, 20, 12);
const iso = new Date(T).toISOString();
/** The turn marks an adapter reads from these lines of a session's log. */
function marks(agent: Agent, lines: object[], path: string): Array<[string, string | undefined]> {
  const out: TurnMark[] = [];
  const sink = new Proxy({ turn: (m: TurnMark) => out.push(m) } as any, { get: (target, key) => target[key] ?? (() => {}) });
  const state = {};
  for (const [offset, v] of lines.entries()) agent.parseLine(v, { path, offset, state } as any, sink);
  return out.map((m) => [m.phase, m.ended]);
}
const agentOf = (id: string) => TRANSCRIPT_AGENTS.find((a) => a.id === id)!;

/**
 * What the engine can know of a context that ran out, by each client's own log (docs/team-rehearsal.md). `error`: the
 * turn failed, and nothing says at what. `undefined`: the turn ended, and nothing says how. In no log is it told apart
 * from any other failure. The lines follow the shapes that each adapter documents: none was taken from a real session
 * whose context ran out.
 */
const RAN_OUT: Record<string, { path: string; lines: object[]; ends: string | undefined }> = {
  claude: {
    path: join("projects", "p", "c1.jsonl"),
    lines: [
      {
        type: "assistant",
        sessionId: "c1",
        timestamp: iso,
        isApiErrorMessage: true,
        error: "invalid_request",
        apiErrorStatus: 400,
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Prompt is too long" }], usage: {} },
      },
    ],
    ends: "error",
  },
  codex: {
    path: join("sessions", "rollout-x.jsonl"),
    lines: [
      { timestamp: iso, type: "session_meta", payload: { id: "thread-x", timestamp: iso, cwd: "C:\\work" } },
      {
        timestamp: iso,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "t1", error: { codex_error_info: "context_window_exceeded", message: "x" } },
      },
    ],
    ends: "error",
  },
  grok: {
    path: join("sessions", "ws", "g1", "updates.jsonl"),
    lines: [
      {
        method: "_x.ai/session/update",
        params: { sessionId: "g1", update: { sessionUpdate: "turn_completed", stop_reason: "max_tokens" }, _meta: { agentTimestampMs: T } },
      },
    ],
    ends: undefined,
  },
  deepseek: {
    path: join("sessions", "ws", "d1", "session.v4.jsonl"),
    lines: [
      { type: "session", version: 4, id: "d1", cwd: "C:\\work", createdAt: T },
      { type: "turn/end", seq: 2, time: T + 5, data: { turn: 1, reason: { kind: "context-limit" } } },
    ],
    ends: undefined,
  },
};
for (const [id, { path, lines, ends }] of Object.entries(RAN_OUT))
  test(`Scenario 20: a turn of ${id}'s that its context limit ended is read as over, ${ends ? "as an error like any other" : "with nothing said of how"}`, () => {
    const read = marks(agentOf(id), lines, path);
    assert.deepEqual(read, [["end", ends]]);
    measured("The mark the engine reads", read);
  });

test("Scenario 20: a compaction is no turn's start and no turn's end, where a client writes one down", () => {
  // Claude Code goes on after one in the same turn, with the summary as a line that looks like a prompt.
  const user = (content: string, extra: object = {}) => ({ type: "user", sessionId: "c1", timestamp: iso, message: { role: "user", content }, ...extra });
  const claude = marks(
    agentOf("claude"),
    [
      user("do the thing"),
      { type: "system", subtype: "compact_boundary", sessionId: "c1", timestamp: iso, compactMetadata: { trigger: "auto", preTokens: 1 } },
      user("This session is being continued from a previous conversation.", { isCompactSummary: true }),
      { type: "system", subtype: "turn_duration", sessionId: "c1", timestamp: iso, durationMs: 900 },
    ],
    RAN_OUT.claude.path,
  );
  const event = (payload: object) => ({ timestamp: iso, type: "event_msg", payload });
  const codex = marks(
    agentOf("codex"),
    [
      RAN_OUT.codex.lines[0],
      event({ type: "task_started", turn_id: "t1" }),
      { timestamp: iso, type: "compacted", payload: { message: "x" } },
      event({ type: "context_compacted" }),
      event({ type: "task_complete", turn_id: "t1" }),
    ],
    RAN_OUT.codex.path,
  );
  for (const read of [claude, codex])
    assert.deepEqual(read, [
      ["start", undefined],
      ["end", "finished"],
    ]);
  measured("The marks the engine reads", { claude, codex });
});

test("Scenario 20: a worker whose turn ends in such an error keeps its claim, its checkpoint and its place in the run, is asked again, and finishes", () =>
  rehearse(async (h) => {
    const team = await setUpTeam(h, { worker: { sloppyFirst: [] } });
    const works = worker();
    const CHECKPOINT = "Read the task's files. Next: write the work file.";
    let claim = "";
    let found: any = null;
    h.agents.script(team.worker, async (turn) => {
      const { result } = await turn.call("list_tasks");
      if (claim) {
        // What it finds of its own when it is asked again: it kept nothing else.
        found ??= (result.tasks as any[]).find((t) => t.claim?.id === claim)?.claim;
        return works(turn);
      }
      const { id, offer } = (result.tasks as any[]).find((t) => t.offer);
      claim = (await turn.call("claim_task", { task: id, offer: offer.id })).result.claim;
      await turn.call("report_progress", { claim, progress: "in_progress", note: CHECKPOINT });
      turn.end("error");
    });
    const { card } = await goalToPlan(h, team);
    await h.owner.approvePlan(card.plan);
    for (let i = 0; i < 20 && !claim; i++) if (!(await h.agents.run({ turns: 1 }))) await h.tick();
    const { db } = h.parts;
    const last = db.prepare("SELECT ended FROM turn_records WHERE session = ? ORDER BY id LIMIT 1").get(team.worker) as { ended: string };
    assert.equal(last.ended, "error");
    const a = (await shown(h, team)).work("a");
    assert.deepEqual([a.status, a.claim?.id, a.claim?.session, a.claim?.state, a.listed], ["open", claim, team.worker, "active", null]);
    const notes = () => (db.prepare("SELECT text FROM work_claim_notes WHERE claim = ? ORDER BY seq").all(claim) as Array<{ text: string }>).map((n) => n.text);
    assert.deepEqual(notes(), [CHECKPOINT]);

    await night(h, 180, ended(h, team));
    // Its next turn finds the claim. Its own words on it are on record, for its leader and for whoever takes the task
    // over, and list_tasks doesn't show them to the session that wrote them.
    assert.deepEqual([found?.id, found?.progress], [claim, "in_progress"]);
    assert.equal(notes()[0], CHECKPOINT);
    const claims = db.prepare("SELECT id, session, state FROM work_claims ORDER BY acquired_at").all() as any[];
    assert.deepEqual([claims[0].id, claims[0].session, claims[0].state], [claim, team.worker, "completed"], "the same claim completed the task");
    assert.equal(claims.length, 3, "one claim a task: nothing was offered anew");
    const end = await finish(h, team.project);
    assert.deepEqual(problems(end), []);
    measured(
      "How the worker's turns ended, in order",
      turnsOf(h, team.worker).map((t) => t.ended),
    );
  }));
