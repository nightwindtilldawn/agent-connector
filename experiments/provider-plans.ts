// Offline only. Input is an ordered, gap-free sequence of synthetic server notifications.
// Neither protocol gives this reader a verified turn boundary. Keep the plan session-scoped.
import { readFileSync } from "node:fs";
import { PLAN_LIMITS, planArguments } from "../src/plan-reports.ts";
import { PlanReader } from "../src/run-plan.ts";

type Provider = "antigravity-acp" | "muse";

function checklist(rows: unknown, muse: boolean) {
  if (!Array.isArray(rows) || rows.length > PLAN_LIMITS.steps) throw Error("Invalid checklist");
  if (!rows.length) return []; // A native empty snapshot clears the checklist.
  const plan = rows.map((row) => {
    const status = row?.status;
    const active = status === (muse ? "inProgress" : "in_progress");
    if (!active && status !== "pending" && status !== "completed") throw Error("Unsupported checklist status");
    return { step: muse ? row?.text : row?.content, status: active ? "in_progress" : status };
  });
  const checked = planArguments({ plan });
  if (!checked.ok) throw Error(checked.reason);
  return checked.steps;
}

export function previewPlan(provider: Provider, sessionId: string, frames: readonly unknown[]) {
  if (!sessionId.trim()) throw Error("Expected a session ID");
  const reader = new PlanReader();
  reader.run = { id: sessionId, scope: "session", revisions: [], headings: [] };
  const muse = provider === "muse";
  const cursors = new Map<string, string>();

  const via = muse ? "session/todoListChanged" : "session/update";
  for (const [index, frame] of frames.entries()) {
    const event = frame as { jsonrpc?: unknown; method?: unknown; params?: Record<string, unknown> };
    if (event?.jsonrpc !== "2.0" || "id" in event || event.method !== via || event.params?.sessionId !== sessionId) continue;
    const p = event.params;
    const update = p.update as Record<string, unknown> | undefined;
    if (!muse && update?.sessionUpdate !== "plan") continue;
    const steps = checklist(muse ? p.items : update?.entries, muse);

    // Muse cursors are opaque. A repeated cursor cannot roll back a later update.
    const key = muse ? p.viewCursor : String(index);
    if (typeof key !== "string" || !key.trim()) throw Error("Missing view cursor");
    if (muse) {
      const value = JSON.stringify(steps);
      if (cursors.has(key)) {
        if (cursors.get(key) !== value) throw Error("Conflicting checklist replay");
        continue;
      }
      cursors.set(key, value);
    }
    reader.snapshot(provider + ":" + key, steps, { via, anyState: true });
  }
  return reader.view();
}

if (import.meta.main) {
  const [, , provider, session] = process.argv;
  if ((provider !== "antigravity-acp" && provider !== "muse") || !session || process.stdin.isTTY) {
    throw Error("Pipe synthetic JSON lines to node experiments/provider-plans.ts <antigravity-acp|muse> <session>");
  }
  const frames = readFileSync(0, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  console.log(JSON.stringify(previewPlan(provider, session, frames), null, 2));
}
