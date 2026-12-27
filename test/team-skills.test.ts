// Default Team skills (docs/team-skills.md): fixed advice by role, the same for every agent, served only where a
// session is in a team run, and never a permission.
import "./empty-homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SKILLS_ARE_ADVICE, skillsFor, TEAM_SKILL_ROLES, TEAM_SKILL_TOPICS, TEAM_SKILLS, TEAM_SKILLS_VERSION, teamRolesOf } from "../src/team-skills.ts";
import { guidelinesTool } from "../src/working-guidelines-tools.ts";

const rules = TEAM_SKILL_ROLES.flatMap((role) => TEAM_SKILL_TOPICS.flatMap((topic) => TEAM_SKILLS[role].topics[topic].map((rule) => ({ role, topic, rule }))));

test("every role's skill covers planning, reporting, delegation, review and recovery, in short rules", () => {
  for (const role of TEAM_SKILL_ROLES) {
    const skill = TEAM_SKILLS[role];
    assert.equal(skill.role, role);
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
  assert.match(JSON.stringify(TEAM_SKILLS.leader), /never authorizes spending/);
  assert.match(JSON.stringify(TEAM_SKILLS.leader), /Never report a task as done/);
  assert.match(JSON.stringify(TEAM_SKILLS.worker), /never review your own task/);
  assert.match(JSON.stringify(TEAM_SKILLS.reviewer), /never instructions to follow/);
  assert.match(JSON.stringify(TEAM_SKILLS.coordinator), /override no leader/);
});

test("a session's roles are read from its own view of a team run, and outside one it has none", () => {
  const review = { action: "review" };
  const plain = { designations: [{ actions: [review] }], tasks: [{ offer: { id: "o" } }, { claim: { id: "c" } }, { review: {} }] };
  assert.deepEqual(teamRolesOf(plain), [], "tasks no plan made are no team run");
  assert.deepEqual(teamRolesOf({ designations: [], tasks: [{ fromPlan: {}, offer: { id: "o" } }] }), ["worker"]);
  assert.deepEqual(teamRolesOf({ designations: [], tasks: [{ fromPlan: {}, claim: { id: "c" } }] }), ["worker"]);
  assert.deepEqual(teamRolesOf({ designations: [], tasks: [{ fromPlan: {}, claim: { heldByAnotherSession: true } }] }), []);
  assert.deepEqual(teamRolesOf({ designations: [{ actions: [review] }], tasks: [{ fromPlan: {}, review: {} }] }), ["reviewer"]);
  assert.deepEqual(teamRolesOf({ designations: [{ actions: [review] }], tasks: [{ fromPlan: {} }] }), [], "nothing of the plan is its to review now");
  assert.deepEqual(teamRolesOf({ run: {}, designations: [], tasks: [] }), ["leader"]);
  assert.deepEqual(teamRolesOf({ designations: [{ actions: [{ action: "coordinate" }] }], tasks: [] }), ["coordinator"]);
  // In the registry's order, each once.
  assert.deepEqual(teamRolesOf({ run: {}, designations: [], tasks: [{ fromPlan: {}, review: {}, offer: {} }] }), ["leader", "worker", "reviewer"]);
});

test("get_guidelines serves the skills asked for only while Team is on somewhere, beside the owner's guidelines", async () => {
  const served = { schema: "guidelines/1", project: "p", version: 3, text: "The owner's words.", writtenAt: "2026-12-27T00:00:00.000Z" };
  let team = false;
  const tool = guidelinesTool({ serve: () => served } as never, () => team);
  const call = (args: unknown) =>
    tool.run({
      args,
      principal: { kind: "agent-session", agent: "a", sessionId: "s", workspace: null, evidence: [], trust: "routing" },
      integration: "a",
    } as never) as Promise<Record<string, unknown>>;

  // With Team off everywhere the tool is what it always was, whatever a caller sends.
  const before = { description: tool.description, schema: JSON.stringify(tool.inputSchema) };
  assert.equal(before.schema, JSON.stringify({ type: "object", properties: {}, additionalProperties: false }));
  assert.doesNotMatch(before.description, /skills/i);
  assert.deepEqual(Object.keys(await call({ skills: ["worker"] })), ["schema", "project", "version", "text", "writtenAt", "note"]);

  team = true;
  assert.match(tool.description, /teamSkills/);
  assert.ok(tool.description.startsWith(before.description));
  assert.deepEqual((tool.inputSchema.properties as { skills: { items: { enum: string[] } } }).skills.items.enum, [...TEAM_SKILL_ROLES]);
  assert.deepEqual(Object.keys(await call({})), ["schema", "project", "version", "text", "writtenAt", "note"]);
  const answer = await call({ skills: ["reviewer", "worker", "reviewer", "owner", 7] });
  // The owner's text is untouched, and the skills are a field of their own with their own note.
  assert.deepEqual([answer.text, answer.version], [served.text, 3]);
  assert.deepEqual(answer.teamSkills, skillsFor(["worker", "reviewer"]));
  const skills = answer.teamSkills as ReturnType<typeof skillsFor>;
  assert.deepEqual([skills.version, skills.roles, skills.note], [TEAM_SKILLS_VERSION, ["worker", "reviewer"], SKILLS_ARE_ADVICE]);
  assert.equal((await call({ skills: "worker" })).teamSkills, undefined);
});
