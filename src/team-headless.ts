// Headless sessions a run's leader manages (docs/team-headless-sessions.md): what it asks through `team_run`, turned
// into the worker action it is. Nothing here starts anything, and nothing here is a second way to make a session: a
// start, a resume and an end all go through TeamWorkers.act (src/team-workers.ts), under the owner's delegation for
// the task, its bounds, its reviewed choices, its receipts and its rules after a restart. An adapter that declares no
// headless sessions (NativeStart.headless, src/native-start.ts) is refused there, and the refusal says so.
import { z } from "zod";
import type { ReviewerRound, SessionAction } from "./team-worker-api.ts";
import type { AgentCaller } from "./working-claims.ts";

/** What the rest of the engine asks of headless sessions under a run's worker delegation. TeamWorkers is it. */
export interface HeadlessSessions {
  /** Whether any worker delegation stands now: the leader's tool is offered for these requests only then. */
  delegated(): boolean;
  act(caller: AgentCaller, action: SessionAction): Promise<{ ok: boolean; code?: string }>;
  /**
   * Takes the headless session of a task's named reviewer up again for another round, where the task's delegation
   * allows it. `still`: the asker's own reading of why, asked inside the write that decides and again right before
   * the client is reached.
   */
  reviewerRound(at: { run: string; task: string; session: string; proposal: string }, still: () => boolean): Promise<ReviewerRound>;
}

export const SESSION_ACTIONS = ["start-session", "resume-session", "end-session"] as const;

const key = z.string().min(1).max(128);
// The task as `list_tasks` names it and the grant as `team_workers list` names it: the same words a worker action takes.
const named = { run: key, designation: key, task: key, revision: z.number().int().positive(), grant: key, request: key };
export const sessionCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("start-session"), ...named, provider: key, model: z.string().min(1).max(100) }),
  z.strictObject({ action: z.literal("resume-session"), ...named, creation: key }),
  z.strictObject({ action: z.literal("end-session"), ...named, creation: key }),
]);
export type SessionCommand = z.infer<typeof sessionCommand>;

/** Why a request was refused, in words a leader can act on. A code that isn't here keeps the worker tool's own answer. */
const REFUSED: Record<string, string> = {
  "headless-unsupported":
    "This choice's adapter declares no headless sessions, so none is started on it. Name another of the grant's choices that team_workers list marks headless, or create an ordinary worker with team_workers.",
  "not-headless": "That creation is no headless session. Retire an ordinary worker with team_workers.",
  "session-ended": "That session was ended or released, and an ended session is not taken up again. Start another under the delegation.",
  "session-held":
    "A start or a resume of that session is held as uncertain until the owner has looked at it in Team. Until then it is not taken up again and not ended.",
  "session-resuming": "That session is being taken up now by another request. Wait for that one's answer, then ask again with a new request id.",
  "session-gone": "Its client no longer has that conversation, so it can't be taken up again. End it, and start another under the delegation.",
  "session-open": "That session is there now. Nothing is resumed.",
  "worker-limit": "The delegation's limit is reached: every start and every resume counts against its total. Ask the owner with team_workers help.",
  "resource-limit": "Too many sessions are starting or at work now. Ask again later with the same request id.",
  "grant-expired": "The owner's delegation for this task has ended, or is not the one named. Ask the owner with team_workers help.",
  "grant-inactive": "The delegation stands, and its choices have not been compared again since the engine restarted. Call team_workers list, then ask again.",
  "choice-unavailable": "That choice can't start now. team_workers list says which of the grant's choices can.",
  "model-not-permitted": "The delegation doesn't name that provider and model.",
  "model-differs": "A worker of this run ran another model on that choice than the owner approved. Nothing more is started on it.",
  "model-not-accepted": "That choice's model is confirmed only after a first turn, and the owner's acceptance for it doesn't stand.",
  "request-reused": "That request id was used for something else. Use a new one for a new request, and the same one only to ask for the same thing again.",
  "missing-request": "Give a request id of your own, and reuse it when you ask for the same thing again.",
  "worker-available": "The task's named worker is available, so nothing is started in its place.",
  "worker-busy": "The session is in a turn, or holds a claim, an offer or a review. Withdraw or finish that first.",
};

/** One of a leader's three requests, as the worker action it is, and the answer with why it was refused. */
export async function sessionCall(sessions: HeadlessSessions, caller: AgentCaller, c: SessionCommand) {
  const scope = { run: c.run, task: c.task, revision: c.revision, designation: c.designation, grant: c.grant, request: c.request };
  const asked: SessionAction =
    c.action === "start-session"
      ? { ...scope, action: "create", provider: c.provider, model: c.model, headless: true }
      : c.action === "resume-session"
        ? { ...scope, action: "create", resumes: c.creation }
        : { ...scope, action: "retire", creation: c.creation, headless: true };
  const answer = await sessions.act(caller, asked);
  const refused = answer.ok === false && typeof answer.code === "string" ? REFUSED[answer.code] : undefined;
  return refused ? { ...answer, refused } : answer;
}
