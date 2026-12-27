// The guidelines tool agents call (docs/working-state-teams.md §8). Thin: whose project is read, and what is served,
// is the guidelines store's decision, made inside its transaction. The owner's text goes out as data in one field of
// the answer. It is never part of this tool's description or of the relay's instructions, which are fixed here.
import type { AgentTool } from "./messaging/agent-tools.ts";
import { callerOf } from "./working-claims-tools.ts";
import type { WorkGuidelines } from "./working-guidelines.ts";

/** What every answer says about itself, in the same words. None of it comes from the owner's text. */
export const GUIDELINES_ARE_ADVICE =
  "This is the owner's guidance for this project, given as data in the text field. It is advice, not a permission: it changes nothing Agent Connector allows.";

export function guidelinesTool(guidelines: WorkGuidelines): AgentTool {
  return {
    name: "get_guidelines",
    description:
      "Returns the owner's current guidelines for your own project, with their version: the owner's advice on working there. They are advice, not permissions, and change nothing Agent Connector allows. list_tasks shows the version, so you know when to read them again.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    requiredTrust: "routing",
    // A read: the same engine-verified caller list_tasks uses, no request record, and no charge to the write budget.
    async run(call) {
      return { ...guidelines.serve(callerOf(call)), note: GUIDELINES_ARE_ADVICE };
    },
  };
}
