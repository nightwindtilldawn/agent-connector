// Session organization end to end, on the rehearsal's 22 sessions of five providers (test/organize-world.ts): how many
// are placed, how many wrongly, how many workstreams are double, and what the owner had to do. What the agents say is
// written down there, so these numbers are of Agent Connector's part, and say nothing of a model's judgement.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { OrganizeMode } from "../src/api-types.ts";
import { workspace } from "../web/src/workspace.ts";
import { CAST, type OrganizeWorld, organizeWorld, STRANGER } from "./organize-world.ts";

const rehearse = (name: string, mode: OrganizeMode, body: (w: OrganizeWorld, streams: { checkout: string; mobile: string }) => Promise<void>) =>
  test(name, async () => {
    const root = mkdtempSync(join(tmpdir(), "ac-organize-"));
    const w = await organizeWorld(root);
    try {
      const streams = await w.before();
      w.owner.actions.length = 0;
      if (mode !== "off") w.workClaims.setSettings(w.project, { organize: mode });
      await body(w, streams);
    } finally {
      w.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
const names = ["Checkout", "Mobile app", "Documentation", "Search speed", "Launch notes"];

rehearse("Auto: every session that belongs somewhere is there, with no act of the owner's", "auto", async (w, streams) => {
  const seen: Record<string, ReturnType<OrganizeWorld["measure"]>> = {};
  await w.days(streams, (step) => {
    seen[step] = w.measure();
  });
  const m = w.measure();
  console.log(`[rehearsal] auto: ${JSON.stringify({ ...m, spent: w.spent })}`);
  assert.deepEqual([m.sessions, m.shouldHavePlace, m.placed, m.right], [22, 18, 18, 18]);
  assert.deepEqual([m.wrong, m.duplicates, m.workstreams, m.waiting], [[], 0, names, 0]);
  assert.deepEqual([w.owner.actions, w.sent], [[], []], "nothing was asked of the owner, and nobody was woken");
  // One changed its work on the way: it was in the wrong place until its records said so, and then followed them.
  assert.deepEqual(seen["the leader sorted the rest, old sessions included"].wrong, ["codex:floater"]);
  assert.equal(w.spent.overview, 2, "the leader read the overview when sessions needed a word, and not otherwise");

  const v = w.view();
  const of = (key: string) => v.sessions.find((s) => s.session === key)!;
  // Kinds that never say a word: placed by the leader or by what is known of them.
  for (const key of ["deepseek:refunds", "deepseek:indexer", "antigravity:push", "antigravity:checklist"]) assert.equal(of(key).place.by, "lead");
  assert.equal(of("antigravity:ranking").place.by, "worktree");
  // The reviewer has one place, and is shown in the other workstream it reviews for too.
  assert.deepEqual([of("codex:reviewer").place.workstream, of("codex:reviewer").also.map((a) => a.as)], [streams.checkout, ["review"]]);
  // The owner's hand holds against everything said and worked on.
  assert.deepEqual([of("claude:pinned").place.by, of("claude:pinned").place.workstream], ["owner", streams.mobile]);
  assert.deepEqual([of("codex:general").place.by, of("codex:general").place.workstream], ["owner", null]);
  assert.deepEqual([of("claude:cart").children, v.sessions.some((s) => s.session.includes("cart-"))], [2, false]);
  assert.ok(!JSON.stringify(v).includes("secret plan") && !v.sessions.some((s) => s.session === STRANGER));

  // Nothing moves again while nothing new is known, however often anybody looks.
  const { revision } = w.view();
  for (let i = 0; i < 3; i++) {
    w.pass();
    assert.equal(await w.leads(), false);
  }
  assert.equal(w.view().revision, revision);

  // The Workbench's page and Team's answer agree on every session.
  const page = workspace(
    w.workClaims.board(true),
    v.sessions.map((s) => ({ key: s.session, agent: s.agent, sessionId: s.session.split(":")[1], title: s.title, project: w.project, cwd: w.folder })) as never,
    [],
    w.workstreams.snapshot(),
    {},
    [],
    Date.now(),
    [],
    undefined,
    w.organizer.places().places,
  );
  for (const s of v.sessions) assert.equal(page.placementOf(s.session).stream ?? null, s.place.workstream, s.session);

  // What independent sessions sent is read apart from any run's, so neither fills the other's page.
  const runs = new Set(
    w.db
      .prepare("SELECT task FROM team_run_tasks")
      .all()
      .map((t) => t.task),
  );
  const own = w.workClaims.projectUpdates(w.project, 3);
  assert.ok(runs.size > 0 && own.updates.length === 3 && own.more > 0);
  assert.ok(w.workClaims.projectUpdates(w.project, 500).updates.every((u) => !runs.has(u.task)));

  // Everything automatic can be taken back at once, and is not tried again.
  const undone = w.organizer.decide({ project: w.project, action: "undo", ids: "all", revision });
  assert.deepEqual([undone.skipped, w.view().sessions.filter((s) => s.place.id !== null).length], [[], 0]);
  w.pass();
  assert.equal(w.view().sessions.filter((s) => s.place.id !== null).length, 0);
});

rehearse("a leader reads no private words: no first message, no other project, no hidden workstream", "auto", async (w, streams) => {
  w.teamPlans.describeWorkstream(streams.mobile, { hideFromAgents: true });
  w.pass();
  const read = JSON.stringify(await w.call("claude:lead", "team_overview"));
  for (const [key, c] of Object.entries(CAST).filter(([, x]) => x.rank === 2)) assert.ok(!read.includes(c.title), key);
  assert.ok(!read.includes("secret plan") && !read.includes(STRANGER) && !read.includes(streams.mobile) && !read.includes("Mobile app"));
  assert.ok(read.includes("Release checklist"), "a name somebody gave is shown");
});

rehearse("Suggest: nothing moves until the owner says so, once, and nothing is suggested twice under two names", "suggest", async (w, streams) => {
  const { placed } = w.measure();
  await w.days(streams);
  const before = w.measure();
  console.log(`[rehearsal] suggest, before the owner: ${JSON.stringify(before)}`);
  // One more than at the start: it holds a task elsewhere now, which is no suggestion.
  assert.deepEqual([before.placed, before.workstreams], [placed + 1, names.slice(0, 2)]);
  const { waiting } = w.view();
  assert.deepEqual([...new Set(waiting.flatMap((x) => (x.create ? [x.create.name.toLowerCase()] : [])))].sort(), [
    "documentation",
    "launch notes",
    "search speed",
  ]);
  const answer = w.organizer.decide({ project: w.project, action: "approve", ids: waiting.map((x) => x.id) });
  assert.deepEqual([answer.done, answer.skipped], [waiting.length, []]);
  const m = w.measure();
  console.log(`[rehearsal] suggest, after one approval: ${JSON.stringify(m)}`);
  assert.deepEqual([m.right, m.wrong, m.duplicates, m.workstreams, m.missing], [17, [], 0, names, ["antigravity:ranking"]]);
  // Where the owner's approval put one session of a worktree, the other is suggested next.
  w.pass();
  assert.deepEqual(
    w.view().waiting.map((x) => [x.session, x.by]),
    [["antigravity:ranking", "worktree"]],
  );
});

rehearse("Off, as every project is until its owner changes it: nothing is placed, asked or written", "off", async (w) => {
  const { revision } = w.view();
  assert.equal(w.pass(), false);
  const read = await w.call("claude:manual", "list_tasks");
  assert.equal(read.organization, undefined);
  await assert.rejects(w.call("claude:manual", "organize_sessions", { sessions: [{ purpose: "Docs" }] }), /organiz/);
  assert.deepEqual([w.view().revision, w.view().waiting, w.view().workstreams.length], [revision, [], 2]);
});
