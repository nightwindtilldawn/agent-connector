// Part 3 of 7. This was one file, split by running time so that CI runs the parts side by side: 6 more are
// beside it (test/team-baselines.test.ts is the first), and what they share is in test/team-baselines-setup.ts.
// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a task was offered or held, in a folder of its sessions, that task is never
// completed without the owner, whoever did it.
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { claude } from "../src/agents/claude.ts";
import { codex } from "../src/agents/codex.ts";
import { deepseek } from "../src/agents/deepseek.ts";
import { grok } from "../src/agents/grok.ts";
import type { Agent } from "../src/agents/types.ts";
import { config } from "../src/config.ts";
import { WORKER, OTHER, folder, setup, quickStore, found } from "./team-baselines-setup.ts";

test("Team turned off at any moment of a look, a turn's check or a completion: nothing of Team's is written from then on", async (t) => {
  let [turnOffAt, reached] = [-1, 0];
  let off = () => {};
  quickStore(t, () => {
    if (reached++ === turnOffAt) off();
  });
  const through = async (at: number) => {
    const s = await setup(folder(t, "ac-team-off-meanwhile-"), { files: { "ignored/credentials.json": "one" } });
    const rows = () =>
      (s.parts.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'team%' ORDER BY name").all() as Array<{ name: string }>).map(
        ({ name }) => [
          name,
          ...s.parts.db
            .prepare(`SELECT * FROM ${name}`)
            .all()
            .map((r) => ({ ...r })),
        ],
      );
    let before: ReturnType<typeof rows> | undefined;
    off = () => {
      s.parts.workClaims.setSettings(s.parts.projects.contactPlacement(s.project)!.project!.id, { team: "off" });
      before = rows();
    };
    const { offer, task } = s.view();
    [turnOffAt, reached] = [at, 0];
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    const { claim } = await s.call(WORKER, "claim_task", { task, offer: offer!.id });
    s.delete("old-1.txt");
    s.write("ignored/credentials.json", " two");
    s.log(WORKER, "end");
    await s.poll();
    if (!before) await s.finish(claim);
    await s.settled();
    const moments = reached;
    [turnOffAt, reached] = [-1, 0];
    if (before) assert.deepEqual(rows(), before, `turned off at moment ${at}`);
    await s.stop();
    return moments;
  };
  const moments = await through(-1);
  assert.ok(moments > 30, String(moments));
  for (let at = 0; at < moments; at++) await through(at);
});

