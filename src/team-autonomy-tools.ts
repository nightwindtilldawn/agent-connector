// The run leader's tool for what the owner allowed its run (src/team-autonomy.ts), for the review rounds it manages
// where the owner allowed that, with the arbiter's part in them (src/team-review-rounds.ts), for asking the
// project's coordinator (src/team-attention.ts), for finding and adopting work that is already under way
// (src/team-adoption.ts), and for the headless sessions it manages under the owner's worker delegation
// (src/team-headless.ts). It is in no list while no run has a policy that stands, no coordinator may be asked and no
// worker delegation stands, so a client without any of them sees exactly the tools it saw before.
import { COORDINATION_REQUEST_KINDS } from "./api-types.ts";
import type { AgentTool } from "./messaging/agent-tools.ts";
import { ADOPTION_ACTIONS, adoptionCommand, type TeamAdoption } from "./team-adoption.ts";
import { attentionCommand, type TeamAttention } from "./team-attention.ts";
import { leaderCommand, type TeamAutonomy } from "./team-autonomy.ts";
import { COORDINATION_LIMITS } from "./team-coordination.ts";
import { TEAM_RUN_TOOL } from "./team-execution.ts";
import type { TeamHandoffs } from "./team-handoffs.ts";
import { HANDOFF_ACTIONS, handoffCommand } from "./team-handoffs-command.ts";
import { type HeadlessSessions, SESSION_ACTIONS, sessionCall, sessionCommand } from "./team-headless.ts";
import { ROUNDS_LIMITS, type ReviewRounds } from "./team-review-rounds.ts";
import { ROUNDS_ACTIONS, roundsCommand } from "./team-review-rounds-command.ts";
import { callerOf } from "./working-claims-tools.ts";

export { TEAM_RUN_TOOL };

/** What the tool does beside reading a run's status: each part is there only where the engine has it. */
export interface TeamRunParts {
  rounds?: ReviewRounds;
  attention?: TeamAttention;
  adoption?: TeamAdoption;
  /** Headless sessions under a worker delegation, read at each call: the part that has them is made after this tool. */
  sessions?: () => HeadlessSessions | undefined;
  /**
   * What would stop the run if it were left to itself, as far as its leader can do something about it
   * (src/team-overnight.ts, `leadersPart`). A read of the one run the caller was just found to lead.
   */
  unattended?: (run: string) => Promise<Record<string, unknown> | null>;
  /** Handing a task to another session (src/team-handoffs.ts). Its actions are named only by an engine that carries them. */
  handoffs?: TeamHandoffs;
}

