// The owner's reply to a blocked worker, from the app's reply box to the worker's client, as one state machine
// (docs/adr/0007-team-coordination-loop.md, "A blocked worker waits for somebody else"). The engine's own pieces with
// the production ClaudeChannel as the reply channel, over a folder of the test's. The test plays the plug-in by
// writing the files as claude-plugin/hooks/register.ts does: a check-in, then `takenAt`, `startedAt`, `refused`.
//
// The answer is a fact that is `sent`, then `stands` or `failed`, and both are final:
//
//   the handoff returns no id                               failed
//   the channel says waiting, or taken                      stays sent (the plug-in writes takenAt before it submits)
//   the channel says started                                stands
//   the channel says refused, expired too                   failed
//   the channel's file can't be read (half written)         stays sent, and is asked again; still so after five
//                                                           minutes, the channel removes it: failed
//   the channel no longer knows the id (file removed)       failed
//   the engine restarted                                    the same, from the ledger; an id never recorded: failed
//
// While it is `sent`, and once it `failed`, it counts for nothing: no wake-up to the worker, no turn of the run, the
// blocker still waits, and a blocker reported again isn't the owner's. Only one that `stands` answers, and it answers
// the report it was written after: a report the worker made since still waits.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { WORKER } from "./team-engine.ts";
import { leaderUnblocks, table, within } from "./team-reply-channel.ts";

// The paths on which the reply arrives, or is still on its way at the end.
table([["started"], ["taken", "started"], [], ["taken"]]);

test("a reply its channel didn't take, because the session isn't there: the handoff returns no id, and it failed", () =>
  within(async (stage) => {
    const { s } = stage;
    const was = stage.counted();
    // No check-in: the channel refuses it, and leaves no file.
    const reply = await s.integrations.get("test")!.replies!.send("worker", "Use the key in the safe.");
    assert.ok("error" in reply, JSON.stringify(reply));
    assert.deepEqual(stage.plugin.prompts(), []);
    await stage.passes();
    assert.deepEqual([stage.fact(), stage.counted()], [["failed"], was]);
    await stage.restarts();
    await stage.passes();
    assert.deepEqual([stage.fact(), stage.counted()], [["failed"], was]);
    await leaderUnblocks(stage, "no id");
  }));

for (const restart of [false, true])
  for (const word of ["started", "refused"] as const)
    test(`a reply whose file is half written when the engine reads it stays on its way, and is read again${restart ? " after a restart" : ""}: then ${word}`, () =>
      within(async (stage) => {
        const was = stage.counted();
        const id = await stage.replies();
        const whole = readFileSync(stage.plugin.file(id), "utf8");
        stage.plugin.halfWrites(id);
        await stage.passes();
        if (restart) await stage.restarts();
        await stage.passes(2);
        assert.deepEqual([stage.fact(), stage.counted()], [["sent"], was], "unreadable: asked again");
        writeFileSync(stage.plugin.file(id), whole);
        stage.plugin.says(id, word);
        await stage.passes();
        assert.deepEqual([stage.fact(), stage.counted()], word === "started" ? [["stands"], [was[0]! + 1, was[1]! + 1, 0, 0, 0]] : [["failed"], was]);
      }));

for (const word of ["started", "refused"] as const)
  test(`the channel's tidying removes a ${word} reply's file before the restarted engine's first pass: it no longer knows the id, so the reply failed`, () =>
    within(async (stage) => {
      const was = stage.counted();
      const id = await stage.replies();
      await stage.s.stop();
      stage.plugin.says(id, word);
      // Ten minutes after its last word a settled file goes (src/server.ts runs this at its first tick, and every five minutes).
      stage.s.pass(11 * 60_000);
      stage.channel.tidy();
      assert.equal(existsSync(stage.plugin.file(id)), false, "the settled file is gone");
      await stage.restarts();
      await stage.passes();
      assert.deepEqual([stage.fact(), stage.counted()], [["failed"], was]);
      await leaderUnblocks(stage, "tidied");
    }));

test("two replies in a row, the first refused and the second started: one failed, one stands, and the worker is woken once", () =>
  within(async (stage) => {
    const was = stage.counted();
    const first = await stage.replies("Wait.");
    const second = await stage.replies("Use the key in the safe.");
    assert.deepEqual(stage.fact(), ["sent", "sent"]);
    stage.plugin.says(first, "taken");
    await stage.passes(1);
    stage.plugin.says(first, "refused");
    stage.plugin.says(second, "taken");
    await stage.passes(1);
    assert.deepEqual([stage.fact(), stage.counted()], [["failed", "sent"], was]);
    stage.plugin.says(second, "started");
    await stage.passes();
    const answered = [was[0]! + 1, was[1]! + 1, 0, 0, 0];
    assert.deepEqual([stage.fact(), stage.counted()], [["failed", "stands"], answered]);
    await stage.restarts();
    await stage.passes();
    assert.deepEqual([stage.fact(), stage.counted()], [["failed", "stands"], answered], "the same files read again by another engine");
  }));

// The worker gives its task up while the reply is on its way. The call reads the channel's word first, as a report
// does, also when no pass has: what the client said by then is what became of the reply, and it stays so.
for (const [word, end] of [
  ["started", "stands"],
  ["refused", "failed"],
  ["taken", "sent"],
] as const)
  test(`the worker releases its task before a pass read that the reply was ${word}: the reply ${end === "sent" ? "is still on its way" : end}`, () =>
    within(async (stage) => {
      const { s, claim } = stage;
      const id = await stage.replies();
      stage.plugin.says(id, word);
      const answer = await s.ask(WORKER, "release_task", { claim, reason: "Not mine to do." });
      assert.notEqual(answer.ok, false, JSON.stringify(answer));
      assert.deepEqual(stage.fact(), [end]);
      await stage.passes();
      await stage.restarts();
      await stage.passes(2);
      assert.deepEqual(stage.fact(), [end]);
    }));

test("a reply whose file never becomes whole: the channel removes it in time, and then the reply failed", () =>
  within(async (stage) => {
    const was = stage.counted();
    const id = await stage.replies();
    stage.plugin.halfWrites(id);
    await stage.passes();
    assert.deepEqual([stage.fact(), stage.counted()], [["sent"], was]);
    // By the channel's own two looks at it, five minutes apart on the time it is given: no file time is read.
    const at = Date.now();
    stage.channel.tidy(at);
    assert.ok(existsSync(stage.plugin.file(id)));
    stage.channel.tidy(at + 5 * 60_000);
    assert.ok(!existsSync(stage.plugin.file(id)));
    await stage.passes();
    assert.deepEqual([stage.fact(), stage.counted()], [["failed"], was]);
    await leaderUnblocks(stage, "never whole");
  }));
