import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { SessionInfo } from "../integration.ts";
import { managedRelay as relayFor } from "./managed-relay.ts";

export { managedTools as GROK_MANAGED_TOOLS, managedTeamTools as GROK_TEAM_TOOLS } from "./managed-tools.ts";

const client = Object.freeze({ name: "Grok", launchEnv: "AGENT_CONNECTOR_GROK_LAUNCH", evidence: "owned-grok-process-and-relay" });
export const managedRelay = (child: ChildProcessWithoutNullStreams, dataDir: string, session: SessionInfo, live: () => boolean) =>
  relayFor(child, dataDir, session, live, client);
