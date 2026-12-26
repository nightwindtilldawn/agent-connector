// Part 6 of 7. This was one file, split by running time so that CI runs the parts side by side: 6 more are
// beside it (test/team-baselines.test.ts is the first), and what they share is in test/team-baselines-setup.ts.
// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a task was offered or held, in a folder of its sessions, that task is never
// completed without the owner, whoever did it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WORKER, OTHER, wait, folder, git, setup, found, failingLooks, beside, together } from "./team-baselines-setup.ts";

/** Numbers that look random and are the same on every run: a failure names its seed. */
function seeded(seed: number) {
  let x = seed * 2654435761 + 1;
  const next = () => {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x6d2b79f5) | 0;
    return ((x ^ (x >>> 13)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] };
}

/** Each is a real engine, folder and git store, so only a few run here. */
const SEEDS = 16;
/** Sequences beyond those in which whoever has to do with the task visits two other checkouts in a turn, and returns. */
const VISITS = 4;
/** And those in which all that goes is a file git tracks and the snapshots leave out. */
const DATABASES = 2;
/** Where each of the two sessions works: the project's own folder, folders in it, a linked worktree beside it and a folder in that. */
const PLACES = ["project", "project/web", "project/billing", "tree", "tree/web"];
const ANY = [
  ...["baseline", "baseline", "start", "start", "claim", "claim", "poll", "poll", "change", "delete", "left out", "end", "untimed", "clock", "stop"],
  ...["put back", "put back", "goes", "look fails", "database"],
];
/** The snapshots leave it out, and git tracks it: it can change, and not go. */
const DATABASE = "data/catalog.sqlite";
const HANDS = ["refuse", "give back", "hand over", "hand over"];

