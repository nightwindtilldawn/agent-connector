// Display guidance only. A model name never establishes account entitlement,
// remaining allowance, or authority to start. See docs.x.ai/x-subscription/pricing
// and cursor.com/pricing. Cursor's own models are not assumed to be third party.
export const modelGroups = {
  grok: {
    label: "Grok · subscription eligible",
    note: "Eligible Grok plans use the included allowance first. Extra usage may cost money.",
  },
  external: {
    label: "Third party · billed separately",
    note: "Third-party usage is billed separately from the Grok subscription, starting with the first turn.",
  },
  unknown: {
    label: "Check plan · coverage unknown",
    note: "Subscription coverage is unverified. Check your plan before starting a paid session.",
  },
} as const;

export function modelGroup(id: string): keyof typeof modelGroups {
  if (/^grok-\d/.test(id)) return "grok";
  if (/^(?:claude|gpt|gemini|kimi|glm|deepseek|aws-bedrock|muse)-/.test(id)) return "external";
  return "unknown";
}
export const modelCost = (id: string) => modelGroups[modelGroup(id)].note;

// Formatting is for display only. Never reconstruct a model ID from the label.
export function modelName(id: string) {
  const words = id.split("-").map((part) => (/^(gpt|glm|aws)$/.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1)));
  return words.join(" ").replace(/^(Claude (?:Opus|Sonnet|Haiku|Fable) \d) (\d+)$/, "$1.$2");
}
