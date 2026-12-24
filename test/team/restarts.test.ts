// Team rehearsal: the engine is stopped and started again between any two steps (test/team/restless.ts).
import "./homes.ts";
import { restartTests } from "./restless.ts";

restartTests("between any two steps", false, [1, 2, 3, 4]);