test("a file deleted at any moment while the rule completes its task is shown to the owner: it keeps the task open, or is a late change of the one just completed", async (t) => {
  let [deleteAt, reached] = [-1, 0];
  let act = () => {};
  const moment = () => {
    if (reached++ === deleteAt) act();
  };
  let blind = () => false;
  quickStore(t, () => {
    if (blind()) throw new Error("not now");
    moment();
  });
  const approved = async (second: false | "after") => {
    const s = await setup(folder(t, "ac-team-last-look-"), { second, moment, files: { "web/page.txt": "one" } });
    // The next task's session works in a folder of its own, so the look at that one shows nothing of this task's.
    const web = join(s.project, "web");
    s.where.set(OTHER, web);
    s.log(OTHER, undefined, { cwd: web });
    const { task } = s.view();
    const status = () => s.parts.workingState.task(task)!.status;
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    const claim = await s.claim();
    s.write("work.txt", "done\n");
    s.log(WORKER, "end");
    await s.poll();
    let open: boolean | null = null;
    act = () => {
      open = status() === "open";
      s.delete("old-1.txt");
    };
    return { s, status, finish: () => s.finish(claim), open: () => open };
  };
  const shown = (s: Awaited<ReturnType<typeof setup>>) => [s.view().needsOwner, found(s), s.view().listed?.reason ?? null];
  const late = [["late-change"], [["late-change", "files", "D old-1.txt deleted"]], "late-change"];
  const lateMoments: number[] = [];
  for (const second of [false, "after"] as const) {
    const through = async (at: number) => {
      const { s, status, finish, open } = await approved(second);
      [deleteAt, reached] = [at, 0];
      await finish();
      const moments = reached;
      deleteAt = -1;
      const came = [status(), ...shown(s)];
      const said = `${second}, at moment ${at}: ${JSON.stringify(came)}`;
      if (at < 0) assert.deepEqual(came, ["done", [], [], null], said);
      else if (status() === "open") assert.deepEqual(came.slice(1, 3), [["sensitive-change"], [["sensitive-change", "files", "D old-1.txt deleted"]]], said);
      else if (open()) assert.deepEqual(came, ["done", ...late], said);
      const kind = open() === null ? "none" : !open() ? "after" : status() === "open" ? "kept open" : "late";
      if (second && status() === "done") assert.equal(s.view(1).offer?.to, OTHER);
      await s.stop();
      return { moments, kind };
    };
    const { moments } = await through(-1);
    const kinds: string[] = [];
    for (let at = 0; at < moments; at++) kinds.push((await through(at)).kind);
    assert.deepEqual([...new Set(kinds)].sort(), ["after", "kept open", "late"], kinds.join(", "));
    lateMoments.push(kinds.filter((k) => k === "late").length);

    // The engine stops, or can't look, right after the completion: the look is made once it can be.
    const { s, status, finish } = await approved(second);
    [deleteAt, reached] = [kinds.lastIndexOf("late"), 0];
    blind = () => status() === "done";
    await finish();
    assert.deepEqual([status(), ...shown(s)], ["done", [], [], null]);
    blind = () => false;
    await s.stop();
    s.start();
    s.parts.workClaims.sweep();
    await s.settled();
    assert.deepEqual([status(), ...shown(s)], ["done", ...late], "looked at after the restart");
    s.parts.workClaims.clearMark(s.view().task, s.view().mark, "late-change");
    s.write("work.txt", "more\n");
    s.delete("old-2.txt");
    await s.baseline();
    s.parts.workClaims.sweep();
    await s.settled();
    assert.deepEqual([status(), ...shown(s)], ["done", [], [], null], "what changes from then on isn't about it");
    await s.stop();
  }
  // What is waited for on account of the next task's session comes before that look, so it leaves nothing more to be late.
  assert.equal(lateMoments[1], lateMoments[0]);
});

/**
 * How each client's logs stand and are found: by the client's own discovery, in homes of this test's own. `next` is where
 * a session can go on in a new one.
 */
