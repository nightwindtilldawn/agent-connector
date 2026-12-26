import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { pluginLine } from "../web/src/deepseek-plugin.ts";

test("mixed engine and page revisions never upgrade a legacy assertion", () => {
  for (const state of ["installed", "outdated", "off", "no-harness"]) {
    const legacy: { state: string; diagnostic?: string } = { state };
    assert.equal(pluginLine(legacy.diagnostic)[0], "warning");
  }
  for (const value of ["unrecognized", "constructor", null]) assert.equal(pluginLine(value)[0], "warning");
  assert.equal(pluginLine("installed")[0], "success");
});
test("Harness configuration, Connector bytes and loaded state are separate observations", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "dsh-status-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const data = join(root, "data");
  process.env.DSH_HOME = home;
  process.env.AGENT_CONNECTOR_DATA = data;
  const { dshPluginReport: status, dshPluginView, dshPluginInstalled, block, DSH_PLUGIN_SOURCE } = await import("../src/dsh-plugin-install.ts");
  assert.equal(status().state, "no-harness");
  assert.equal(existsSync(home), false);
  mkdirSync(home);
  assert.equal(status().state, "off");
  const patch = join(home, "cordis.patch.yml");
  mkdirSync(patch);
  assert.equal(status().state, "patch-unreadable");
  rmSync(patch, { recursive: true });
  const row = block(),
    file = JSON.parse(/name: (".*")/.exec(row)![1]);
  for (const wrong of [
    row + row,
    row.replace("channel:", "other:"),
    row.replace(".mjs", ".new"),
    row.split("# <<<")[0],
    row + "- id: agent-connector-plugin\n",
    "[]\n" + row,
  ]) {
    writeFileSync(patch, wrong);
    assert.equal(status().state, "mismatch");
    assert.equal(readFileSync(patch, "utf8"), wrong);
  }
  writeFileSync(patch, row.replaceAll("\n", "\r\n").trimEnd());
  assert.equal(status().state, "file-missing");
  assert.equal(dshPluginView().state, "off");
  assert.equal(dshPluginView().diagnostic, "file-missing");
  assert.equal(existsSync(data), false);
  mkdirSync(file, { recursive: true });
  assert.equal(status().state, "file-unreadable");
  rmSync(file, { recursive: true });
  writeFileSync(file, "changed");
  assert.equal(status().state, "file-changed");
  assert.equal(dshPluginInstalled(), false);
  writeFileSync(file, readFileSync(DSH_PLUGIN_SOURCE, "utf8").replace(/\r\n/g, "\n"));
  const { expected } = status();
  assert.ok(expected);
  assert.deepEqual(status(), { expected, configured: expected, state: "installed", loaded: "unknown" });
  assert.equal(dshPluginView().state, "installed");
  assert.equal(dshPluginView().diagnostic, "installed");
  for (const prefix of ["[]\n- insert: []\n", "- insert: []\n---\n", "key: value\n", "...\n", "- insert: []\n[]\n"]) {
    writeFileSync(patch, prefix + row);
    assert.equal(status().state, "mismatch");
    assert.equal(dshPluginView().state, "off");
  }
  writeFileSync(patch, "- insert: []\n" + row);
  assert.equal(status().state, "other-rows");
  assert.equal(dshPluginInstalled(), false);
  writeFileSync(patch, "# harmless comment\n" + row);
  assert.equal(status().state, "installed");
  const sessions = join(data, "deepseek-channel", "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, "example.json"), JSON.stringify({ host: process.pid, at: Date.now(), client: "deepseek-harness" }));
  assert.equal(status().loaded, "unknown");
  const other = createHash("sha256").update("other").digest("hex").slice(0, 12);
  writeFileSync(patch, row.replaceAll(expected, other));
  assert.equal(status().state, "file-missing");
  writeFileSync(file.replace(expected, other), "other");
  assert.deepEqual(status(), { expected, configured: other, state: "different", loaded: "unknown" });
  assert.equal(dshPluginInstalled(), false);
});
