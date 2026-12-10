// Plans agents publish through Agent Connector (docs/run-plan.md). A harness-independent way for an agent to show
// the owner its checklist when its own planning tools are missing or unread: the agent calls publish_plan through
// its relay, the engine keeps the report here, and the Plan panel places it in the run that was going when it
// arrived. Reports are the agent's own words and statuses, shown as such, and only to the owner: no other agent
// reads them. The record is versioned (`schema`) so Stage 9's shared working state can build on it.
import type { AgentTool } from "./messaging/agent-tools.ts";
import { sessionKey } from "./messaging/principal.ts";
import type { Db } from "./db.ts";
import { PLAN_STATUSES, planInputs, type PlanInput, type PublishedPlan } from "./run-plan.ts";

export const PLAN_SCHEMA = "plan/1";
export const PLAN_LIMITS = {
  /** Steps in one checklist. */
  steps: 30,
  /** Characters in one step. */
  text: 200,
  /** Reports one session may publish in a minute. */
  perMinute: 20,
  /** Reports kept for each session, newest first. */
  perSession: 100,
  /** How long a report is kept. */
  retainMs: 30 * 24 * 60 * 60 * 1000,
};

/** The checklist in publish_plan's arguments, or why it can't be shown. */
export function planArguments(args: Record<string, unknown>): { ok: true; steps: PlanInput[] } | { ok: false; reason: string } {
  const rows = args.plan;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > PLAN_LIMITS.steps)
    return { ok: false, reason: `plan must list 1 to ${PLAN_LIMITS.steps} steps.` };
  const steps = planInputs(rows, "step");
  if (!steps) return { ok: false, reason: `Each step needs a step text and a status (${PLAN_STATUSES.join(", ")}).` };
  for (const step of steps) {
    step.text = step.text.trim();
    if (step.text.length > PLAN_LIMITS.text || /[\r\n]/.test(step.text))
      return { ok: false, reason: `Each step is one line of at most ${PLAN_LIMITS.text} characters.` };
  }
  return { ok: true, steps };
}

/**
 * Keeps one report. The relay's idempotency key names one request: an exact replay is answered as before without
 * using the allowance again, and the same key with a different plan is refused rather than silently dropped.
 */
export function addPlanReport(
  db: Db,
  session: string,
  request: string,
  steps: PlanInput[],
  at = Date.now(),
): { ok: true; replay: boolean } | { ok: false; reason: string } {
  const body = JSON.stringify({ steps });
  const earlier = db.prepare("SELECT schema, body FROM plan_reports WHERE session = ? AND request = ?").get(session, request) as
    | { schema: string; body: string }
    | undefined;
  if (earlier) {
    if (earlier.schema === PLAN_SCHEMA && earlier.body === body) return { ok: true, replay: true };
    return { ok: false, reason: "This request was already used for a different plan. Publish the new plan as a new call." };
  }
  const recent = db.prepare("SELECT COUNT(*) AS n FROM plan_reports WHERE session = ? AND at > ?").get(session, at - 60_000) as { n: number };
  if (recent.n >= PLAN_LIMITS.perMinute) return { ok: false, reason: "Too many plan updates this minute: publish again when a step changes." };
  db.prepare("INSERT INTO plan_reports(session, at, schema, body, request) VALUES (?, ?, ?, ?, ?)").run(session, at, PLAN_SCHEMA, body, request);
  db.prepare("DELETE FROM plan_reports WHERE session = ? AND id NOT IN (SELECT id FROM plan_reports WHERE session = ? ORDER BY at DESC, id DESC LIMIT ?)").run(
    session,
    session,
    PLAN_LIMITS.perSession,
  );
  prunePlanReports(db, at);
  return { ok: true, replay: false };
}

/** Removes reports past their retention. Run with each new report and with the ledger's daily upkeep. */
export function prunePlanReports(db: Db, now = Date.now()): number {
  return Number(db.prepare("DELETE FROM plan_reports WHERE at < ?").run(now - PLAN_LIMITS.retainMs).changes);
}

/** A session's reports still within retention, oldest first. Rows of an unknown schema are skipped. */
export function planReports(db: Db, session: string, now = Date.now()): PublishedPlan[] {
  const rows = db
    .prepare("SELECT id, at, schema, body FROM plan_reports WHERE session = ? AND at >= ? ORDER BY at, id")
    .all(session, now - PLAN_LIMITS.retainMs) as Array<{
    id: number;
    at: number;
    schema: string;
    body: string;
  }>;
  const plans: PublishedPlan[] = [];
  for (const row of rows) {
    if (row.schema !== PLAN_SCHEMA) continue;
    try {
      const steps = planInputs(JSON.parse(row.body)?.steps, "text");
      if (steps?.length) plans.push({ id: String(row.id), at: row.at, steps });
    } catch {
      // a damaged row
    }
  }
  return plans;
}

/** `published` is told about each newly kept report, so open Plan panels refresh without a transcript write. */
export function publishPlanTool(db: Db, published?: (session: string) => void): AgentTool {
  return {
    name: "publish_plan",
    description:
      "Shows your plan for the current task to the person, in Agent Connector's Plan panel for this session. Send the whole checklist each time: it replaces the one shown before. Call it when you start work with several steps and again whenever a step's status changes. Only the person sees it; it changes nothing else.",
    guidance:
      "For work with several steps, call publish_plan with your checklist and again whenever a step changes, so the person can follow your progress in Agent Connector.",
    inputSchema: {
      type: "object",
      properties: {
        plan: {
          type: "array",
          minItems: 1,
          maxItems: PLAN_LIMITS.steps,
          description: "The whole checklist, in order.",
          items: {
            type: "object",
            properties: {
              step: { type: "string", minLength: 1, maxLength: PLAN_LIMITS.text, description: "One line naming the step." },
              status: { type: "string", enum: [...PLAN_STATUSES] },
            },
            required: ["step", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["plan"],
      additionalProperties: false,
    },
    requiredTrust: "routing",
    async run(call) {
      const plan = planArguments(call.args);
      if (!plan.ok) return { published: false, reason: plan.reason };
      const session = sessionKey(call.principal);
      const kept = addPlanReport(db, session, call.idempotencyKey, plan.steps);
      if (!kept.ok) return { published: false, reason: kept.reason };
      if (!kept.replay) published?.(session);
      const done = plan.steps.filter((s) => s.status === "completed").length;
      return { published: true, shown: `${done} of ${plan.steps.length} steps completed` };
    },
  };
}
