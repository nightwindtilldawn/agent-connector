// What a leader and an arbiter may ask about review rounds (src/team-review-rounds.ts), as the leader's tool takes it
// (src/team-autonomy-tools.ts). It is apart from the rounds themselves because this needs a package: the deployment
// command reads the rounds' records and runs from a copy of src that has no packages (src/deployment/run.ts).
import { z } from "zod";
import { ROUNDS_LIMITS } from "./team-review-rounds.ts";

const key = z.string().min(1).max(128);
const words = z.string().trim().min(1).max(ROUNDS_LIMITS.reason);
const leading = { run: key, designation: key };
const step = { ...leading, task: key, hold: key, reason: words };
/** What the leader's tool takes for review rounds (src/team-autonomy-tools.ts). */
export const roundsCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("rounds"), ...leading }),
  z.strictObject({ action: z.literal("resume"), ...step, how: z.enum(["investigated", "changed-approach"]) }),
  z.strictObject({ action: z.literal("arbitrate"), ...step, arbiter: z.string().regex(/^[\w-]{1,40}:[\w-]{1,128}$/) }),
  z.strictObject({ action: z.literal("escalate"), ...step }),
  z.strictObject({ action: z.literal("arbitrations") }),
  z.strictObject({
    action: z.literal("rule"),
    arbitration: key,
    findings: z
      .array(
        z.strictObject({
          finding: z.number().int().min(0),
          ruling: z.enum(["upheld", "dismissed"]),
          evidence: z.string().trim().max(ROUNDS_LIMITS.evidence).optional(),
        }),
      )
      .min(1)
      .max(ROUNDS_LIMITS.findings),
    summary: z.string().trim().max(ROUNDS_LIMITS.summary).optional(),
  }),
]);
export type RoundsCommand = z.infer<typeof roundsCommand>;
export const ROUNDS_ACTIONS = ["rounds", "resume", "arbitrate", "escalate", "arbitrations", "rule"] as const;