function clients(t: TestContext) {
  const home = folder(t, "ac-team-homes-");
  const { claudeHome, codexHome, grokHome, dshHome } = config;
  Object.assign(config, { claudeHome: join(home, "claude"), codexHome: join(home, "codex"), grokHome: join(home, "grok"), dshHome: join(home, "dsh") });
  t.after(() => Object.assign(config, { claudeHome, codexHome, grokHome, dshHome }));
  const at = (...path: string[]) => join(home, ...path);
  const logs = at("logs");
  const listed = () => (existsSync(logs) ? readdirSync(logs).map((f) => join(logs, f)) : []);
  const projects = ["claude", "projects"];
  const days = ["codex", "sessions", "2026", "12"];
  type Client = Pick<Agent, "discover"> & { log: (id: string) => string; next: (id: string, n: number) => string };
  const kinds: Record<string, Client> = {
    "one file for each session": {
      discover: claude.discover,
      log: (id) => at(...projects, "C--one", `${id}.jsonl`),
      next: (id, n) => at(...projects, `C--one-${n}`, `${id}.jsonl`),
    },
    "a sub-agent's file": {
      discover: claude.discover,
      log: (id) => at(...projects, "C--one", `${id}.jsonl`),
      next: (id, n) => at(...projects, "C--one", id, "subagents", `agent-${n}.jsonl`),
    },
    "files by the day": {
      discover: codex.discover,
      log: (id) => at(...days, "01", `rollout-2026-12-01T10-00-00-${id}.jsonl`),
      next: (id, n) => at(...days, String(n + 2).padStart(2, "0"), `rollout-2026-12-02T10-00-00-${id}.jsonl`),
    },
    "a file that no name says anything of": { discover: listed, log: (id) => join(logs, `${id}.jsonl`), next: (_id, n) => join(logs, `notes-${n}.jsonl`) },
    "a folder for each session": {
      discover: grok.discover,
      log: (id) => at("grok", "sessions", "C%3A%5Cone", id, "updates.jsonl"),
      next: (id, n) => at("grok", "sessions", `C%3A%5Cone${n}`, id, "updates.jsonl"),
    },
    "a file for each version of the format": {
      discover: deepseek.discover,
      log: (id) => at("dsh", "sessions", "ws", id, "session.v3.jsonl"),
      next: (id, n) => at("dsh", "sessions", "ws", id, `session.v${n + 4}.jsonl`),
    },
    "a file named for another session": {
      discover: claude.discover,
      log: (id) => at(...projects, "C--one", `${id}.jsonl`),
      next: (_id, n) => at(...projects, "C--one", `0f000000-0000-4000-8000-${String(n).padStart(12, "0")}.jsonl`),
    },
  };
  return { kinds, clear: () => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

test("a turn that begins in a new log at any moment while the rule completes its task is seen by it, wherever each client keeps its logs: the task stays open, and nothing is offered after it", async (t) => {
  let [actAt, reached] = [-1, 0];
  let act = () => {};
  const moment = () => {
    if (reached++ === actAt) act();
  };
  quickStore(t, moment);
  const { kinds, clear } = clients(t);
  for (const [n, [kind, client]] of Object.entries(kinds).entries()) {
    clear();
    // At every moment for the first four, and at some for those that are found in the same way.
    const step = n < 4 ? 1 : 5;
    const s = await setup(folder(t, "ac-team-new-log-"), { second: "after", moment, client });
    const { task } = s.view();
    const status = () => s.parts.workingState.task(task)!.status;
    await s.baseline();
    s.log(WORKER, "start");
    await s.poll();
    const claim = await s.claim();
    s.write("work.txt", "done\n");
    s.log(WORKER, "end");
    await s.poll();
    // One attempt after the other: each time the worker goes on in one more log, a moment later. A log that begins with
    // a turn and has nothing of the ones before it isn't measured, so the owner is asked. Their word starts the next
    // attempt, once that turn is over. (Without its end, another that begins so soon would be a part of the same prompt.)
    for (let at = 0; ; at += step) {
      let open: boolean | null = null;
      if (at) {
        s.log(WORKER, "end");
        await s.poll();
      }
      act = () => {
        open = status() === "open";
        s.logs.set(WORKER, client.next("worker", at));
        s.log(WORKER, "start");
        // As a pass that looks at the open turns does in between: the file is registered, and not read (followTurns).
        if (at % 2) s.parts.engine.discover();
      };
      [actAt, reached] = [at, 0];
      if (at) {
        s.parts.workClaims.clearMark(task, s.view().mark, "unassessed");
        await s.poll();
        s.parts.workClaims.sweep();
        await s.settled();
      } else await s.finish(claim);
      actAt = -1;
      const said = `${kind}, at moment ${at}: ${JSON.stringify([status(), s.view().needsOwner, found(s), s.view(1).offer?.to ?? null])}`;
      if (open) assert.deepEqual([status(), s.view().needsOwner, s.view(1).offer], ["open", ["unassessed"], null], said);
      else {
        assert.deepEqual([status(), s.view(1).offer?.to], ["done", OTHER], said);
        assert.ok(at > 7, said);
        break;
      }
    }
    await s.stop();
  }
});
