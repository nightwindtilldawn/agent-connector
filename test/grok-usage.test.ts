// Synthetic Cursor usage: historical CLI Build rows, host usage.json files and
// source separation. Temporary folders only; the real ~/.grok is never touched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-grok-usage-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.GROK_HOME = join(root, "grok");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none");
process.env.ANTIGRAVITY_HOME = join(root, "antigravity-none");
process.env.DSH_HOME = join(root, "dsh");

const { openDb } = await import("../src/db.ts");
const { agentUsage } = await import("../src/agent-usage.ts");
const { summary } = await import("../src/queries.ts");
const { stats } = await import("../src/stats.ts");
const { importNativeBuildUsage, nativeBuildAvailability } = await import("../src/agents/grok-native-usage.ts");
const { displayUsageAgent, isBuildCliModel } = await import("../src/grok-usage.ts");
const { usageSources } = await import("../web/src/usage-sources.ts");
const { defaultAgents } = await import("../web/src/api.ts");

const SESSION = "2caaae46-e3cf-4146-9c3b-8ed56c38e83d";
const OTHER = "aaaaaaaa-0000-4000-8000-0000000000aa";
const usageFile = {
  sessionId: SESSION,
  updatedAt: "2026-12-27T05:13:13.494208500+00:00",
  turns: [
    {
      turnNumber: 1,
      endedAt: "2026-12-27T05:13:13.494208500+00:00",
      turnId: "580b5c9b-7c52-4654-aca0-be010f6d463d",
      inputTokens: 41170,
      outputTokens: 768,
      cachedReadTokens: 29440,
      cacheCreationTokens: 0,
      reasoningTokens: 587,
      totalTokens: 41938,
      modelCalls: 3,
      primaryModelId: "grok-4.7",
      modelUsage: {
        "grok-4.7": {
          inputTokens: 41170,
          outputTokens: 768,
          cachedReadTokens: 29440,
          cacheCreationTokens: 0,
          reasoningTokens: 587,
          totalTokens: 41938,
          modelCalls: 3,
        },
      },
    },
  ],
};

function sessionDir(id: string) {
  const folder = join(root, "grok", "agent-host-daemon", "sessions", id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "meta.json"), JSON.stringify({ schemaVersion: 1, sessionId: id, origin: "host-native" }));
  return folder;
}

test("Build CLI models are identified without treating ordinary CLI or Bot ids as Build", () => {
  assert.equal(isBuildCliModel("grok-4.7-build"), true);
  assert.equal(isBuildCliModel("grok-4.7"), false);
  assert.equal(displayUsageAgent("grok", "grok-4.7-build"), "grok-acp");
  assert.equal(displayUsageAgent("grok", "grok-4.7"), "grok");
  assert.equal(displayUsageAgent("grok-bot", "grok-4.7-build"), "grok-bot");
});

test("historical grok-4.7-build rows appear under Cursor and keep CLI origin", () => {
  const db = openDb(":memory:");
  try {
    db.exec(`INSERT INTO events VALUES
      ('grok:s:e:grok-4.7-build','grok:s','grok','grok-4.7-build',100,10,5,0,2,0),
      ('grok:s:e:grok-4.7','grok:s','grok','grok-4.7',110,7,3,0,0,0),
      ('grok-acp:p:0','grok-acp:p','grok-acp','grok-4.7',120,4,1,0,0,0)`);
    const rows = agentUsage(db, [0, 200], false).models.sort((a, b) => a.model.localeCompare(b.model) || (a.origin ?? "").localeCompare(b.origin ?? ""));
    assert.deepEqual(
      rows.map((r) => [r.agent, r.model, r.origin ?? null, r.input, r.output]),
      [
        ["grok", "grok-4.7", null, 7, 3],
        ["grok-acp", "grok-4.7", "grok-acp", 4, 1],
        ["grok-acp", "grok-4.7-build", "grok", 12, 5],
      ],
    );
    const today = summary(db, 0);
    assert.equal(today.byAgent.find((a) => a.agent === "grok-acp")?.total, 12 + 5 + 4 + 1);
    assert.equal(today.byAgent.find((a) => a.agent === "grok")?.total, 10);
    assert.equal(today.total.total, 12 + 5 + 7 + 3 + 4 + 1);
    const report = stats(db, [0, 200]);
    assert.equal(report.rows.find((r) => r.model === "grok-4.7-build")?.agent, "grok-acp");
    assert.equal(report.sessions["grok:s"]?.agent, "grok");
    assert.ok(report.firstAt["grok-acp"] <= 100);
    const listed = usageSources(defaultAgents, agentUsage(db, [0, 200], false));
    assert.ok(listed.ids.includes("grok-acp"));
    assert.ok(listed.ids.includes("grok"));
    assert.ok(!listed.ids.includes("grok-bot"));
  } finally {
    db.close();
  }
});

