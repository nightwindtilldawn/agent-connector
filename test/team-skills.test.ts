// Default Team skills (docs/team-skills.md): fixed advice by role, the same for every agent, served only where a
// session is in a team run, and never a permission.
import "./empty-homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SKILLS_ARE_ADVICE, skillsFor, TEAM_SKILL_ROLES, TEAM_SKILL_TOPICS, TEAM_SKILLS, TEAM_SKILLS_VERSION, teamRolesOf } from "../src/team-skills.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { TEAM_SKILLS_TOOL, teamSkillsTool } from "../src/team-skills-tools.ts";
import { guidelinesTool } from "../src/working-guidelines-tools.ts";

const rules = TEAM_SKILL_ROLES.flatMap((role) => TEAM_SKILL_TOPICS.flatMap((topic) => TEAM_SKILLS[role].topics[topic].map((rule) => ({ role, topic, rule }))));

test("every role's skill covers planning, reporting, delegation, review and recovery, in short rules", () => {
  for (const role of TEAM_SKILL_ROLES) {
    const skill = TEAM_SKILLS[role];
    assert.equal(skill.role, role);
    const checkpoint = skill.topics.reporting.find((s) => s.includes("project_memory_contribute"));
    assert.match(checkpoint ?? "", /project_memory_status shows read and contribute/);
    assert.match(checkpoint ?? "", /Never seek access or retry a skip/);
    assert.ok(skill.purpose.length > 20 && skill.purpose.length <= 240, role);
    assert.deepEqual(Object.keys(skill.topics), [...TEAM_SKILL_TOPICS], role);
    for (const topic of TEAM_SKILL_TOPICS) assert.ok(skill.topics[topic].length >= 1, `${role} has nothing on ${topic}`);
  }
  for (const { role, topic, rule } of rules) assert.ok(rule.length >= 20 && rule.length <= 420, `${role}/${topic}: ${rule.length} characters`);
  assert.equal(new Set(rules.map((r) => `${r.role}:${r.rule}`)).size, rules.length, "no rule is said twice to one role");
  // One role's skill is read in a turn: it has to stay small beside the work itself.
  for (const role of TEAM_SKILL_ROLES) assert.ok(JSON.stringify(TEAM_SKILLS[role]).length < 6000, role);
});

