// Failures that repeat on a timer reach the log once, not never and not every
// tick: the helper itself, then the places that use it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logOnce, recovered, steady } from "../src/log-once.ts";
import { DeepSeekAsks } from "../src/deepseek-asks.ts";
import { Requests } from "../src/requests.ts";
import { codexReviewerIsUser } from "../src/agents/codex-requests.ts";

const root = mkdtempSync(join(tmpdir(), "agent-connector-logonce-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** What `run` printed through console.log and console.error. */
function printed(run: () => void): string[] {
  const out: string[] = [];
  const { log, error } = console;
  console.log = (...a: unknown[]) => out.push(a.join(" "));
  console.error = (...a: unknown[]) => out.push(a.join(" "));
  try {
    run();
  } finally {
    Object.assign(console, { log, error });
  }
  return out;
}

test("the same failure is logged once, a new reason again, and recovery once", () => {
  const out = printed(() => {
    logOnce("k", "[t] could not", Object.assign(new Error("x"), { code: "EBUSY" }));
    logOnce("k", "[t] could not", Object.assign(new Error("y"), { code: "EBUSY" }));
    logOnce("k", "[t] could not", new Error("disk gone"));
    recovered("k", "[t] works again");
    recovered("k", "[t] works again");
    recovered("never-failed", "[t] not said");
  });
  assert.deepEqual(out, ["[t] could not: EBUSY", "[t] could not: disk gone", "[t] works again"]);
});

test("what a timer runs never throws: it says once in SQLite's words what failed, and once that it works again", () => {
  let full = true;
  let ran = 0;
  const pass = steady("steady", "[t] looking", () => {
    if (full) throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR" });
    ran++;
  });
  const out = printed(() => {
    pass();
    pass();
    full = false;
    pass();
    pass();
  });
  assert.deepEqual([out, ran], [["[t] looking failed: database or disk is full", "[t] looking: it works again"], 2]);
});

test("a DeepSeek app.json that can't be written is logged once across ticks", () => {
  const blocked = join(root, "channel-is-a-file");
  writeFileSync(blocked, "");
  const asks = new DeepSeekAsks(blocked, new Requests());
  const out = printed(() => {
    asks.tick();
    asks.tick();
    asks.tick();
  });
  assert.equal(out.length, 1);
  assert.match(out[0], /could not tell the plugin the engine is watching/);
});

test("an unreadable Codex log fails open, and says so once", () => {
  const missing = join(root, "no-such-rollout.jsonl");
  const payload = { turn_id: "t1", transcript_path: missing };
  let held = [true, true];
  const out = printed(() => {
    held = [codexReviewerIsUser(payload), codexReviewerIsUser(payload)];
  });
  assert.deepEqual(held, [false, false]); // not held: Codex asks as it would without the hook
  assert.equal(out.length, 1);
  assert.match(out[0], /could not read .*no-such-rollout\.jsonl.*\(not held\): ENOENT/);
});
