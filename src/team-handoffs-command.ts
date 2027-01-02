// What a run's leader may ask about handing a task on (src/team-handoffs.ts), as the leader's tool takes it
// (src/team-autonomy-tools.ts). It is apart from the handoffs themselves because this needs a package: the deployment
// command reads the handoffs' records and runs from a copy of src that has no packages (src/deployment/run.ts).
import { z } from "zod";
import { HANDOFF_LIMITS } from "./team-handoffs-schema.ts";

const key = z.string().min(1).max(128);
const session = z.string().regex(/^[\w-]{1,40}:[\w-]{1,128}$/);
/** What the leader's tool takes for handoffs (src/team-autonomy-tools.ts). */
export const handoffCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("handoffs"), run: key, designation: key }),
  z.strictObject({
    action: z.literal("reassign"),
    run: key,
    designation: key,
    task: key,
    /** The session the task names as the leader read it, and the claim it holds the task by: left out where it holds none. */
    from: session,
    claim: key.optional(),
    to: session,
    reason: z.string().trim().min(1).max(HANDOFF_LIMITS.reason),
    /** The leader's own id for this act: the same one again answers what was recorded and does nothing twice. */
    request: z.string().min(1).max(HANDOFF_LIMITS.request),
  }),
]);
export type HandoffCommand = z.infer<typeof handoffCommand>;
export const HANDOFF_ACTIONS = ["reassign", "handoffs"] as const;
