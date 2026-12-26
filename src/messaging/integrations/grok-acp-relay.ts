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
  "get_guidelines",
] as const;

const client = Object.freeze({ name: "Grok", launchEnv: "AGENT_CONNECTOR_GROK_LAUNCH", evidence: "owned-grok-process-and-relay" });
export const managedRelay = (child: ChildProcessWithoutNullStreams, dataDir: string, session: SessionInfo, live: () => boolean) =>
  relayFor(child, dataDir, session, live, client);
