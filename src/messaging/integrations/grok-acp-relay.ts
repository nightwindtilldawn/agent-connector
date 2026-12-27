import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { SessionInfo } from "../integration.ts";
import { managedRelay as relayFor } from "./managed-relay.ts";

export const GROK_MANAGED_TOOLS = [
  "whoami",
  "list_sessions",
  "send_message",
  "get_replies",
  "publish_plan",
  "list_tasks",
  "claim_task",
  "report_progress",
  "release_task",
  "assign_task",
  "review_task",
  "propose_plan",
  "team_overview",
  "organize_sessions",
  "development",
  "get_guidelines",
] as const;

// Only the separately reviewed Team profile can ask for delegated worker operations.
// The Team service still requires the exact leader designation and owner grant.
export const GROK_TEAM_TOOLS = [...GROK_MANAGED_TOOLS, "team_workers"] as const;

const client = Object.freeze({ name: "Grok", launchEnv: "AGENT_CONNECTOR_GROK_LAUNCH", evidence: "owned-grok-process-and-relay" });
export const managedRelay = (child: ChildProcessWithoutNullStreams, dataDir: string, session: SessionInfo, live: () => boolean) =>
  relayFor(child, dataDir, session, live, client);
