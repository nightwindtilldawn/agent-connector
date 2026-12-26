// What a test file gets from importing empty-homes.ts first: every folder the engine reads of an agent is empty.
import "./empty-homes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { antigravityDb } from "../src/agents/antigravity.ts";
import { grokBotDir } from "../src/agents/grok-bot.ts";
import { config } from "../src/config.ts";

test("no agent's own folder is read: each is an empty one in the temporary folder", () => {
  const temp = realpathSync.native(tmpdir());
  const folders = [config.claudeHome, config.codexHome, config.grokHome, config.dshHome, grokBotDir(), dirname(antigravityDb())];
  assert.equal(new Set(folders).size, folders.length);
  for (const folder of folders) {
    assert.equal(dirname(dirname(folder)), temp);
    assert.deepEqual(readdirSync(folder), []);
  }
});
