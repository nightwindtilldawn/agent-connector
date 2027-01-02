import { z } from "zod";
import { command } from "./team-worker-api.ts";
import type { AgentTool } from "./messaging/agent-tools.ts";
import { TeamWorkers } from "./team-workers.ts";
import type { TeamRuns } from "./team-runs.ts";
import type { TeamWakes } from "./team-wakes.ts";
import type { WorkClaims } from "./working-claims.ts";
import type { Db } from "./db.ts";
import type { AgentTools } from "./messaging/agent-tools.ts";
import type { Integrations } from "./messaging/integration.ts";
import { offeredTool } from "./messaging/agent-api.ts";
import type { NativeStarts } from "./native-start.ts";
import { recordedToolStartup } from "./registry/feed.ts";
import type { Registry } from "./registry/registry.ts";
import { callerOf } from "./working-claims-tools.ts";

export function workerTool(workers: TeamWorkers): AgentTool {
  return {
    name: "team_workers",
    description:
      "Name the run, task, revision and leader designation from list_tasks. Use list to see eligible workers, which approved choices can start now, and the run's worker counts against the grant's limits. If a choice is unavailable, name another listed one. For changes supply a unique request ID and reuse it on retry. Ask the owner with help or request-review and a reason. With the listed grant, create using provider and model, assign a listed worker, or cancel or retire a creation by its ID. Creation opens a blank conversation. Wait until list shows the worker, then assign. Assignment makes an ordinary offer. Withdraw it before retirement. Never appoints a reviewer or changes permissions.",
    requiredTrust: "corroborated",
    listed: () => workers.listed(),
    inputSchema: z.toJSONSchema(command, { target: "draft-7" }),
    async run(call) {
      const parsed = command.safeParse(call.args);
      if (!parsed.success) return { ok: false, code: "invalid" };
      const caller = callerOf(call);
      const current = caller.current;
      caller.current = () => !!current?.() && (call.sessionExpiresAt?.() ?? call.grantExpiresAt) > Date.now();
      return workers.act(caller, parsed.data);
    },
  };
}

const attached = new WeakMap<AgentTools, TeamWorkers>();

export function attachWorkers(
  db: Db,
  runs: TeamRuns,
  wakes: TeamWakes,
  claims: WorkClaims,
  starts: NativeStarts,
  tools: AgentTools,
  integrations: Integrations,
  registry: Registry | undefined,
  onChange: () => void,
  /** Until when the owner's policy for a run stands (src/team-autonomy.ts): the time a longer delegation is given for. */
  window?: (run: string) => number | null,
) {
  const existing = attached.get(tools);
  if (existing) return existing;
  const available = (agent: string) => {
    const i = integrations.get(agent);
    return (
      !!i?.sessions &&
      !!i.delivery &&
      !i.delivery.nativeBlocked &&
      ["list_tasks", "claim_task", "report_progress", "release_task"].every((t) => offeredTool(tools, i, i, t))
    );
  };
  const unavailableNow = (session: string) => {
    const [agent, id] = session.split(":");
    const delivery = integrations.get(agent)?.delivery;
    if (!delivery) return false;
    const availability = delivery.availability(id);
    return !availability.ok || availability.needsWake;
  };
  const workers = new TeamWorkers(db, {
    runs,
    wakes,
    claims,
    starts,
    onChange,
    window,
    tools: available,
    adapters: () =>
      integrations.all().flatMap((i) => {
        if (!i.workbench?.nativeStart?.blankWorker || !available(i.id)) return [];
        // Capability Registry is evidence for the desktop owner. Never infer tool access from a startup observation.
        const state = registry ? recordedToolStartup(registry, i.id) : null;
        return [{ id: i.id, startup: state?.phase ?? state?.status ?? "unknown" }];
      }),
    unavailableNow,
    async unavailable(session) {
      const [agent, id] = session.split(":");
      const i = integrations.get(agent);
      if (!i?.sessions || !i.delivery) return false;
      const eligible = await i.sessions.eligibility(id);
      if (!eligible.ok) return !eligible.unavailable && unavailableNow(session);
      return (await i.delivery.turnActive?.(id)) === false && unavailableNow(session);
    },
    async idle(session) {
      const [agent, id] = session.split(":");
      return (await integrations.get(agent)?.delivery?.turnActive?.(id)) === false;
    },
  });
  tools.register(workerTool(workers));
  attached.set(tools, workers);
  return workers;
}
