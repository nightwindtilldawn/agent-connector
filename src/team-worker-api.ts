import { z } from "zod";
const key = z.string().min(1).max(128);
const revision = z.number().int().positive();
const session = z.string().regex(/^[\w-]{1,40}:[\w-]{1,128}$/);
const model = z.string().min(1).max(100);
const common = { run: key, task: key, revision, designation: key };
/**
 * How long a delegation lasts, in minutes. Up to `short` by itself. Longer, up to `window`, only for the time of the
 * policy the owner wrote for the run (docs/team-autonomy.md): it ends when that policy does.
 */
export const WORKER_MINUTES = { short: 60, window: 24 * 60 } as const;
const policy = z.strictObject({
  action: z.literal("grant"),
  ...common,
  binding: key,
  replace: session.nullable(),
  reuse: z.array(session).max(12),
  // `unverifiedModel`: the owner's acceptance, for this choice, of a client that can't confirm its model (src/native-start.ts).
  choices: z.array(z.strictObject({ token: key, id: key, model, review: key.optional(), unverifiedModel: z.literal(true).optional() })).max(6),
  minutes: z.number().int().min(1).max(WORKER_MINUTES.window),
  simultaneous: z.number().int().min(1).max(4),
  total: z.number().int().min(1).max(12),
  // The owner's word that whoever the run's own policy makes its leader may go on with it (docs/team-workers.md, "When the leader changes").
  continues: z.literal(true).optional(),
});
const owner = z.discriminatedUnion("action", [
  policy,
  z.strictObject({ action: z.literal("view"), run: key }),
  z.strictObject({ action: z.literal("revoke"), run: key, grant: key }),
  // The owner's acceptance for one run of choices whose model is confirmed only after a first turn, and its withdrawal.
  z.strictObject({
    action: z.enum(["accept-models", "withdraw-models"]),
    run: key,
    choices: z
      .array(z.strictObject({ id: key, model }))
      .min(1)
      .max(6),
  }),
  z.strictObject({ action: z.literal("resolve"), run: key, id: key }),
]);
export const command = z.strictObject({
  ...common,
  action: z.enum(["list", "help", "request-review", "create", "assign", "cancel", "retire"]),
  request: key.optional(),
  grant: key.optional(),
  provider: key.optional(),
  model: model.optional(),
  worker: session.optional(),
  creation: key.optional(),
  reason: z.string().trim().min(1).max(240).optional(),
});
export type WorkerAction = z.infer<typeof command>;
/**
 * What a request for a headless session adds to a worker action (docs/team-headless-sessions.md). It is no part of
 * `team_workers`' own input: a leader asks through `team_run` (src/team-headless.ts), and the request goes the way of
 * every worker action, under the same grant, bounds and receipts. `headless`: the creation is a headless session, or
 * the retirement ends one. `resumes`: no new session, the same one taken up again, named by its creation.
 */
export type SessionAction = WorkerAction & { headless?: true; resumes?: string };
/**
 * What came of asking for a reviewer's headless session to be taken up again for another round. `off`: the task never
 * had a delegation in this run, so nothing here applies and nothing is recorded. `changed`: what was read is no
 * longer so, and nothing was done. `not-resumed`: one fixed word for why, as the run's history has it.
 */
export type ReviewerRound = { outcome: "off" | "changed" | "resumed" } | { outcome: "not-resumed"; reason: string };
/**
 * What a handoff of a run under its own policy asks of its worker delegations (TeamAutonomy.failover), both inside the
 * transaction that hands the run on. TeamWorkers is it. `passing`: before the leader changes, under that revision of
 * the policy. `passed`: once the run is led under `designation` and the act that says so is written.
 */
export interface PassingDelegations {
  passing(run: string, revision: number): void;
  passed(run: string, designation: string): void;
}
export type WorkerPolicy = z.infer<typeof policy>;
export type WorkerOwner = z.infer<typeof owner>;
export function ownerCommand(input: unknown): WorkerOwner | undefined {
  return owner.safeParse(input).data;
}

export interface WorkerView {
  run: string;
  project: string;
  adapters: { id: string; startup: string }[];
  grants: {
    id: string;
    task: string;
    expires: number;
    simultaneous: number;
    total: number;
    replacement: string | null;
    reuse: string;
    choices: string;
    /** False after a restart, until the leader's next call has the grant's choices compared again with what the owner reviewed. */
    active: boolean;
    /** Choices that were no longer what the owner reviewed after a restart. Nothing is created on them under this grant again. */
    retired: { id: string; model: string; reason: string }[];
    /** Choices of this grant the owner ticked an unconfirmed model for. That stands and ends with this grant, whatever is accepted for the run. */
    ticked: { id: string; model: string }[];
    /** Whether the owner let it go on with the leader the run's own policy names. */
    continues: boolean;
  }[];
  /** What each created worker's records named as its model, for choices whose model is confirmed after a first turn. */
  models: { creation: string; id: string; model: string; ran: string; same: boolean }[];
  /** The choices the owner's acceptance for this run covers now. It is no part of a grant, and can be withdrawn. */
  accepted: { id: string; model: string }[];
  requests: {
    id: string;
    task: string;
    caller: string;
    state: string;
    action: string;
    session: string | null;
    offer: string | null;
    updated: number;
    reason?: string;
    /** A creation that is a headless session (docs/team-headless-sessions.md). */
    headless?: true;
    /**
     * A row that made nothing: it took a session up again. `resumes`: the creation it was asked for by the run's leader,
     * or, by the engine for a reviewer's round, that reviewer's session. It is listed as the start it was.
     */
    resumes?: string;
    by?: "run-leader" | "engine";
  }[];
  tasks: {
    run: string;
    task: string;
    revision: number;
    designation: string;
    title: string;
    agent: string | null;
    binding: string;
    leaderSession: string;
    candidates: { session: string; title: string | null }[];
  }[];
}