test("whatever the order of offers, refusals, hand-overs, moves, looks made and failed, marks, reads, new logs, changes also put back, clock steps and engine stops: a sensitive change or a deletion while the task is offered or held, in anyone's turn or in none, never completes it without the owner", async (t) => {
  let shift = 0;
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + shift);
  const ends = { done: 0, unassessed: 0, files: 0 };
  const seen = {
    offered: 0,
    held: 0,
    handed: 0,
    others: 0,
    nobodys: 0,
    untimed: 0,
    inside: 0,
    outside: 0,
    tree: 0,
    putBack: 0,
    moved: 0,
    failed: 0,
    unread: 0,
    visited: 0,
    database: 0,
    newLog: 0,
    newLogLate: 0,
  };
  const looks = failingLooks(t);
  for (let seed = 1; seed <= SEEDS + VISITS + DATABASES; seed++) {
    const database = seed > SEEDS + VISITS;
    const visits = seed > SEEDS && !database;
    const { next, pick } = seeded(seed);
    /** For the logs alone, so that all the rest of a sequence is what it is without them. */
    const logs = seeded(seed + 1000);
    let during = () => {};
    shift = looks.fails = 0;
    const root = folder(t, "ac-team-orders-");
    const at = new Map([WORKER, OTHER].map((session) => [session, pick(PLACES)]));
    const s = await setup(root, {
      files: { "web/page.ts": "one\n", "web/old.txt": "old\n", "billing/ledger.ts": "one\n", [DATABASE]: "one\n" },
      repository: "project",
      tree: true,
      where: Object.fromEntries([...at].map(([session, place]) => [session, join("..", place)])),
      moment: () => during(),
    });
    s.moves = next() < 0.6 || visits;
    if (visits) git(s.project, "worktree", "add", "-q", "--detach", "../other");
    // A quarter of them have no clock step, no stop, no turn over at once and nothing sensitive: they show that the rule does complete. In
    // another quarter one act alone needs the owner, so nothing else can hide that it was missed.
    const [calm, lone] = [seed % 4 === 0 && !visits && !database, seed % 4 === 1 || visits || database];
    const needs: string[] = [];
    const did: string[] = [];
    const inTurn = new Set<string>();
    /** What was deleted in a checkout visited, and is put back once the turn is over. */
    const later: Array<() => void> = [];
    let running = true;
    let old = 0;
    let sensitive = false;
    /** Who has to do with the task: whoever it is offered to, or whoever holds it. Kept for while the engine is down. */
    let whose = { by: "", held: false };
    const look = () => {
      const v = s.view();
      whose = v.claim?.state === "active" ? { by: v.claim.session, held: true } : { by: v.offer?.state === "pending" ? v.offer.to : "", held: false };
      return v;
    };
    look();
    /** The place its client has a session in by now, where the log of it still names another. */
    const gone = new Map<string, string>();
    /**
     * The checkout of whoever has to do with the task: what changes in the other one is about somebody else. For a
     * session that is by now elsewhere than its log says, either.
     */
    const checkout = () => {
      const now = gone.get(whose.by);
      return (now && next() < 0.6 ? now : (at.get(whose.by) ?? "project")).split("/")[0];
    };
    const changes = (path: string, how: "delete" | "write", where = checkout()) => {
      const file = join("..", where, path);
      if (how === "write") s.write(file, `${did.length}\n`);
      else if (existsSync(join(s.project, file))) s.delete(file);
      else return false;
      if (whose.by && how === "delete") seen[`${where}/${path}`.startsWith(`${at.get(whose.by)}/`) ? "inside" : "outside"]++;
      if (whose.by && where === "tree") seen.tree++;
      if (whose.by && gone.has(whose.by) && where === gone.get(whose.by)!.split("/")[0] && where !== at.get(whose.by)!.split("/")[0]) seen.moved++;
      return true;
    };
    /** The owner names a session for the task, and it is offered to it. */
    const name = async (session: string) => {
      await s.parts.workClaims.readWaiting([session]);
      s.parts.teamRuns.setAgent(s.view().task, session);
      await s.settled();
    };
    const step = async (act: string, session = pick([WORKER, WORKER, OTHER])) => {
      const note = act === "baseline" || act === "start" || act === "end" ? `${act} ${session.slice(5)}` : act;
      const goes = logs.pick([WORKER, OTHER]);
      // (A turn whose end stands in another log than its start isn't measured, and is the owner's.)
      if (logs.next() < 0.15 && !(calm && inTurn.has(goes))) {
        s.goesOn(goes);
        did.push(`${goes.slice(5)} goes on in a new log`);
        seen.newLog++;
      }
      if (act === "baseline" && running) {
        // Most are waited for, as a delivery does. A turn can begin before one is finished all the same.
        if (calm || next() < 0.8) await s.baseline(session);
        else void s.parts.teamBaselines.baselineFor(session, s.project);
      } else if (act === "start" && !inTurn.has(session)) {
        s.log(session, "start");
        inTurn.add(session);
      } else if (act === "end" && inTurn.has(session)) {
        if (calm) await wait(2);
        s.log(session, "end");
        inTurn.delete(session);
        await wait(2);
      } else if (act === "poll" && running) {
        // (A turn that is over before its first snapshot was taken isn't measured, and is the owner's.)
        if (next() < 0.7 || calm) await s.poll();
        else s.parts.engine.poll();
      } else if (act === "claim" && running && look().offer?.state === "pending") await s.claim();
      else if (act === "refuse" && running && look().offer?.state === "pending") await s.call(whose.by, "release_task", { offer: s.view().offer!.id });
      else if (act === "give back" && running && look().claim?.state === "active")
        await s.call(whose.by, "release_task", { claim: s.view().claim!.id, reason: "Not now." });
      else if (act === "hand over" && running) {
        const to = s.view().reservedFor === WORKER ? OTHER : WORKER;
        const claim = look().claim;
        if (claim?.state === "active") s.parts.workClaims.revokeClaim(claim.id);
        await name(to);
        seen.handed++;
      } else if (act === "change") {
        const where = checkout();
        const path = pick(["work.txt", "web/page.ts", DATABASE]);
        // Written again after it went, before any look, it was never seen to be gone.
        changes(path !== DATABASE || existsSync(join(s.project, "..", where, path)) ? path : "work.txt", "write", where);
      } else if (act === "delete" || act === "left out") {
        const inWeb = next() < 0.2 && changes("web/old.txt", "delete");
        const other = act === "delete" ? `old-${old}.txt` : pick([".env.local", "ignored/credentials.json", "keys/server.key", "billing/ledger.ts"]);
        const path = act === "delete" && inWeb ? "web/old.txt" : other;
        if (act === "left out") changes(path, "write");
        else if (!inWeb && changes(path, "delete")) old++;
        if (whose.by) {
          sensitive = true;
          needs.push(path);
          seen[inTurn.has(whose.by) ? (whose.held ? "held" : "offered") : inTurn.size ? "others" : "nobodys"]++;
        }
      } else if (act === "database") {
        if (!changes(DATABASE, "delete")) return;
        if (whose.by) {
          sensitive = true;
          needs.push(DATABASE);
          seen.database++;
        }
      } else if (act === "put back") {
        // Gone, seen by a look on the way to somebody there, and back again. That is no look at a session's folder
        // where the engine can't tell where its client has it.
        const [where, by] = [checkout(), whose.by];
        const path = `old-${old++}.txt`;
        const file = join(s.project, "..", where, path);
        const said = readFileSync(file);
        if (!by || !running) return;
        s.delete(join("..", where, path));
        const looked = await s.parts.teamBaselines.baselineFor(pick([WORKER, OTHER]), join(s.project, "..", where));
        writeFileSync(file, said);
        if (looked) {
          sensitive = true;
          needs.push(path);
          seen.putBack++;
        }
      } else if (act === "visits") {
        // Its client has it in a second and a third checkout, one after the other, and back where it was. In one of them
        // the file is put back before it leaves, which a message there sees, and in the other after the turn's end.
        const home = s.now.get(session);
        const own = (gone.get(session) ?? at.get(session)!).split("/")[0];
        const [first, second] = ["project", "tree", "other"].filter((place) => place !== own);
        for (const [place, now] of [
          [first, seed % 2 === 0],
          [second, seed % 2 !== 0],
        ] as const) {
          s.now.set(session, join(s.project, "..", place));
          await s.baseline(session);
          const path = `old-${old++}.txt`;
          const file = join(s.project, "..", place, path);
          const said = readFileSync(file);
          rmSync(file);
          if (now) {
            await s.baseline(session);
            writeFileSync(file, said);
          } else later.push(() => writeFileSync(file, said));
          needs.push(path);
          seen.visited++;
        }
        if (home) s.now.set(session, home);
        else s.now.delete(session);
        sensitive = true;
      } else if (act === "goes" && !gone.has(session) && (s.moves || whose.by !== session)) {
        // Where a client can't tell it at any time, its sessions stay where they were listed. The engine learns of it
        // before the session does anything there.
        gone.set(session, pick(PLACES));
        s.now.set(session, join(s.project, "..", gone.get(session)!));
        if (running) {
          s.parts.workClaims.sweep();
          await s.baseline(session);
        }
      } else if (act === "look fails") {
        looks.fails++;
        seen.failed++;
      } else if (act === "untimed" && !inTurn.has(whose.by) && whose.by) {
        // A whole turn whose marks tell no time.
        for (const phase of ["start", "end"] as const) s.log(whose.by, phase, { at: undefined });
        sensitive = true;
        seen.untimed++;
      } else if (act === "clock") {
        const by = pick([-60_000, -3_000, -400, 5_000]);
        shift += by;
        did.push(`by ${by}`);
      } else if (act === "stop") {
        if (running) await s.stop();
        else s.start();
        running = !running;
      } else return;
      did.push(note);
      if (running) look();
    };
    if (calm) {
      // With one hand-over in half of them, after a turn of the first session that changed something harmless.
      // Once nobody has to do with the task a file goes, and the first look before the next offer fails.
      const early = ["baseline", "start", "change", "poll", "end", "poll", "refuse", "baseline", "delete", "look fails", "hand over"];
      if (seed % 8) for (const act of early) await step(act, WORKER);
      const by = whose.by;
      for (const act of ["baseline", "start", pick(["poll", "change"]), "claim", "change", "poll", "change", "end"]) await step(act, by);
    } else if (lone) {
      // Offered to the first session, or to the other one, which its client has somewhere else by then.
      if (seed % 8 === 1) for (const act of ["baseline", "refuse", "baseline", "goes", "hand over"]) await step(act, act === "goes" ? OTHER : WORKER);
      const by = whose.by;
      const acts = ["baseline", "start", "poll", pick(["poll", "change"]), "claim", "change", "poll", "change", "end"];
      const one = database ? "database" : pick(["put back", "put back", "delete", "left out"]);
      acts.splice((visits ? 2 : 3) + Math.floor(next() * (visits ? 7 : 5)), 0, visits ? "visits" : one);
      for (const act of acts) await step(act, by);
      if (visits) await s.poll();
      for (const back of later) back();
    } else {
      const acts = seed % 2 ? ANY : [...ANY, ...HANDS];
      for (let i = 0; i < 18; i++) await step(pick(acts));
      if (!running) await step("stop");
      if (next() < 0.4) {
        // No look can be made for a time: nobody is offered the task, and the owner is shown why.
        looks.fails = Number.POSITIVE_INFINITY;
        await step("hand over");
        for (const later of [0, 11 * 60_000]) {
          shift += later;
          s.parts.workClaims.sweep();
          await s.settled();
        }
        const v = s.view();
        assert.deepEqual([v.offer, v.claim?.state === "active", v.listed?.reason], [null, false, "folder-unread"], `seed ${seed}: ${did.join(", ")}`);
        seen.unread++;
      }
      looks.fails = 0;
      s.parts.workClaims.sweep();
      await s.settled();
      look();
      if (!whose.by) await step("hand over");
      // Always one more act in a turn of the session it is offered to or held by, at any distance from the marks and the
      // reads around it.
      const by = whose.by;
      // In some, the other session does it, in a turn of its own that is no part of this task.
      if (next() < 0.4)
        for (const act of ["start", pick(["poll", "change"]), pick(["delete", "left out"]), "end"]) await step(act, by === WORKER ? OTHER : WORKER);
      if (!inTurn.has(by) && next() < 0.7) await step("baseline", by);
      const between = [pick(["poll", "change", "clock"]), pick(["delete", "left out", "change"]), pick(["poll", "change"])];
      for (const act of ["start", ...between, "claim", "end"]) await step(act, by);
      // Nothing is completed while anybody's turn is open.
      for (const other of [...inTurn]) await step("end", other);
      if (next() < 0.4 && look().claim?.state === "active") for (const act of ["poll", "hand over", "claim"]) await step(act);
      if (look().claim?.state !== "active") await step("claim");
      if (look().claim?.state !== "active") for (const act of ["hand over", "claim"]) await step(act);
    }
    // In half of them its holder begins one more turn meanwhile, in a new log. Nothing is completed then before it is over.
    const task = s.view().task;
    const holder = s.view().claim!.session;
    let began = false;
    let left = logs.next() < 0.5 ? Math.floor(logs.next() * 6) : Number.POSITIVE_INFINITY;
    during = () => {
      if (left-- !== 0 || s.parts.workingState.task(task)!.status !== "open") return;
      began = true;
      s.goesOn(holder);
      s.log(holder, "start");
      did.push(`${holder.slice(5)} begins a turn in a new log while it is decided`);
      seen.newLogLate++;
    };
    let status = await s.finish(s.view().claim!.id);
    during = () => {};
    if (began) {
      assert.equal(status, "open", `seed ${seed}: ${did.join(", ")}`);
      s.log(holder, "end");
      await s.poll();
      await s.turns.reconcile();
      s.parts.workClaims.sweep();
      await s.settled();
      status = s.parts.workingState.task(task)!.status;
      assert.ok(!s.view().needsOwner.includes("late-change"), `seed ${seed}: ${did.join(", ")}`);
    }
    const said = `seed ${seed}, in ${[...at.values()].join(" and ")}: ${did.join(", ")}: ${JSON.stringify(found(s))}`;
    if (sensitive) assert.equal(status, "open", said);
    if (lone) assert.deepEqual([needs.length, needs.filter((path) => !JSON.stringify(found(s)).includes(path))], [visits ? 2 : 1, []], said);
    if (calm) assert.equal(status, "done", said);
    if (status === "done") ends.done++;
    else {
      // It is the owner's, or it waits for a turn whose end the records don't know: a clock set back put it before its start.
      const open = s.parts.db.prepare("SELECT session, started_at FROM turn_records WHERE ended IS NULL").all();
      assert.ok(s.view().needsOwner.length || (open.length && did.includes("clock")), `${said}: it waits, and the owner isn't asked`);
      for (const [reason, end] of [
        ["sensitive-change", "files"],
        ["unassessed", "unassessed"],
      ] as const)
        if (found(s).some((f) => f[0] === reason)) ends[end]++;
    }
    await s.stop();
  }
  const reached = { ...ends, ...seen };
  assert.ok(Object.values(reached).every(Boolean), `the sequences reach each of these: ${JSON.stringify(reached)}`);
});

