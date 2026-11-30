import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "ac-live-"));
process.env.CLAUDE_CONFIG_DIR = home;
const { claudeProcesses, lookUpStartTimes, sameStart } = await import("../src/live.ts");

const register = (name: string, v: object) => {
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", `${name}.json`), JSON.stringify(v));
};

test("a session whose pid now belongs to another program is not running", () => {
  // Both name this (living) process; only one recorded its real start time.
  register("a", { pid: process.pid, sessionId: "still-here", procStart: "134405417815847470", status: "busy" });
  register("b", { pid: process.pid, sessionId: "long-gone", procStart: "134404575024806555", status: "busy" });
  register("c", { pid: process.pid, sessionId: "no-start-recorded", status: "idle" });
  let lookUps = 0;
  const lookUp = (pids: number[]) => {
    lookUps++;
    return new Map(pids.map((p) => [p, "134405417815847471"]));
  };
  const live = claudeProcesses(lookUp);
  assert.deepEqual([...live.keys()].sort(), ["no-start-recorded", "still-here"]);
  assert.equal(live.get("still-here")?.status, "running");
  claudeProcesses(lookUp);
  assert.equal(lookUps, 1, "a living pid's start time is looked up once");
});

test("start times match within a second, and only when Windows says one", () => {
  assert.equal(sameStart("134405417815847470", "134405417825847469"), true);
  assert.equal(sameStart("134405417815847470", "134405417835847470"), false);
  assert.equal(sameStart("134405417815847470", null), false);
  assert.equal(sameStart(undefined, null), true);
});

test("Windows reports this process's start time", { skip: process.platform !== "win32" }, () => {
  const times = lookUpStartTimes([process.pid, 2 ** 31 - 2]);
  assert.match(times.get(process.pid) ?? "", /^\d{18}$/);
  assert.equal(times.get(2 ** 31 - 2), null);
});
