import { Billing } from "../billing.ts";
import type { Db } from "../db.ts";
import type { AgentAccess } from "../messaging/access.ts";
import type { AgentTools } from "../messaging/agent-tools.ts";
import { ClaudeMemoryAdmission } from "./claude-admission.ts";
import type { ClaudeReadDeployment } from "./claude-read-deployment.ts";
import { ClaudeReadPilot, PILOT_AUDIENCE, registerClaudeMemoryReads } from "./claude-read-pilot.ts";
import {
  createLoopbackWorkbenchClaudeTaskLauncher,
  LOOPBACK_WORKBENCH_OBSERVE_PROFILE,
  LOOPBACK_WORKBENCH_READ_PROFILE,
  NATIVE_TASK_DEADLINE_MS,
  WORKBENCH_CLAUDE_OBSERVE_PROFILE,
  WORKBENCH_CLAUDE_READ_PROFILE,
} from "./claude-task-launcher.ts";
import { EnrollmentError, KnowledgeEnrollment } from "./enrollment.ts";
import { ClaudeTaskReads } from "./task-reads.ts";

/** Called after acquiring the engine port. The offline recipient is supplied only by the generated-data harness.
 * Unverified observations need that harness's explicit option or a deployment marker naming the observe profile. */
export function createWorkbenchClaudeReads(
  { db, dataDir, tools, access, deployment }: { db: Db; dataDir: string; tools: AgentTools; access: AgentAccess; deployment?: ClaudeReadDeployment },
  offline?: { modelUrl: string; modelToken: string; observations?: boolean },
) {
  if (deployment && offline) throw Error("Pinned deployment requires the qualified subscription profile.");
  const observations = offline ? offline.observations === true : deployment?.observations === true;
  const admission = new ClaudeMemoryAdmission(access, { proposals: observations });
  const enrollment = new KnowledgeEnrollment(db);
  const store = new ClaudeTaskReads(db);
  const currentProject = () => {
    const project = enrollment.view().active;
    if (!deployment) return project;
    if (!deployment.current()) return null;
    const pin = deployment.pin;
    if (!pin) return project;
    if (!project?.available || project.id !== pin.enrollment || project.root !== pin.root) return null;
    const collection = store.view(project.id, []).collection;
    return collection?.id === pin.collection && collection.name === "Task evidence" && collection.audience === PILOT_AUDIENCE && !collection.includeNew
      ? project
      : null;
  };
  const shutdown = new AbortController();
  const host = { dataDir, admission, currentProject, shutdownSignal: shutdown.signal };
  const launch = offline
    ? createLoopbackWorkbenchClaudeTaskLauncher({ ...host, ...offline })
    : // The qualified native profile cannot prove extra usage is disabled before
      // bootstrap. Keep trust withdrawal and the generated-data fixture available.
      async () => {
        throw new EnrollmentError(new Billing(db).refuse("claude", "task"));
      };
  const profile = offline
    ? observations
      ? LOOPBACK_WORKBENCH_OBSERVE_PROFILE
      : LOOPBACK_WORKBENCH_READ_PROFILE
    : observations
      ? WORKBENCH_CLAUDE_OBSERVE_PROFILE
      : WORKBENCH_CLAUDE_READ_PROFILE;
  registerClaudeMemoryReads(tools, admission, store, { proposals: observations });
  const claudeReadPilot = new ClaudeReadPilot(
    db,
    store,
    profile,
    launch,
    NATIVE_TASK_DEADLINE_MS.subscription,
    deployment && (() => (deployment.pin ? currentProject() !== null : deployment.current())),
    observations,
  );
  return {
    claudeReadPilot,
    billingBlocked: !offline,
    memoryIntegration: admission.integration(),
    admission,
    shutdown() {
      shutdown.abort();
      return claudeReadPilot.shutdown();
    },
  };
}