test("Build-only CLI history does not revive an inactive CLI usage card", () => {
  const db = openDb(":memory:");
  try {
    db.exec("INSERT INTO events VALUES ('grok:s:e:grok-4.7-build','grok:s','grok','grok-4.7-build',100,10,5,0,0,0)");
    const listed = usageSources(defaultAgents, agentUsage(db, [0, 200], false));
    assert.ok(listed.ids.includes("grok-acp"));
    assert.ok(!listed.ids.includes("grok"));
  } finally {
    db.close();
  }
});

test("host usage.json is imported once and CLI transcripts are not counted again", () => {
  const folder = sessionDir(SESSION);
  writeFileSync(join(folder, "usage.json"), JSON.stringify(usageFile, null, 2));
  const cli = join(root, "grok", "sessions", "cli", OTHER);
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "usage.json"), JSON.stringify({ ...usageFile, sessionId: OTHER }));
  writeFileSync(join(cli, "updates.jsonl"), "{}\n");
  const mixed = sessionDir(OTHER);
  writeFileSync(join(mixed, "usage.json"), JSON.stringify({ ...usageFile, sessionId: OTHER }));
  writeFileSync(join(mixed, "updates.jsonl"), "{}\n");

  const db = openDb(":memory:");
  const seen = new Map<string, string>();
  try {
    assert.equal(nativeBuildAvailability(), "partial");
    assert.equal(importNativeBuildUsage(db, seen), 1);
    assert.equal(importNativeBuildUsage(db, seen), 0);
    const rows = db.prepare("SELECT key, agent, model, input, output, cache_read FROM events").all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].agent, "grok-acp");
    assert.equal(rows[0].model, "grok-4.7");
    assert.equal(rows[0].input, 11730);
    assert.equal(rows[0].cache_read, 29440);
    const projected = agentUsage(db, [0, Date.parse("2026-12-28T00:00:00Z")], false).models;
    assert.equal(projected[0]?.origin, "grok-native");
    assert.equal(projected[0]?.input, 41170);
    db.exec("INSERT INTO events VALUES ('grok:cli:e:grok-4.7-build','grok:cli','grok','grok-4.7-build',1,100,10,0,0,0)");
    const both = agentUsage(db, [0, Date.parse("2026-12-28T00:00:00Z")], false).models;
    assert.equal(
      both.reduce((n, r) => n + r.input + r.output, 0),
      41170 + 768 + 110,
    );
  } finally {
    db.close();
  }
});

test("native sessions without usage.json are unavailable, not zero", () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  sessionDir(SESSION);
  assert.equal(nativeBuildAvailability(), "unavailable");
  const db = openDb(":memory:");
  try {
    assert.equal(importNativeBuildUsage(db, new Map()), 0);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM events").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("a rewritten host usage file replaces that session's earlier native rows", () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  const folder = sessionDir(SESSION);
  writeFileSync(join(folder, "usage.json"), JSON.stringify(usageFile, null, 2));
  const db = openDb(":memory:");
  const seen = new Map<string, string>();
  try {
    assert.equal(importNativeBuildUsage(db, seen), 1);
    writeFileSync(
      join(folder, "usage.json"),
      JSON.stringify({
        ...usageFile,
        turns: [
          {
            ...usageFile.turns[0],
            inputTokens: 100,
            outputTokens: 20,
            cachedReadTokens: 10,
            reasoningTokens: 5,
            totalTokens: 120,
            modelUsage: {
              "grok-4.7": {
                inputTokens: 100,
                outputTokens: 20,
                cachedReadTokens: 10,
                cacheCreationTokens: 0,
                reasoningTokens: 5,
                totalTokens: 120,
                modelCalls: 1,
              },
            },
          },
        ],
      }),
    );
    seen.clear();
    assert.equal(importNativeBuildUsage(db, seen), 1);
    const rows = db.prepare("SELECT input, output, cache_read FROM events").all() as Array<Record<string, number>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].input, 90);
    assert.equal(rows[0].output, 20);
    assert.equal(rows[0].cache_read, 10);
  } finally {
    db.close();
  }
});

test("malformed host usage is skipped and never stored as zero", () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  const folder = sessionDir(SESSION);
  writeFileSync(join(folder, "usage.json"), JSON.stringify({ sessionId: SESSION, turns: [{ endedAt: "nope", inputTokens: -1 }] }));
  const db = openDb(":memory:");
  try {
    assert.equal(importNativeBuildUsage(db, new Map()), 0);
    assert.equal(nativeBuildAvailability(), "unavailable");
    assert.equal((db.prepare("SELECT COUNT(*) n FROM events").get() as { n: number }).n, 0);
  } finally {
    db.close();
  }
});
