// Team rehearsal: the same with the engine stopped inside turns too (test/team/restless.ts).
import "./homes.ts";
import { restartTests } from "./restless.ts";

restartTests("between any two steps and inside turns", true, [4, 11, 12, 13]);
