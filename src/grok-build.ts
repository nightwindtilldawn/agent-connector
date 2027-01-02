import { join } from "node:path";
import { unifiedGrok } from "./agents/native-locations.ts";

// History, usage and permissions use this identity across launchers.
export const GROK_INTEGRATION = "grok-acp";
export const GROK_BUILD = {
  version: "2.0.15",
  sha256: "7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91",
};
export const grokLaunchExecutable = () =>
  unifiedGrok() ?? join(process.env.LOCALAPPDATA ?? "", "AgentConnector", "GrokQualification", "bin", GROK_BUILD.version, "grok.exe");
