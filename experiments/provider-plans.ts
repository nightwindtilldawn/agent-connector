// Offline projection of ordered, synthetic server notifications. No client or agent registration.
import { readFileSync } from "node:fs";
import { PLAN_LIMITS, planArguments } from "../src/plan-reports.ts";
import { PlanReader, PUBLISHED_SOURCE, type PlanAdapter } from "../src/run-plan.ts";

interface ChecklistFormat {
  method: string;
  // Return null for unrelated notifications sharing this method.
  select(params: Record<string, unknown>): { rows: unknown; cursor?: unknown } | null;
  text: string;
  active: string;
}

const formats = {
  "antigravity-acp": {
    method: "session/update",
    select(params) {
      const update = params.update as Record<string, unknown> | undefined;
      return update?.sessionUpdate === "plan" ? { rows: update.entries } : null;
    },
    text: "content",
    active: "in_progress",
  },
  muse: {
    method: "session/todoListChanged",
    select: (params) => ({ rows: params.items, cursor: params.viewCursor }),
    text: "text",
    active: "inProgress",
  },
} satisfies Record<string, ChecklistFormat>;

type Rejected = (offset: number, reason: string) => void;

/** One reader per provider stream and selected session. Neither protocol establishes a turn boundary here. */
export function sessionPlans(format: ChecklistFormat, sessionId: string, reject: Rejected): PlanAdapter {
  if (!sessionId.trim()) throw Error("Expected a session ID");
  const plan = new PlanReader();
  plan.run = { id: sessionId, scope: "session", revisions: [], headings: [] };
  const cursors = new Map<string, string>();

  function read(event: unknown, offset: number) {
    if (!event || typeof event !== "object" || "id" in event || "result" in event || "error" in event) return;
    const { jsonrpc, method, params } = event as Record<string, unknown>;
    if (jsonrpc !== "2.0" || method !== format.method || !params || typeof params !== "object" || Array.isArray(params)) return;
    if (!("sessionId" in params) || params.sessionId !== sessionId) return;
    const snapshot = format.select(params);
    if (!snapshot) return;

    const { rows } = snapshot;
    if (!Array.isArray(rows) || rows.length > PLAN_LIMITS.steps) return reject(offset, "Invalid checklist");
    const entries = [];
    for (const row of rows) {
      const status = row?.status;
      if (status !== format.active && status !== "pending" && status !== "completed") return reject(offset, "Unsupported status");
      entries.push({ step: row[format.text], status: status === format.active ? "in_progress" : status });
    }
    // Native empty snapshots clear the checklist. Check every other replacement atomically.
    const checked = entries.length ? planArguments({ plan: entries }) : { ok: true as const, steps: [] };
    if (!checked.ok) return reject(offset, checked.reason);

    let key = String(offset);
    if ("cursor" in snapshot) {
      const cursor = snapshot.cursor;
      if (typeof cursor !== "string" || !cursor.trim()) return reject(offset, "Missing cursor");
      // Opaque cursors follow stream order. Remember even identical snapshots that PlanReader coalesces.
      const value = JSON.stringify(checked.steps);
      const prior = cursors.get(cursor);
      if (prior !== undefined) {
        if (prior !== value) reject(offset, "Conflicting replay");
        return;
      }
      cursors.set(cursor, value);
      key = cursor;
    }
    // Like published checklists, offline snapshots have no navigable transcript event.
    plan.snapshot(PUBLISHED_SOURCE + format.method + ":" + key, checked.steps, { via: format.method, anyState: true });
  }
  return { plan, read };
}

export function previewPlan(provider: keyof typeof formats, session: string, frames: readonly unknown[], reject: Rejected = () => {}) {
  const reader = sessionPlans(formats[provider], session, reject);
  frames.forEach(reader.read);
  return reader.plan.view();
}

if (import.meta.main) {
  const [, , provider, session] = process.argv;
  if (!Object.hasOwn(formats, provider) || !session || process.stdin.isTTY) {
    throw Error("Pipe synthetic JSON lines to node experiments/provider-plans.ts <antigravity-acp|muse> <session>");
  }
  const reject: Rejected = (index, reason) => console.error(`Skipped line ${index + 1}: ${reason}. Showing the last valid checklist.`);
  const reader = sessionPlans(formats[provider as keyof typeof formats], session, reject);
  for (const [index, line] of readFileSync(0, "utf8").split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      reject(index, "Invalid JSON");
      continue;
    }
    reader.read(frame, index);
  }
  console.log(JSON.stringify(reader.plan.view(), null, 2));
}