for (const [name, how] of [
  ["it is still there", {}],
  ["it went to another folder before the worker's turn was over", { moves: true }],
  ["its turn ends there with no model call logged meanwhile, as one the owner stops", { quiet: true }],
  ["its turn began before the engine was restarted, and goes on", { quiet: true, restart: true, goesOn: true }],
  ["its log is read only after the worker's turn was measured, as one of a new session is", { late: true }],
] as Array<[string, { moves?: true; quiet?: true; restart?: true; goesOn?: true; late?: true }]>)
  test(`a task is unassessed when another session worked in the worker's folder during its turn, but for the files its own calls named: ${name}`, async (t) => {
    for (const tool of [undefined, "edit work.txt"]) {
      const root = folder(t, "ac-team-beside-");
      const s = await setup(root);
      const away = join(root, "elsewhere");
      mkdirSync(away);
      const work = () => {
        s.write("work.txt", "the worker's\n");
        s.write("others.txt", "the other session's\n");
      };
      const { claim, read } = await together(s, { ...how, moves: how.moves && away }, work, tool);
      await read();
      assert.equal(await s.finish(claim), "open", "the rule completed it with the other session's change taken for the worker's own");
      assert.deepEqual(beside(s), [["unassessed", "shared-folder", WORKER, tool ? ["others.txt"] : ["others.txt", "work.txt"]]]);
      await s.stop();
    }
  });
