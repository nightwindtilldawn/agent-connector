// A key kept in a file: made when there is none, kept as it is afterwards, and made anew when the file holds no key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureSecret, keyMatches, readSecret, rotateSecret } from "../src/secret-file.ts";
import { tempDir } from "./temp-dir.ts";

const KEY = "0123456789abcdef".repeat(3);

test("a missing key is made once, in a folder that may not exist yet, and then stays", (t) => {
  const file = join(tempDir(t, "ac-secret-"), "data", "agent-key");
  assert.equal(readSecret(file), null);
  const key = ensureSecret(file);
  assert.match(key, /^[0-9a-f]{48}$/);
  assert.equal(readFileSync(file, "utf8"), `${key}\n`);
  assert.equal(readSecret(file), key);
  assert.equal(ensureSecret(file), key);
  // Written under another name and then renamed: nothing else stays in the folder.
  assert.deepEqual(readdirSync(dirname(file)), ["agent-key"]);
});

test("a file that holds no key is no key, and is replaced", (t) => {
  const file = join(tempDir(t, "ac-secret-"), "agent-key");
  for (const wrong of ["", "\n", KEY.slice(1), `${KEY}0`, KEY.toUpperCase(), `${KEY.slice(1)}g`, `${KEY}\n${KEY}\n`, `key=${KEY}`]) {
    writeFileSync(file, wrong);
    assert.equal(readSecret(file), null, JSON.stringify(wrong));
    const made = ensureSecret(file);
    assert.match(made, /^[0-9a-f]{48}$/);
    assert.equal(readSecret(file), made);
  }
  // Space around a key, as an editor may leave it, is not part of it.
  writeFileSync(file, `  ${KEY}\r\n`);
  assert.equal(readSecret(file), KEY);
  assert.equal(ensureSecret(file), KEY);
});

test("a new key replaces the old one, and a key that can't be written is an error, not a silent guess", (t) => {
  const dir = tempDir(t, "ac-secret-");
  const file = join(dir, "agent-key");
  const old = ensureSecret(file);
  const next = rotateSecret(file);
  assert.notEqual(next, old);
  assert.equal(readSecret(file), next);
  const folder = join(dir, "a-folder");
  mkdirSync(folder);
  assert.equal(readSecret(folder), null);
  assert.throws(() => ensureSecret(folder));
});

test("only the same key matches", () => {
  assert.equal(keyMatches(KEY, KEY), true);
  for (const wrong of [undefined, "", KEY.slice(1), `${KEY}0`, `${KEY} `, KEY.toUpperCase(), `${KEY.slice(0, -1)}0`])
    assert.equal(keyMatches(wrong, KEY), false);
});
