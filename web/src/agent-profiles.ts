// Display only. The launcher and its reviewed choices determine which
// settings can be changed. Client-owned sessions have no global model setting.
import { modelGroup, modelGroups } from "../../src/grok-model-info.ts";

interface Profile {
  sessions: string;
  hint: string;
  source?: (model: string) => string;
  /** Primary receipt source followed by the other operations billed with it. */
  billingIds?: readonly string[];
  unavailable?: boolean;
}
const projectSession: Profile = {
  sessions: "Assigned in Team",
  hint: "Choose the model in New session. Assign eligible sessions on the Team page.",
};
const personal: Profile = {
  sessions: "Personal",
  hint: "Team tools are unavailable for this connection. Use the original client for direct interaction.",
};
const grok = { ...personal, source: (id: string) => modelGroups[modelGroup(id)].label };
const profiles = new Map<string, Profile>([
  ["claude", projectSession],
  ["codex", projectSession],
  ["grok", grok],
  [
    "grok-acp",
    {
      ...grok,
      billingIds: ["grok-acp", "grok-native", "grok-native-owner", "grok-native-coding", "grok-native-collaboration", "grok-native-team"],
    },
  ],
  [
    "antigravity",
    {
      ...personal,
      billingIds: ["antigravity-acp", "antigravity-acp-owner", "antigravity-acp-coding", "antigravity-acp-collaboration", "antigravity-acp-team"],
    },
  ],
  [
    "muse",
    {
      sessions: "Unavailable",
      hint: "This client has no approved session launcher. Team tools aren’t available.",
      billingIds: ["muse-acp", "muse-acp-owner", "muse-acp-coding", "muse-acp-collaboration", "muse-acp-team"],
    },
  ],
]);
export function billingSource(integration: string) {
  for (const { billingIds } of profiles.values()) if (billingIds?.includes(integration)) return billingIds[0];
  return integration;
}
export const profileFor = (agent: string) => profiles.get(agent) ?? personal;
