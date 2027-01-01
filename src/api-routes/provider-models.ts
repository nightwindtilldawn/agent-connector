import type { ApiProvider } from "./provider-catalog.ts";

// Text, standard service. Integer nanodollars per token. Use peak DeepSeek
// rates until a scoped statement captures discounts. See docs/api-preview.md.
function model(provider: ApiProvider, id: string, input: number, cached: number, output: number) {
  return Object.freeze({ provider, id, input, cached, output, tariff: id + "-text-usd-v1" });
}
export const textModels = Object.freeze([
  model("openai-api", "gpt-5.4-mini-2026-03-17", 750, 75, 4500),
  model("openai-api", "gpt-5.4-nano-2026-03-17", 200, 20, 1250),
  model("deepseek-api", "deepseek-flash", 300, 6, 1200),
  model("deepseek-api", "deepseek-v4-pro", 1320, 44, 3960),
  model("xai-api", "grok-4.7", 2000, 500, 6000),
  model("xai-api", "grok-4.3", 1250, 200, 2500),
  model("gemini-api", "gemini-3.5-flash-lite", 300, 30, 2500),
  model("gemini-api", "gemini-3.1-flash-lite", 250, 25, 1500),
]);
export type TextModel = (typeof textModels)[number];
export function selectedModel(provider: ApiProvider, id: string) {
  const choice = textModels.find((m) => m.provider === provider && m.id === id);
  if (!choice) throw Error("Model unavailable.");
  return choice;
}