export function teamRunTool(autonomy: TeamAutonomy, { rounds, attention, adoption, sessions, unattended, handoffs }: TeamRunParts = {}): AgentTool {
  const text = { type: "string", maxLength: 128 };
  // Not built in: an engine that isn't told the behaviour is qualified shows a client the tool exactly as it was.
  const moves = handoffs?.qualified ? handoffs : undefined;
  return {
    name: TEAM_RUN_TOOL,
    description:
      "For the session that leads a team run. Name the run and your leader designation from list_tasks. Use status to read the turns used, the turns left under the owner's limit, and what the owner allowed this run until when. The limit is the most the whole run may use and never a number to reach: pace the work inside it and finish early when the work is done. Only the owner changes it, and a run at its limit wakes nobody, so say in your report when the turns left won't cover the work left. A turn limit counts deliveries and never authorizes spending. Reviewers, workers and a standby leader are named by Agent Connector under the owner's policy. " +
      "Where status says reviewRounds isn't 0, a task whose review rounds made no measurable progress that many times in a row is held for you: nobody is asked for another round of the same. rounds lists those holds and what you can do for each. resume (task, hold, how: investigated or changed-approach, reason) lets the round go on, once for a claim. arbitrate (task, hold, arbiter, reason) asks a session the owner designated as arbiter, which had no part in the task or in leading the run, to rule; `wakesArbiter` in the answer says whether it is woken for that, which costs this run a turn, or reads it only when it next has one. escalate (task, hold, reason) hands the task to the owner. " +
      "For an arbiter: arbitrations lists what you are asked to rule on, with the criteria the owner approved. rule (arbitration, findings: [{finding, ruling: upheld or dismissed, evidence}], summary) rules on each blocking finding of the disputed verdict; a dismissal needs evidence. A ruling approves nothing and changes no criterion. " +
      "Where status says `asking.canAsk`, ask-coordinator records what your workstream needs from the project's coordinator (kind: turns, order, dependency or decision; words; request: an id of your own): it changes nothing by itself, and status shows the answer. `asking.wakesCoordinator` says whether the coordinator is woken for it, which costs this run a turn, or reads it only when it next has one. Put what belongs together into one request. withdraw-request (asked) takes one of yours back." +
      (adoption
        ? " discover reads what is under way in the part of the project you lead and isn't your run's: open tasks with their claim, proposal and review, the sessions at work, and the branches, pull requests and checks recorded for them. It changes nothing. Read it before you plan more work, so nothing is started twice. Where status says `allowance.adoption`, adopt (task, revision and claim as discover gave them, request: an id of your own) brings one task that somebody holds into your run as it is: its holder, claim, proposal and reviews stay, your run's limits don't change, and the owner confirms its completion. A task that is disputed isn't adopted: it stays where it is and the owner is asked about it, once."
        : "") +
      (sessions
        ? " Where the owner delegated worker creation for a task (team_workers list names the grant and marks each choice whose adapter has headless sessions): start-session (task, revision, grant, provider, model, request) starts a headless session as a worker for that task, under that delegation and counted against its limits like any creation. resume-session (task, revision, grant, creation, request) takes the same session up again after its process exited, and counts as one start. end-session (task, revision, grant, creation, request) ends one that is idle and holds nothing. Give a request id of your own and reuse it on retry. A started session is a worker: offer it its task with team_workers assign. None of these names a reviewer, takes a turn or authorizes spending, and a choice whose adapter has no headless sessions is refused."
        : "") +
      (unattended
        ? " status also says under `unattended` what would stop the run if nobody were there, as far as you can do something about it: a reading of that moment, which allows nothing."
        : "") +
      (moves
        ? " Where status says `allowance.reassignments`, reassign (task, from: the session the task names, claim: its claim id where it holds one, to: a session of `allowance.reassignments.to`, reason, request: an id of your own) hands one of your run's tasks to another session the owner listed. Leave a task with a worker that is progressing: a handoff costs the work in hand and a new start. It is refused, and nothing changes, while its worker is in a turn, waits on something in the background or has a proposal waiting for its review, and for a session that reviewed the task or held it before. handoffs lists those made and how many are left."
        : ""),
    requiredTrust: "corroborated",
    listed: () => autonomy.offered() || !!attention?.offered() || !!sessions?.()?.delegated(),
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            ...(rounds ? ROUNDS_ACTIONS : []),
            ...(attention ? ["ask-coordinator", "withdraw-request"] : []),
            ...(adoption ? ADOPTION_ACTIONS : []),
            ...(sessions ? SESSION_ACTIONS : []),
            ...(moves ? HANDOFF_ACTIONS : []),
          ],
        },
        run: text,
        designation: text,
        task: text,
        revision: { type: "integer", minimum: 1 },
        ...(adoption && { claim: text }),
        grant: text,
        provider: text,
        model: { type: "string", maxLength: 100 },
        creation: text,
        hold: text,
        how: { type: "string", enum: ["investigated", "changed-approach"] },
        arbiter: { type: "string", maxLength: 170 },
        reason: { type: "string", maxLength: ROUNDS_LIMITS.reason },
        arbitration: text,
        findings: {
          type: "array",
          maxItems: ROUNDS_LIMITS.findings,
          items: {
            type: "object",
            properties: {
              finding: { type: "integer", minimum: 0 },
              ruling: { type: "string", enum: ["upheld", "dismissed"] },
              evidence: { type: "string", maxLength: ROUNDS_LIMITS.evidence },
            },
            required: ["finding", "ruling"],
            additionalProperties: false,
          },
        },
        summary: { type: "string", maxLength: ROUNDS_LIMITS.summary },
        kind: { type: "string", enum: [...COORDINATION_REQUEST_KINDS] },
        words: { type: "string", maxLength: COORDINATION_LIMITS.words },
        request: { type: "string", maxLength: COORDINATION_LIMITS.request },
        asked: { type: "string", maxLength: 200 },
        ...(moves && { from: { type: "string", maxLength: 170 }, to: { type: "string", maxLength: 170 }, claim: text }),
      },
      required: ["action"],
      additionalProperties: false,
    },
    async run(call) {
      const status = leaderCommand.safeParse(call.args);
      const step = rounds ? roundsCommand.safeParse(call.args) : undefined;
      const asks = attention ? attentionCommand.safeParse(call.args) : undefined;
      const adopts = adoption ? adoptionCommand.safeParse(call.args) : undefined;
      const session = sessions ? sessionCommand.safeParse(call.args) : undefined;
      const move = moves ? handoffCommand.safeParse(call.args) : undefined;
      if (!status.success && !step?.success && !asks?.success && !adopts?.success && !session?.success && !move?.success)
        return { ok: false, code: "invalid", refused: "Name the action and what it needs: for a run, the run and your leader designation." };
      const caller = callerOf(call);
      const current = caller.current;
      // The call's own grant must still stand when it is decided, as for every write that affects other sessions.
      caller.current = () => !!current?.() && (call.sessionExpiresAt?.() ?? call.grantExpiresAt) > Date.now();
      if (status.success) {
        const answer = autonomy.leader(caller, status.data);
        if (answer.ok !== true) return answer;
        // Read only once the caller was found to lead this run, and of this run alone. A reading that fails is left
        // out: the status itself is the engine's answer, and this beside it decides nothing.
        const left = unattended ? await unattended(status.data.run).catch(() => null) : null;
        return { ...answer, ...(attention && { asking: attention.of(status.data.run) }), ...(left && { unattended: left }) };
      }
      if (rounds && step?.success) return rounds.call(caller, step.data);
      if (adoption && adopts?.success) return adoption.call(caller, adopts.data);
      if (session?.success) {
        // The same path as every worker action, under the same delegation. An engine with no such part has none to ask.
        const part = sessions?.();
        if (!part) return { ok: false, code: "worker-unavailable", refused: "This engine starts no sessions for a run's leader." };
        return sessionCall(part, caller, session.data);
      }
      if (moves && move?.success) return moves.call(caller, move.data);
      return attention!.asks(caller, asks!.data!);
    },
  };
}
