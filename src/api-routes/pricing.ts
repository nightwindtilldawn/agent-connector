// Offline tariff only. A rate change gets a new version. Never fall back to a default model.
export const sampleTariff = "sample-usd-v1";
export const microsPerCent = 10_000;
export interface Tokens {
  tariff: string;
  input: number;
  output: number;
}
export const validTokens = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000;
export function price(usage: Tokens) {
  const { tariff, input, output } = usage;
  if (Object.keys(usage).length !== 3 || tariff !== sampleTariff || !validTokens(input) || !validTokens(output)) return;
  const micros = input * 100 + output * 200;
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
