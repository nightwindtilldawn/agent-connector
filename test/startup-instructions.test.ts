import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { SessionMemory } from "../src/knowledge/session-memory.ts";
import { listedTools } from "../src/messaging/agent-api.ts";
import type { Development } from "../src/development/development.ts";
import { developmentTool } from "../src/development/tool.ts";
import { AgentTools, whoamiTool, MAX_INSTRUCTIONS } from "../src/messaging/agent-tools.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { claudeIntegration } from "../src/messaging/integrations/claude.ts";
import { codexIntegration } from "../src/messaging/integrations/codex.ts";
import { listSessionsTool, sendMessageTool, getRepliesTool } from "../src/messaging/messaging-tools.ts";
import { organizeTools } from "../src/organize-tools.ts";
import { publishPlanTool } from "../src/plan-reports.ts";
import { RelayClient } from "../src/relay/relay.ts";
import { workerTool } from "../src/team-worker-tools.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { guidelinesTool } from "../src/working-guidelines-tools.ts";

function received(client: string, instructions: unknown, status = 200) {
  const relay = new RelayClient({ client }, {});
  Object.defineProperty(relay, "request", { value: async () => ({ status, body: { instructions } }) });
  return relay.instructions();
}

test("the complete public instructions survive relay initialization for each scoped catalog", async () => {
  const db = openDb(":memory:");
  try {
    const integrations = new Integrations().register(claudeIntegration()).register(codexIntegration(db));
    const memory = new SessionMemory(db);
    for (const [team, org, workers, branches] of [
      [false, false, false, false],
      [true, false, false, false],
      [true, true, false, false],
      [false, false, false, true],
      [true, true, true, true],
    ]) {
      // Only the listing predicates run. No delivery, tool call, memory grant or provider.
      const claims = { teamAnywhere: () => team, organizesAnywhere: () => org } as Parameters<typeof workingStateTools>[0];
      const messages = {} as Parameters<typeof listSessionsTool>[0];
      const tools = new AgentTools();
      for (const tool of [
        whoamiTool,
        listSessionsTool(messages),
        sendMessageTool(messages),
        getRepliesTool(messages),
        publishPlanTool(db),
        ...workingStateTools(claims),
        workerTool({ listed: () => workers } as Parameters<typeof workerTool>[0]),
        guidelinesTool({} as Parameters<typeof guidelinesTool>[0]),
        ...memory.tools(),
        ...organizeTools(claims, {} as Parameters<typeof organizeTools>[1]),
        developmentTool({ projects: { agentsAnywhere: () => branches } } as unknown as Development, () => {}),
      ])
        tools.register(tool);
      for (const integration of integrations.all()) {
        const names = listedTools(tools, integrations, integration).map((t) => t.name);
        assert.equal(names.length, 17 + Number(team) + 2 * Number(org) + Number(workers) + Number(branches));
        const text = tools.instructions(names)!;
        assert.ok(text && text.length <= MAX_INSTRUCTIONS, `${integration.id}: ${text?.length} characters`);
        for (const name of ["publish_plan", "project_memory_status", "project_memory_contribute", "list_tasks", "claim_task", "report_progress", "review_task"])
          assert.ok(text.includes(name), name);
        for (const name of ["team_overview", "organize_sessions", "sessionOrganization"]) assert.equal(text.includes(name), org);
        assert.doesNotMatch(text, /development/, "what it says of branches is in list_tasks, where a project coordinates them");
        assert.equal(await received(integration.id, text), text);
      }
      assert.equal(tools.instructions([]), undefined);
      assert.equal(tools.instructions(["whoami", "get_guidelines"]), undefined);
      assert.doesNotMatch(tools.instructions(["publish_plan"])!, /list_tasks|review_task|project_memory_status/);
    }
  } finally {
    db.close();
  }
});
test("older engines, an unavailable engine and invalid or overlong instructions leave the relay without startup advice", async () => {
  const full = "x".repeat(1000);
  assert.equal(await received("codex", full), full);
  for (const bad of [undefined, null, {}, full + "x"]) assert.equal(await received("claude", bad), undefined);
  assert.equal(await received("codex", full, 503), undefined);
});
