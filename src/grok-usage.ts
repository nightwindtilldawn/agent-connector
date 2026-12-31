// Cursor (Grok Build) usage keeps each event's original ledger agent. Display
// projections move historical Grok CLI Build models onto Cursor so the token
// amount is visible again, without rewriting stored rows or mixing Bot usage.

export const CURSOR_AGENT = "grok-acp";

/** Grok CLI recorded Build turns under models such as grok-4.7-build. */
export function isBuildCliModel(model: string) {
  return /^grok-[0-9][a-zA-Z0-9._-]*-build$/.test(model);
}

export function displayUsageAgent(agent: string, model: string) {
  return agent === "grok" && isBuildCliModel(model) ? CURSOR_AGENT : agent;
}

export function usageOrigin(agent: string, model: string, key = "") {
  if (agent === "grok" && isBuildCliModel(model)) return "grok";
  if (key.startsWith("grok-native:")) return "grok-native";
  return agent;
}

export function originLabel(origin: string | undefined) {
  if (origin === "grok") return "CLI transcript";
  if (origin === "grok-native") return "Host usage file";
  if (origin === CURSOR_AGENT) return "Managed session";
  return undefined;
}
