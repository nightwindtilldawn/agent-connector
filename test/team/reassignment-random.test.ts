// Randomized event sequences around a handoff (test/team/reassignment-random.ts): seeds that are run every time. The
// others are in reassignment-random-more.test.ts, so that the two files run side by side.
// `REASSIGNMENT_SEEDS=<seed>` runs the ones asked for in their place.
import "./homes.ts";
import { randomTests, seedsOr } from "./reassignment-random.ts";

randomTests(seedsOr([1, 2, 3, 4, 5, 6]));
