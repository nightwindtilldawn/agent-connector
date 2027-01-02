// What may be said of a scenario (test/team/scenarios.ts) from what its tests did, for `npm run team:scenarios`.
import "./homes.ts";
import type { Scenario } from "./scenarios.ts";

/** How one test ended, as the test runner reported it (test/team/scenarios-reporter.mjs). */
export interface Outcome {
  passed: boolean;
  skipped: boolean;
  ms: number | null;
  error?: string;
}

export type Result = "pass" | "fail" | "not proven";

/**
 * The outcomes are those of the scenario's tests in order, null for one that didn't run. A test that failed is a
 * failure, whatever else is open. A pass needs every test to have run and passed, and nothing left to show.
 */
export function resultOf(scenario: Pick<Scenario, "tests" | "missing">, outcomes: ReadonlyArray<Outcome | null>): Result {
  if (outcomes.some((o) => o && !o.passed)) return "fail";
  const all = scenario.tests.length > 0 && outcomes.length === scenario.tests.length && outcomes.every((o) => o?.passed && !o.skipped);
  return all && !scenario.missing?.length ? "pass" : "not proven";
}
