import type { Db } from "../db.ts";
import type { AgentAccess } from "../messaging/access.ts";
import type { AgentTools } from "../messaging/agent-tools.ts";
import { ClaudeMemoryAdmission } from "./claude-admission.ts";
import { ClaudeReadPilot, registerClaudeMemoryReads } from "./claude-read-pilot.ts";
import {
  createLoopbackWorkbenchClaudeTaskLauncher,
  createWorkbenchClaudeTaskLauncher,
  LOOPBACK_WORKBENCH_READ_PROFILE,
  NATIVE_TASK_DEADLINE_MS,
  WORKBENCH_CLAUDE_READ_PROFILE,
} from "./claude-task-launcher.ts";
import { KnowledgeEnrollment } from "./enrollment.ts";
import { ClaudeTaskReads } from "./task-reads.ts";

/** Called after acquiring the engine port. The offline recipient is supplied only by the generated-data harness. */
export function createWorkbenchClaudeReads(
  { db, dataDir, tools, access }: { db: Db; dataDir: string; tools: AgentTools; access: AgentAccess },
  offline?: { modelUrl: string; modelToken: string },
) {
  const admission = new ClaudeMemoryAdmission(access);
  const enrollment = new KnowledgeEnrollment(db);
  const shutdown = new AbortController();
  const host = { dataDir, admission, currentProject: () => enrollment.view().active, shutdownSignal: shutdown.signal };
  const launch = offline ? createLoopbackWorkbenchClaudeTaskLauncher({ ...host, ...offline }) : createWorkbenchClaudeTaskLauncher(host);
  const profile = offline ? LOOPBACK_WORKBENCH_READ_PROFILE : WORKBENCH_CLAUDE_READ_PROFILE;
  const store = new ClaudeTaskReads(db);
  registerClaudeMemoryReads(tools, admission, store);
  const claudeReadPilot = new ClaudeReadPilot(db, store, profile, launch, NATIVE_TASK_DEADLINE_MS.subscription);
  return {
    claudeReadPilot,
    memoryIntegration: admission.integration(),
    admission,
    shutdown() {
      shutdown.abort();
      return claudeReadPilot.shutdown();
    },
  };
}
