// Offline qualification adapter. Never installed in the live integration registry.
// The caller supplies a disposable ledger, not a production profile. The only
// harness messages are fixed samples. No arbitrary prompt or actual edit.
import { randomUUID } from "node:crypto";
import { Billing } from "../../src/billing.ts";
import type { Meter } from "../../src/billing-meter.ts";
import type { Db } from "../../src/db.ts";
import { dimensionState, Registry } from "../../src/registry/registry.ts";
import { loopbackRequest } from "./loopback.ts";
import { claudeAgent, type SampleTransport } from "../../src/api-routes/claude-agent.ts";
import { promptGateway, type PromptGateway } from "../../src/api-routes/gateway.ts";

const launching = new WeakSet<Db>();
export const sampleRoute = "claude-agent-offline";
export function dimensions(version: string, account: string) {
  const route = { kind: "route", subject: sampleRoute };
  const scope = { harness: "sample-agent", harnessVersion: version };
  return [
    { ...route, field: "entitlement", scope: { account } },
    { ...route, field: "compatibility", scope },
    { ...route, field: "qualification", scope },
  ];
}

export function offlineSession(db: Db, version: string, account: string, owner: () => boolean, transport: SampleTransport) {
  if (db.location() !== null) throw Error("The offline route requires an in-memory database.");
  const registry = new Registry(db);
  const billing = new Billing(db);
  const session = randomUUID();
  const queries = dimensions(version, account);
  let prompt: PromptGateway | undefined;
  let reference: string | undefined;
  let closed = false;
  let approval: { id: string; expires: number } | undefined;
  let opening = false;
  let dispatchUntil: number | undefined;
  let lastEstimate = 0;
  const route = { id: sampleRoute, name: claudeAgent.name };
  const view = () => billing.view([route]);
  const eligible = () => !closed && owner() === true && queries.every((q) => dimensionState(registry.resolve(q)) === "confirmed");
  const meter: Meter = {
    sources: ["api"],
    async read(id, signal) {
      if (!prompt) throw Error("Unknown prompt.");
      const sample = prompt.snapshot();
      // The guard polls on a timer. A denial can precede its first poll.
      // Pass the last unreported estimate through once at its original time
      // even after a stop. It cannot unlock the gateway or settle the task.
      if (!opening && !signal.aborted && sample.id === id && sample.stopped && sample.estimate > lastEstimate) {
        lastEstimate = sample.estimate;
        return { id, currency: "USD", source: "api", kind: "estimate", cents: lastEstimate, at: sample.at };
      }
      const reading = await prompt.meter.read(id, signal);
      lastEstimate = reading.cents;
      return reading;
    },
    async cancel(id) {
      if (!prompt) throw Error("Unknown prompt.");
      await prompt.meter.cancel(id);
      approval = undefined;
    },
  };
  // Only the existing Billing guard creates the parent reservation. During
  // startup it asks for a zero estimate. Every later read and request must
  // still belong to that live, unchanged reservation.
  // Constructing a guard recovers pending tasks. Install it only after the
  // exclusive open check, never for a second view of an active session.
  const guard = () =>
    billing.guard({
      ...route,
      workbench: { desktopOnly: true },
      billing: {
        requestMetered: true,
        meter,
        verify(key, id) {
          if (key !== session || prompt || !eligible()) return { source: "unknown" };
          const status = view();
          const row = status.providers[0];
          const rule = row.override ?? status.rule;
          if (row.blocked || row.pending || rule.mode !== "monitored") return { source: "unknown" };
          const ref = registry.reference(queries);
          reference = ref.id;
          const unchanged = () => {
            if (!eligible() || status.revision !== view().revision) return false;
            return ref.items.every((item) => {
              const resolved = registry.resolve(item);
              return dimensionState(resolved) === "confirmed" && JSON.stringify(resolved.seqs) === JSON.stringify(item.resolved.seqs);
            });
          };
          prompt = promptGateway(id, { rule, charged: row.charged, acceptOvershoot: true }, () => {
            if (!unchanged()) return false;
            if (opening) return true;
            const current = view().providers[0];
            return (
              !current.blocked &&
              current.pending === 1 &&
              !!db
                .prepare(
                  "SELECT 1 FROM billing_tasks WHERE id=? AND provider=? AND integration=? AND source='api' AND mode='monitored' AND charged IS NULL AND stopping=0 AND reserved=?",
                )
                .get(id, sampleRoute, sampleRoute, prompt!.snapshot().reserved) &&
              (dispatchUntil === undefined || Date.now() < dispatchUntil)
            );
          });
          return { source: "api", currency: "USD" };
        },
      },
      replies: {
        status: () => undefined,
        async send(key, text, id, ownerCurrent) {
          opening = false;
          if (!prompt || prompt.snapshot().id !== id || key !== session || text !== "sample" || !ownerCurrent?.(key))
            return { error: "Owner request required." };
          if (!(await request("initial")) || !eligible() || prompt.snapshot().stopped) return { error: "Stopped before approval." };
          approval = { id: randomUUID(), expires: Date.now() + 5000 };
          return { id };
        },
      },
    });
  async function request(attempt: string) {
    if (!prompt) return false;
    return loopbackRequest(billing.requests, prompt, attempt, transport);
  }
  function expire() {
    if (approval && (Date.now() >= approval.expires || !eligible() || prompt?.snapshot().stopped)) {
      approval = undefined;
      prompt?.stop("Approval expired or withdrawn.");
    }
  }
  return {
    async open() {
      if (opening || launching.has(db) || prompt || !eligible() || view().providers[0].pending) return { error: "Unavailable." };
      launching.add(db);
      opening = true;
      try {
        return await guard().replies!.send(session, "sample", undefined, (key) => key === session && eligible());
      } finally {
        launching.delete(db);
        opening = false;
      }
    },
    state() {
      expire();
      return { reference, approval: approval?.id, closed, usage: prompt?.snapshot(), billing: view().providers[0] };
    },
    async decide(id: string, allow: boolean) {
      expire();
      if (!approval || approval.id !== id) return false;
      const { expires } = approval;
      approval = undefined;
      if (allow !== true) {
        prompt?.stop("Declined.");
        return false;
      }
      // Connecting to the loopback endpoint yields. Carry the deadline to
      // the gateway's final synchronous permission check after that wait.
      dispatchUntil = expires;
      try {
        return await request("follow-up");
      } finally {
        dispatchUntil = undefined;
      }
    },
    close() {
      closed = true;
      approval = undefined;
      prompt?.stop("Session closed.");
    },
  };
}
