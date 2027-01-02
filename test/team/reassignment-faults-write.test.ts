// Fault injection at each step of a handoff (test/team/reassignment-faults.ts): the steps inside the engine's one
// write, and the one right after it.
import "./homes.ts";
import { faultTests } from "./reassignment-faults.ts";

faultTests(["released", "named", "recorded", "committed"]);
