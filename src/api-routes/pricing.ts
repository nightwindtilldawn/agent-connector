import { textModels } from "./provider-models.ts";

// A rate change gets a new version. Never fall back to a default model.
export const sampleTariff = "sample-usd-v1";
// Direct Claude API, global standard, no caching or server tools.
// https://platform.claude.com/docs/en/about-claude/pricing
export const sonnetTariff = "claude-sonnet-4-6-standard-usd-2026-12-27";
export const supervisedTariff = (id: string) => id === sonnetTariff;
export const supervisedGPT = (provider: string, id: string) => provider === "openai-api" && textModels.some((m) => m.provider === provider && m.tariff === id);
export const offlineTariff = (id: string) => id === sampleTariff || id === sonnetTariff;
export const microsPerCent = 10_000;
export const reconciliationIntervalMs = 5 * 60 * 60_000;
export interface Tokens {
  tariff: string;
  input: number;
  output: number;
  cached?: number;
  reasoning?: number;
}
export const validTokens = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000;
export function price(usage: Tokens) {
  const { tariff, input, output } = usage;
  const model = textModels.find((m) => m.tariff === tariff);
  if (model) {
    const { cached, reasoning } = usage;
    if (
      Object.keys(usage).length !== 5 ||
      cached === undefined ||
      reasoning === undefined ||
      ![input, output, cached, reasoning].every(validTokens) ||
      input === 0 ||
      cached > input ||
      reasoning > output
    )
      return;
    const micros = Math.ceil(((input - cached) * model.input + cached * model.cached + output * model.output) / 1000);
    return { micros, cents: Math.ceil(micros / microsPerCent) };
  }
  if (Object.keys(usage).length !== 3 || !offlineTariff(tariff) || !validTokens(input) || !validTokens(output)) return;
  const micros = tariff === sonnetTariff ? input * 3 + output * 15 : input * 100 + output * 200;
  return { micros, cents: Math.ceil(micros / microsPerCent) };
}

export interface Tolerance {
  percent: number;
  minimumCents: number;
}
export const defaultTolerance: Readonly<Tolerance> = Object.freeze({ percent: 5, minimumCents: 50 });
export function compareStatement(estimate: number, reported: number, policy: Tolerance = defaultTolerance) {
  const { percent, minimumCents } = policy;
  if (
    ![estimate, reported, minimumCents].every((v) => Number.isSafeInteger(v) && v >= 0 && v <= 999_999_999_999) ||
    !Number.isInteger(percent) ||
    percent < 0 ||
    percent > 100
  )
    throw Error("Invalid statement or tolerance.");
  // Only whole cents can differ. Do not round a fractional tolerance up.
  const tolerance = Math.max(minimumCents, Math.floor((estimate * percent) / 100));
  const difference = reported - estimate;
  return { tolerance, difference, paused: Math.abs(difference) > tolerance };
}
