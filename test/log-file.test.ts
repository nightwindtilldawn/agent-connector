// The engine's debugging log: what the console prints also goes to engine.log, unless it is turned off, and the log
// never stops the program that writes to it.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logToFile } from "../src/log-file.ts";
import { tempDir } from "./temp-dir.ts";

const LEVELS = ["log", "warn", "error"] as const;
/** What reached the console itself. logToFile wraps whatever is there, so these stand in for it during a test. */
let printed: unknown[][] = [];
let restore = () => {};

beforeEach(() => {
  const setting = process.env.AGENT_CONNECTOR_LOG;
  const real = LEVELS.map((level) => console[level]);
  printed = [];
  for (const level of LEVELS) console[level] = (...args: unknown[]) => void printed.push([level, ...args]);
  delete process.env.AGENT_CONNECTOR_LOG;
  restore = () => {
    for (const [i, level] of LEVELS.entries()) console[level] = real[i];
    if (setting === undefined) delete process.env.AGENT_CONNECTOR_LOG;
    else process.env.AGENT_CONNECTOR_LOG = setting;
  };
});
afterEach(() => restore());

test("what the console prints is also kept in engine.log, with its time and level", (t) => {
  const dir = join(tempDir(t, "ac-log-"), "data");
  logToFile(dir);
  console.log("read %d files", 3);
  console.warn("slow", { ms: 12 });
  console.error("failed");
  assert.deepEqual(printed, [
    ["log", `[engine] started, pid ${process.pid}`],
    ["log", "read %d files", 3],
    ["warn", "slow", { ms: 12 }],
    ["error", "failed"],
  ]);
  const lines = readFileSync(join(dir, "engine.log"), "utf8").trimEnd().split("\n");
  for (const line of lines) assert.match(line, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /);
  assert.deepEqual(
    lines.map((line) => line.slice(25)),
    [`LOG   [engine] started, pid ${process.pid}`, "LOG   read 3 files", "WARN  slow { ms: 12 }", "ERROR failed"],
  );
});

test("AGENT_CONNECTOR_LOG=0 turns the log off", (t) => {
  const dir = join(tempDir(t, "ac-log-"), "data");
  const before = LEVELS.map((level) => console[level]);
  process.env.AGENT_CONNECTOR_LOG = "0";
  logToFile(dir);
  console.log("not kept");
  assert.deepEqual(
    LEVELS.map((level) => console[level]),
    before,
  );
  assert.deepEqual(printed, [["log", "not kept"]]);
  assert.equal(existsSync(dir), false);
});

test("the log starts over once it is past 1 MB, and not before", (t) => {
  const dir = tempDir(t, "ac-log-");
  const file = join(dir, "engine.log");
  const kept = `${"x".repeat(1024 * 1024 - 1)}\n`;
  writeFileSync(file, kept);
  logToFile(dir);
  // Exactly 1 MB is still added to. That line takes it past, so the next starts over.
  assert.ok(readFileSync(file, "utf8").startsWith(kept));
  assert.ok(statSync(file).size > kept.length);
  console.log("first line of the new log");
  assert.match(readFileSync(file, "utf8"), /^\S+ LOG {3}first line of the new log\n$/);
});

test("a log that can't be written doesn't stop what is printed", (t) => {
  const dir = tempDir(t, "ac-log-");
  // A folder where the file should be: every write to it fails.
  mkdirSync(join(dir, "engine.log"));
  logToFile(dir);
  console.error("still printed");
  assert.deepEqual(printed.at(-1), ["error", "still printed"]);
});
