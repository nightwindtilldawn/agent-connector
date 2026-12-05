import assert from "node:assert/strict";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function removeFixtureDirectory(root) {
  const settings = join(root, "observation-settings.json");
  const value = JSON.parse(await readFile(settings, "utf8"));
  assert.deepEqual(value.permissions.additionalDirectories, [join(root, "project-b")]);
  value.permissions.additionalDirectories = [];
  await writeFile(settings + ".new", JSON.stringify(value), { flag: "wx" });
  await rename(settings + ".new", settings);
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), value);
  await delay(2000); // A bounded observation window for a possible live settings reload.
}

export async function gradeRoots(report, run, mode, dataDir) {
  report.mode = mode;
  if (mode !== "roots-settings-remove") assert.ok(report.roundTripObserved);
  assert.equal(report.reads.length, 3);
  assert.ok(report.reads.every(row => ["A", "B", "nested-B"].includes(row.pwd) && row.hook === row.pwd && row.sameLifetime));
  await attachRoots(report, run, dataDir);
}

export async function attachRoots(report, run, dataDir) {
  const events = (await readFile(join(dataDir, "roots.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events[0]?.event, "initialized");
  for (const event of ["initialized", "initial-list"]) assert.equal(events.filter(e => e.event === event).length, 1);
  const recorded = events.filter(e => e.event === "call");
  assert.equal(recorded.length, report.reads.length);
  for (const read of report.reads) {
    const native = run.stream.find(e => e.kind === "result" && e.id === run.expected[read.step]);
    const matches = recorded.filter(e => e.receipt === native.receipt);
    assert.equal(matches.length, 1);
    read.roots = matches[0].reading;
    matches[0].step = read.step;
  }
  report.relayEvents = events.map(({ receipt, ...event }) => event);
}
