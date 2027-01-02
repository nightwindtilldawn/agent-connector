// Randomized event sequences around a handoff (test/team/reassignment-random.ts): more seeds that are run every time.
// To run seeds of your own, use reassignment-random.test.ts with `REASSIGNMENT_SEEDS`.
import "./homes.ts";
import { randomTests } from "./reassignment-random.ts";

randomTests([7, 8, 9, 10, 11, 12]);
