// The end of a file, as the watchers of growing logs read it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answeredInTranscript } from "../src/agents/claude-settled.ts";
import { readTail } from "../src/files.ts";

const root = mkdtempSync(join(tmpdir(), "agent-connector-files-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("a file's end starts at its first whole line, and a short file is read whole", () => {
  const path = join(root, "log.jsonl");
  const tail = (text: string, bytes: number) => {
    writeFileSync(path, text);
    return readTail(path, bytes);
  };
  assert.equal(tail("one\ntwo\nthree\n", 100), "one\ntwo\nthree\n");
  assert.equal(tail("one\ntwo\nthree\n", 14), "one\ntwo\nthree\n"); // exactly its size: nothing was cut
  assert.equal(tail("one\ntwo\nthree\n", 12), "two\nthree\n");
  assert.equal(tail("héé\ntwo\n", 7), "two\n"); // cut inside a character
  assert.equal(tail("one line longer than that", 4), "that");
  assert.equal(tail("", 4), "");
  assert.throws(() => readTail(join(root, "none"), 4), { code: "ENOENT" });
});

test("a transcript that went away between two looks is not an answer", () => {
  assert.equal(answeredInTranscript(join(root, "none"), "Bash", {}, Date.now()), false);
});