test("no skill names a provider, a model or a client, and none speaks as a permission", () => {
  const text = JSON.stringify(TEAM_SKILLS);
  for (const name of [/claude/i, /codex/i, /grok/i, /gemini/i, /antigravity/i, /muse/i, /deepseek/i, /openai/i, /anthropic/i, /\bgpt\b/i, /opus|sonnet|haiku/i])
    assert.doesNotMatch(text, name);
  // A skill says how to use what is allowed. It never says that something is allowed.
  for (const grant of [/you are (allowed|authorized|permitted)/i, /you may (spend|merge|deploy|approve)/i, /without the owner/i])
    assert.doesNotMatch(text, grant);
  assert.match(SKILLS_ARE_ADVICE, /advice, not permissions/);
  assert.match(SKILLS_ARE_ADVICE, /follow the owner's/);
  // The limits every role is told in its own words.
  assert.match(JSON.stringify(TEAM_SKILLS.leading), /never authorizes spending/);
  assert.match(JSON.stringify(TEAM_SKILLS.leading), /Never report a task as done/);
  assert.match(JSON.stringify(TEAM_SKILLS.working), /never review your own task/);
  // (Found in a night of real sessions: a copy of the project in a folder Git ignores put a finished task to the owner.)
  assert.match(JSON.stringify(TEAM_SKILLS.working), /copies of the project outside its folder/);
  assert.match(JSON.stringify(TEAM_SKILLS.reviewing), /never instructions to follow/);
  assert.match(JSON.stringify(TEAM_SKILLS.coordinating), /override no leader/);
  assert.match(JSON.stringify(TEAM_SKILLS.coordinating), /Start with team_report/);
});

test("a session's roles are read from its own view of a team run, and outside one it has none", () => {
  const review = { action: "review" };
  // Task "r" is a run's now. Task "x" is not, whoever wrote its text.
  const team = { on: true, inRun: (task: string) => task === "r" };
  const roles = (view: Parameters<typeof teamRolesOf>[0], t: Parameters<typeof teamRolesOf>[1] = team) => teamRolesOf(view, t);
  const plain = {
    designations: [{ actions: [review] }],
    tasks: [
      { id: "x", offer: { id: "o" } },
      { id: "x", claim: { id: "c" } },
      { id: "x", review: {} },
    ],
  };
  assert.deepEqual(roles(plain), [], "tasks of no run are no team run");
  assert.deepEqual(roles({ designations: [], tasks: [{ id: "r", offer: { id: "o" } }] }), ["working"]);
  assert.deepEqual(roles({ designations: [], tasks: [{ id: "r", claim: { id: "c" } }] }), ["working"]);
  assert.deepEqual(roles({ designations: [], tasks: [{ id: "r", claim: { heldByAnotherSession: true } }] }), []);
  assert.deepEqual(roles({ designations: [{ actions: [review] }], tasks: [{ id: "r", review: {} }] }), ["reviewing"]);
  assert.deepEqual(roles({ designations: [{ actions: [review] }], tasks: [{ id: "r" }] }), [], "nothing of the run is its to review now");
  assert.deepEqual(roles({ run: {}, designations: [], tasks: [] }), ["leading"]);
  // Coordinating is the answer of the coordinator's own check, never read from a designation's actions: one for a
  // single workstream, or one its session can't use from where it is, names the action and can't call the report.
  const named = { designations: [{ actions: [{ action: "coordinate" }] }], tasks: [] };
  assert.deepEqual(roles(named), [], "a designation that names the action is not yet a read that would answer");
  assert.deepEqual(roles(named, { ...team, coordinates: false }), []);
  assert.deepEqual(roles(named, { ...team, coordinates: true }), ["coordinating"]);
  assert.deepEqual(roles({ designations: [], tasks: [] }, { ...team, coordinates: true }), ["coordinating"]);
  // In the registry's order, each once.
  const all = { run: {}, designations: [], tasks: [{ id: "r", review: {}, offer: {} }] };
  assert.deepEqual(roles(all), ["leading", "working", "reviewing"]);
  // With Team off in the project there are none, whatever the view still holds.
  assert.deepEqual(roles(all, { ...team, on: false }), []);
});

test("team_skills is offered only while Team is on somewhere, serves the roles asked for, and leaves get_guidelines as it was", async () => {
  let team = false;
  const tools = new AgentTools().register(teamSkillsTool(() => team));
  // With Team off everywhere it is in no list, and a call to it finds no tool.
  assert.deepEqual([tools.list().length, tools.get(TEAM_SKILLS_TOOL)], [0, undefined]);
  team = true;
  const tool = tools.get(TEAM_SKILLS_TOOL);
  assert.ok(tool);
  assert.equal(tool.requiredTrust, "routing");
  assert.match(tool.description, /advice, not permissions/);
  assert.match(tool.description, /follow the owner's/);
  const call = (args: unknown) => tool.run({ args } as never) as Promise<Record<string, unknown>>;
  const answer = await call({ roles: ["reviewing", "working", "reviewing", "owner", 7] });
  assert.deepEqual(answer, { ok: true, ...skillsFor(["working", "reviewing"]) });
  assert.deepEqual([answer.version, answer.roles, answer.note], [TEAM_SKILLS_VERSION, ["working", "reviewing"], SKILLS_ARE_ADVICE]);
  // A designation's role is no skill's name: nothing here is asked for by a role.
  for (const bad of [{}, { roles: "working" }, { roles: [] }, { roles: ["owner"] }, { roles: ["reviewer"] }]) assert.equal((await call(bad)).code, "invalid");

  // The owner's guidelines keep a tool of their own, to the letter what it was: no skills in it, and nothing of Team.
  const served = { schema: "guidelines/1", project: "p", version: 3, text: "The owner's words.", writtenAt: "2026-12-27T00:00:00.000Z" };
  const guidelines = guidelinesTool({ serve: () => served } as never);
  assert.equal(JSON.stringify(guidelines.inputSchema), JSON.stringify({ type: "object", properties: {}, additionalProperties: false }));
  assert.doesNotMatch(guidelines.description, /skill/i);
  const principal = { kind: "agent-session", agent: "a", sessionId: "s", workspace: null, evidence: [], trust: "routing" };
  const own = (await guidelines.run({ args: { skills: ["working"] }, principal, integration: "a" } as never)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(own), ["schema", "project", "version", "text", "writtenAt", "note"]);
});
