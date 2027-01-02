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
