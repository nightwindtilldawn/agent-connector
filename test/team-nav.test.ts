// The Team page's navigation tree (web/src/team-nav.ts; docs/team-conversation.md): project, workstream, agent,
// session. What is listed under what, what a search leaves in, and what is open before the owner pressed anything,
// for a project of four sessions and for one of hundreds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { branchOpen, NAV_FOLD_FROM, navTree } from "../web/src/team-nav.ts";
import { roster } from "../web/src/team-room.ts";
import { groupRoster, type Roster, type RosterSession, type RosterWorkstream } from "../web/src/team-roster.ts";
import { teamSample } from "../web/src/team-sample.ts";

const agentName = (agent: string) => (agent === "codex" ? "Codex" : agent === "claude" ? "Claude Code" : agent);

/** A project of `streams` workstreams with `each` sessions in each, two agents by turns, and three sessions in no workstream. */
function large(streams: number, each: number): Roster {
  const workstreams: RosterWorkstream[] = Array.from({ length: streams }, (_, w) => ({
    id: `w${w}`,
    name: `Stream ${String(w).padStart(2, "0")}`,
    purpose: "",
    hiddenFromAgents: false,
    tasks: { total: 0, done: 0, blocked: 0, review: 0 },
    note: "",
    needs: 0,
  }));
  const session = (id: string, agent: string, name: string, workstream: string | null): RosterSession =>
    ({
      session: `${agent}:${id}`,
      agent,
      name,
      state: "open",
      leader: false,
      role: "Worker",
      activity: "Available",
      place: { workstream },
      whole: false,
    }) as RosterSession;
  const sessions = workstreams.flatMap((w, at) =>
    Array.from({ length: each }, (_, n) => session(`s-${at}-${n}`, n % 2 ? "codex" : "claude", `${n % 2 ? "Codex" : "Claude Code"} · Review ${at}-${n}`, w.id)),
  );
  sessions.push(session("loose-1", "codex", "Codex · Loose one", null), session("loose-2", "codex", "Codex · Loose two", null));
  return { workstreams, sessions, groups: groupRoster(workstreams, sessions) } as unknown as Roster;
}

test("every workstream is listed with its sessions under it by agent, and the sessions of no workstream come after, each once", () => {
  const team = roster(teamSample("run"));
  const tree = navTree(team, agentName);
  assert.equal(tree.searching, false);
  assert.deepEqual(
    tree.workstreams.map((b) => b.name),
    team.workstreams.map((w) => w.name),
    "every workstream, also one with nobody in it",
  );
  const listed = [...tree.workstreams, ...tree.others].flatMap((b) => b.providers.flatMap((p) => p.sessions.map((s) => s.session)));
  assert.deepEqual([...listed].sort(), team.sessions.map((s) => s.session).sort(), "each session once");
  assert.ok(tree.others.every((b) => b.workstream === null && b.listed > 0));
  for (const b of tree.workstreams) {
    assert.equal(b.count, b.listed);
    for (const p of b.providers) assert.ok(p.sessions.every((s) => s.agent === p.agent));
  }
});

test("a search keeps what every word is found in: a workstream by its name with all its sessions, a session by its name, agent, part or id", () => {
  const team = large(12, 30);
  assert.equal(team.sessions.length, 362);
  // A workstream's name keeps all of it.
  const byStream = navTree(team, agentName, "stream 07");
  assert.deepEqual(
    byStream.workstreams.map((b) => [b.id, b.listed, b.count]),
    [["w7", 30, 30]],
  );
  assert.equal(byStream.found, 31, "the workstream and its thirty sessions");
  // A session's own name, in whichever workstream.
  const one = navTree(team, agentName, "review 3-14");
  assert.deepEqual(
    one.workstreams.map((b) => [b.id, b.providers.flatMap((p) => p.sessions.map((s) => s.session))]),
    [["w3", ["claude:s-3-14"]]],
  );
  assert.equal(one.workstreams[0].count, 30, "how many it has is said whatever the search leaves");
  // Words from the workstream and from the session together, in any order and case.
  assert.equal(navTree(team, agentName, "CODEX  stream 02").workstreams[0].listed, 15);
  // Its id as its agent gave it, which is what tells two same-named sessions apart.
  assert.deepEqual(
    navTree(team, agentName, "s-11-29").workstreams.map((b) => b.providers[0].sessions[0].session),
    ["codex:s-11-29"],
  );
  // Sessions of no workstream are found too, and a workstream that has nothing found isn't listed.
  const loose = navTree(team, agentName, "loose");
  assert.deepEqual([loose.workstreams.length, loose.others.map((b) => b.listed)], [0, [2]]);
  const none = navTree(team, agentName, "nothing-is-called-this");
  assert.deepEqual([none.workstreams.length, none.others.length, none.found], [0, 0, 0]);
});

test("workstreams begin open in a small project and folded in a large one; what is selected is open, the owner's press wins, and a search opens all it found in", () => {
  const none = new Map<string, boolean>();
  const few = { searching: false, pressed: none, selected: null, sessions: NAV_FOLD_FROM - 1 };
  const many = { ...few, sessions: NAV_FOLD_FROM };
  assert.equal(branchOpen({ id: "w1" }, few), true);
  assert.equal(branchOpen({ id: "w1" }, many), false);
  assert.equal(branchOpen({ id: "w1" }, { ...many, selected: "w1" }), true);
  assert.equal(branchOpen({ id: "w2" }, { ...many, selected: "w1" }), false);
  // The owner folded the one that is selected, and opened another.
  const pressed = new Map([
    ["w1", false],
    ["w2", true],
  ]);
  assert.equal(branchOpen({ id: "w1" }, { ...many, selected: "w1", pressed }), false);
  assert.equal(branchOpen({ id: "w2" }, { ...many, pressed }), true);
  assert.equal(branchOpen({ id: "w1" }, { ...many, pressed, searching: true }), true);
});
