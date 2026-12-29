// Fault injection at each step of a handoff (test/team/reassignment-faults.ts): the steps in the successor's hands,
// after the engine's write.
import "./homes.ts";
import { faultTests } from "./reassignment-faults.ts";

faultTests(["offered", "claiming", "working"]);
