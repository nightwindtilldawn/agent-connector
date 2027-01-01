// Synthetic Cursor usage: historical CLI Build rows, host usage.json files and
// source separation. Temporary folders only; the real ~/.grok is never touched.
import "./empty-homes.ts";
import type { NativeReadings } from "../src/agents/grok-native-usage.ts";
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

const { cursorTokenRing } = await import("../src/agents/grok-token-ring.ts");
const { openDb } = await import("../src/db.ts");
const { agentUsage } = await import("../src/agent-usage.ts");
const { summary } = await import("../src/queries.ts");
const { stats } = await import("../src/stats.ts");
const { cursorAvailability, importNativeBuildUsage, nativeBuildAvailability } = await import("../src/agents/grok-native-usage.ts");
const { displayUsageAgent, isBuildCliModel } = await import("../src/grok-usage.ts");
const { usageSources } = await import("../web/src/usage-sources.ts");
const { defaultAgents } = await import("../web/src/api.ts");
const { grok } = await import("../src/agents/grok.ts");
const { serveWorkbench, wb } = await import("./workbench-client.ts");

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
    assert.equal(today.byModel.filter((r) => r.agent === "grok-acp" && r.model === "grok-4.7").length, 1);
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
  writeFileSync(
    join(mixed, "updates.jsonl"),
    `${JSON.stringify({
      method: "session/update",
      params: {
        sessionId: OTHER,
        _meta: { agentTimestampMs: Date.parse("2026-12-27T05:13:13.494Z"), eventId: "cli-dup" },
        update: {
          sessionUpdate: "turn_completed",
          usage: { inputTokens: 9, outputTokens: 1, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, modelCalls: 1 },
        },
      },
    })}\n`,
  );

  const db = openDb(":memory:");
  const seen: NativeReadings = new Map();
  try {
    assert.equal(nativeBuildAvailability(), "measured");
    assert.equal(importNativeBuildUsage(db, seen).written, 2);
    assert.equal(importNativeBuildUsage(db, seen).written, 0);
    const rows = db.prepare("SELECT key, agent, model, input, output, cache_read FROM events").all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].agent, "grok-acp");
    assert.equal(rows[0].model, "grok-4.7");
    assert.equal(rows[0].input, 11730);
    assert.equal(rows[0].cache_read, 29440);
    const projected = agentUsage(db, [0, Date.parse("2026-12-28T00:00:00Z")], false).models;
    assert.equal(projected[0]?.origin, "grok-native");
    assert.equal(projected[0]?.input, 41170 * 2);
    db.exec("INSERT INTO events VALUES ('grok:cli:e:grok-4.7-build','grok:cli','grok','grok-4.7-build',1,100,10,0,0,0)");
    const both = agentUsage(db, [0, Date.parse("2026-12-28T00:00:00Z")], false).models;
    assert.equal(
      both.reduce((n, r) => n + r.input + r.output, 0),
      (41170 + 768) * 2 + 110,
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
    assert.equal(importNativeBuildUsage(db, new Map()).written, 0);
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
  const seen: NativeReadings = new Map();
  try {
    assert.equal(importNativeBuildUsage(db, seen).written, 1);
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
    assert.equal(importNativeBuildUsage(db, seen).written, 1);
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
    assert.equal(importNativeBuildUsage(db, new Map()).written, 0);
    assert.equal(nativeBuildAvailability(), "unavailable");
    assert.equal((db.prepare("SELECT COUNT(*) n FROM events").get() as { n: number }).n, 0);
  } finally {
    db.close();
  }
});

test("one malformed or zero-token turn does not suppress valid turns in the same file", () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  const folder = sessionDir(SESSION);
  writeFileSync(
    join(folder, "usage.json"),
    JSON.stringify({
      ...usageFile,
      turns: [
        usageFile.turns[0],
        { endedAt: "nope", inputTokens: -1 },
        {
          ...usageFile.turns[0],
          turnId: "zero-turn",
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          modelUsage: {
            "grok-4.7": { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, totalTokens: 0, modelCalls: 0 },
          },
        },
      ],
    }),
  );
  const db = openDb(":memory:");
  try {
    assert.equal(nativeBuildAvailability(), "partial");
    assert.equal(importNativeBuildUsage(db, new Map()).written, 1);
    const rows = db.prepare("SELECT input, output, cache_read FROM events").all() as Array<Record<string, number>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].input, 11730);
    assert.equal(rows[0].cache_read, 29440);
  } finally {
    db.close();
  }
});

test("partial host usage is represented on Statistics and Usage APIs", async () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  rmSync(join(root, "grok", "agent-host"), { recursive: true, force: true });
  const folder = sessionDir(SESSION);
  writeFileSync(
    join(folder, "usage.json"),
    JSON.stringify({
      ...usageFile,
      turns: [usageFile.turns[0], { endedAt: "nope", inputTokens: -1 }],
    }),
  );
  const db = openDb(":memory:");
  const dataDir = join(root, "data-partial");
  mkdirSync(dataDir, { recursive: true });
  try {
    assert.equal(nativeBuildAvailability(), "partial");
    assert.deepEqual(cursorAvailability(), { "grok-acp": "partial" });
    assert.equal(importNativeBuildUsage(db, new Map()).written, 1);
    const { server, base } = await serveWorkbench({ db, dataDir });
    try {
      const today = await fetch(`${base}/api/summary?since=0`, wb()).then((r) => r.json());
      assert.deepEqual(today.availability, { "grok-acp": "partial" });
      assert.equal(today.byAgent.find((a: { agent: string }) => a.agent === "grok-acp")?.input, 11730);
      const stats = await fetch(`${base}/api/stats?edges=0,${Date.now() + 1000}`, wb()).then((r) => r.json());
      assert.deepEqual(stats.availability, { "grok-acp": "partial" });
      const usage = await fetch(`${base}/api/stats?view=agents&edges=0,${Date.now() + 1000}`, wb()).then((r) => r.json());
      assert.deepEqual(usage.availability, { "grok-acp": "partial" });
      assert.equal(usage.models.find((r: { agent: string }) => r.agent === "grok-acp")?.input, 41170);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    db.close();
  }
});

test("a later malformed rewrite keeps the last known good native rows", () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  const folder = sessionDir(SESSION);
  writeFileSync(join(folder, "usage.json"), JSON.stringify(usageFile, null, 2));
  const db = openDb(":memory:");
  const seen: NativeReadings = new Map();
  try {
    assert.equal(importNativeBuildUsage(db, seen).written, 1);
    writeFileSync(join(folder, "usage.json"), JSON.stringify({ sessionId: SESSION, turns: [{ endedAt: "nope", inputTokens: -1 }] }));
    seen.clear();
    assert.equal(importNativeBuildUsage(db, seen).written, 0);
    const rows = db.prepare("SELECT input, output, cache_read FROM events").all() as Array<Record<string, number>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].input, 11730);
    assert.equal(nativeBuildAvailability(), "unavailable");
  } finally {
    db.close();
  }
});

test("a daemon updates.jsonl folder is counted once by the native reader", () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  const folder = sessionDir(SESSION);
  writeFileSync(
    join(folder, "updates.jsonl"),
    `${JSON.stringify({
      method: "session/update",
      params: {
        sessionId: SESSION,
        _meta: { agentTimestampMs: Date.parse("2026-12-27T05:13:13.494Z"), eventId: "native-turn" },
        update: {
          sessionUpdate: "turn_completed",
          usage: {
            inputTokens: 41170,
            outputTokens: 768,
            cachedReadTokens: 29440,
            cacheCreationTokens: 0,
            reasoningTokens: 587,
            modelCalls: 3,
          },
        },
      },
    })}\n`,
  );
  const db = openDb(":memory:");
  try {
    assert.equal(nativeBuildAvailability(), "measured");
    assert.equal(importNativeBuildUsage(db, new Map()).written, 1);
    const row = db.prepare("SELECT key, agent, input, cache_read FROM events").get() as Record<string, unknown>;
    assert.equal(row.agent, "grok-acp");
    assert.equal(row.input, 11730);
    assert.equal(row.cache_read, 29440);
    assert.ok(String(row.key).startsWith("grok-native:"));
  } finally {
    db.close();
  }
});

test("historical Cursor totals stay visible while current native coverage is unavailable", () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  sessionDir(SESSION);
  const db = openDb(":memory:");
  try {
    db.exec("INSERT INTO events VALUES ('grok:s:e:grok-4.7-build','grok:s','grok','grok-4.7-build',100,10,5,0,0,0)");
    assert.equal(nativeBuildAvailability(), "unavailable");
    assert.deepEqual(cursorAvailability(), { "grok-acp": "unavailable" });
    const today = summary(db, 0);
    assert.equal(today.byAgent.find((a) => a.agent === "grok-acp")?.total, 15);
    assert.equal(today.byModel.find((r) => r.agent === "grok-acp" && r.model === "grok-4.7-build")?.total, 15);
    const report = stats(db, [0, 200]);
    assert.equal(report.rows[0]?.agent, "grok-acp");
    assert.equal(
      report.rows.reduce((n, r) => n + r.input + r.output + r.cacheRead + r.cacheWrite, 0),
      15,
    );
  } finally {
    db.close();
  }
});

test("summary.byModel reaggregates remapped Build rows that share a display agent and model", () => {
  const db = openDb(":memory:");
  try {
    db.exec(`INSERT INTO events VALUES
      ('grok:s:e:grok-4.7-build','grok:s','grok','grok-4.7-build',100,10,5,0,0,0),
      ('grok-acp:p:0','grok-acp:p','grok-acp','grok-4.7-build',120,4,1,0,0,0)`);
    const today = summary(db, 0);
    const rows = today.byModel.filter((r) => r.agent === "grok-acp" && r.model === "grok-4.7-build");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.total, 20);
    assert.equal(today.byAgent.find((a) => a.agent === "grok-acp")?.total, 20);
    assert.equal(db.prepare("SELECT agent FROM events WHERE key = 'grok:s:e:grok-4.7-build'").get()?.agent, "grok");
  } finally {
    db.close();
  }
});

test("CLI discover never sees daemon folders, and native import never reads CLI sessions", () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  rmSync(join(root, "grok", "sessions"), { recursive: true, force: true });
  const daemon = sessionDir(SESSION);
  writeFileSync(
    join(daemon, "updates.jsonl"),
    `${JSON.stringify({
      method: "session/update",
      params: {
        sessionId: SESSION,
        _meta: { agentTimestampMs: Date.parse("2026-12-27T05:13:13.494Z"), eventId: "native-turn" },
        update: {
          sessionUpdate: "turn_completed",
          usage: { inputTokens: 41170, outputTokens: 768, cachedReadTokens: 29440, cacheCreationTokens: 0, reasoningTokens: 587, modelCalls: 3 },
        },
      },
    })}\n`,
  );
  const cli = join(root, "grok", "sessions", "cli", OTHER);
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, "usage.json"), JSON.stringify({ ...usageFile, sessionId: OTHER }));
  writeFileSync(
    join(cli, "updates.jsonl"),
    `${JSON.stringify({
      method: "session/update",
      params: {
        sessionId: OTHER,
        _meta: { agentTimestampMs: Date.parse("2026-12-27T05:13:13.494Z"), eventId: "cli-turn" },
        update: {
          sessionUpdate: "turn_completed",
          usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, modelCalls: 1 },
        },
      },
    })}\n`,
  );
  const found = grok.discover();
  assert.equal(found.length, 1);
  assert.ok(found[0].includes(join("sessions", "cli", OTHER)));
  assert.ok(!found.some((path) => path.includes("agent-host-daemon") || path.includes("agent-host")));
  const db = openDb(":memory:");
  try {
    assert.equal(importNativeBuildUsage(db, new Map()).written, 1);
    const rows = db.prepare("SELECT key, input, cache_read FROM events").all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.ok(String(rows[0].key).startsWith(`grok-native:${SESSION}:`));
    assert.equal(rows[0].input, 11730);
    assert.equal(rows[0].cache_read, 29440);
  } finally {
    db.close();
  }
});

test("a host-native folder under agent-host/sessions is imported once", () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  rmSync(join(root, "grok", "agent-host"), { recursive: true, force: true });
  const folder = join(root, "grok", "agent-host", "sessions", OTHER);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "meta.json"), JSON.stringify({ schemaVersion: 1, sessionId: OTHER, origin: "host-native" }));
  writeFileSync(join(folder, "usage.json"), JSON.stringify({ ...usageFile, sessionId: OTHER }));
  const db = openDb(":memory:");
  const seen: NativeReadings = new Map();
  try {
    assert.equal(nativeBuildAvailability(), "measured");
    assert.equal(importNativeBuildUsage(db, seen).written, 1);
    assert.equal(importNativeBuildUsage(db, seen).written, 0);
    const row = db.prepare("SELECT key, input FROM events").get() as Record<string, unknown>;
    assert.ok(String(row.key).startsWith(`grok-native:${OTHER}:`));
    assert.equal(row.input, 11730);
  } finally {
    db.close();
  }
});

test("Statistics and Usage APIs keep historical Cursor totals while current coverage is unavailable", async () => {
  rmSync(join(root, "grok", "agent-host-daemon"), { recursive: true, force: true });
  rmSync(join(root, "grok", "agent-host"), { recursive: true, force: true });
  sessionDir(SESSION);
  const db = openDb(":memory:");
  const dataDir = join(root, "data-api");
  mkdirSync(dataDir, { recursive: true });
  db.exec("INSERT INTO events VALUES ('grok:s:e:grok-4.7-build','grok:s','grok','grok-4.7-build',100,10,5,0,0,0)");
  const { server, base } = await serveWorkbench({ db, dataDir });
  try {
    const today = await fetch(`${base}/api/summary?since=0`, wb()).then((r) => r.json());
    assert.deepEqual(today.availability, { "grok-acp": "unavailable" });
    assert.equal(today.byAgent.find((a: { agent: string }) => a.agent === "grok-acp")?.total, 15);
    assert.equal(today.byModel.filter((r: { agent: string; model: string }) => r.agent === "grok-acp" && r.model === "grok-4.7-build").length, 1);
    const stats = await fetch(`${base}/api/stats?edges=0,200`, wb()).then((r) => r.json());
    assert.deepEqual(stats.availability, { "grok-acp": "unavailable" });
    assert.equal(stats.rows[0]?.agent, "grok-acp");
    assert.equal(
      stats.rows.reduce(
        (n: number, r: { input: number; output: number; cacheRead: number; cacheWrite: number }) => n + r.input + r.output + r.cacheRead + r.cacheWrite,
        0,
      ),
      15,
    );
    const usage = await fetch(`${base}/api/stats?view=agents&edges=0,200`, wb()).then((r) => r.json());
    assert.deepEqual(usage.availability, { "grok-acp": "unavailable" });
    assert.equal(usage.models.find((r: { agent: string }) => r.agent === "grok-acp")?.input, 10);
    assert.equal(db.prepare("SELECT agent FROM events WHERE key = 'grok:s:e:grok-4.7-build'").get()?.agent, "grok");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

test("Empty and truncated measurements cannot erase recorded usage, and switching sources never adds them together", () => {
  const home = mkdtempSync(join(root, "hosts-"));
  const dir = join(home, "agent-host-daemon", "sessions", SESSION);
  mkdirSync(dir, { recursive: true });
  const transcript = join(dir, "updates.jsonl");
  const file = join(dir, "usage.json");
  const db = openDb(":memory:");
  const seen: NativeReadings = new Map();
  const poll = () => importNativeBuildUsage(db, seen, home);
  try {
    writeFileSync(transcript, "{}\n");
    assert.deepEqual(poll(), { written: 0, availability: "unavailable" });
    writeFileSync(
      transcript,
      JSON.stringify({
        method: "session/update",
        params: {
          sessionId: SESSION,
          _meta: { agentTimestampMs: 100, eventId: "event" },
          update: { sessionUpdate: "turn_completed", usage: { inputTokens: 30, outputTokens: 5 } },
        },
      }),
    );
    assert.deepEqual(poll(), { written: 1, availability: "measured" });
    for (const bad of ["", "{", JSON.stringify({ turns: [] })]) {
      writeFileSync(file, bad);
      assert.deepEqual(poll(), { written: 0, availability: "unavailable" });
      assert.equal(summary(db, 0).total.total, 35);
    }
    writeFileSync(file, JSON.stringify({ turns: [usageFile.turns[0], {}] }));
    assert.deepEqual(poll(), { written: 0, availability: "partial" });
    assert.equal(summary(db, 0).total.total, 35);
    writeFileSync(file, JSON.stringify(usageFile));
    assert.deepEqual(poll(), { written: 1, availability: "measured" });
    assert.equal(summary(db, 0).total.total, 41938);
    assert.deepEqual(poll(), { written: 0, availability: "measured" });
    rmSync(file);
    assert.deepEqual(poll(), { written: 1, availability: "measured" });
    assert.equal(summary(db, 0).total.total, 35);
  } finally {
    db.close();
  }
});

const ringLine =
  '2026-01-01T09:00:00.000Z DEBUG Setting token details for client token ring meta={module_version: "build", serving: "release", loop: "local_loop", action: "resumeAction", modelName: "grok-4.7", usedTokens: 138, maxTokens: 128000, inputTokens: 120, outputTokens: 18, cacheReadTokens: 90, cacheWriteTokens: 10}';
const ringValue = { at: Date.parse("2026-01-01T09:00:00.000Z"), model: "grok-4.7", input: 120, output: 18, cacheRead: 90, cacheWrite: 10 };

test("the latest complete Cursor token ring is a bounded snapshot, never a sum or a context limit", () => {
  const home = join(root, "ring");
  const dir = join(home, "agent-host-daemon"),
    log = join(dir, "daemon.log");
  mkdirSync(dir, { recursive: true });
  const read = cursorTokenRing(home);
  assert.equal(read(), undefined);
  const older = ringLine.replace("09:00", "08:00").replace("grok-4.7", "grok-4.6");
  writeFileSync(log, "x".repeat(800000) + "\n" + [older, ringLine, ringLine, ringLine.replace("09:00", "10:00")].join("\r\n"));
  assert.deepEqual(read(), ringValue);
  assert.strictEqual(read(), read());
  writeFileSync(log, [ringLine, older, ""].join("\n"));
  assert.deepEqual(read(), ringValue);
  for (const invalid of [
    ringLine.replace("138", "139"),
    ringLine.replace("90,", "121,"),
    ringLine.replace("120,", "-1,"),
    ringLine.replace("128000", "137"),
    ringLine.replace("2026", "2999"),
    ringLine.replace("local_loop", "remote_loop"),
    ringLine.replace("grok-4.7", "a path"),
    "extra " + ringLine,
    ringLine + " trailing",
    ringLine.replace("120,", "99999999999999999999,"),
  ]) {
    writeFileSync(log, invalid + "\n");
    assert.equal(read(), undefined, invalid);
  }
  writeFileSync(log, "x" + ringLine + "\n" + "x".repeat(524288 - ringLine.length - 1));
  assert.equal(read(), undefined);
  writeFileSync(log, ringLine + "\n");
  assert.deepEqual(read(), ringValue);
  rmSync(log);
  assert.equal(read(), undefined);
});

test("Cursor readings stay on the desktop agent report, inside its period and outside every ledger total", async () => {
  const db = openDb(":memory:");
  const dataDir = join(root, "ring-server");
  mkdirSync(dataDir);
  let calls = 0;
  const { server, base } = await serveWorkbench({
    db,
    dataDir,
    nativeUsage: () => "unavailable",
    cursorReading: () => {
      calls++;
      return ringValue;
    },
  });
  try {
    const at = ringValue.at;
    const path = base + "/api/stats?view=agents&edges=" + at + "," + (at + 1);
    const { code } = await fetch(base + "/api/v1/workbench/pair-codes", wb({ method: "POST", body: "{}" })).then((r) => r.json());
    const bind = "a".repeat(64);
    const pair = await fetch(base + "/api/v1/workbench/pair", { method: "POST", headers: { origin: base }, body: JSON.stringify({ code, bind }) });
    const browser = await fetch(path, { headers: { origin: base, cookie: pair.headers.get("set-cookie")!.split(";")[0], "x-workbench-bind": bind } });
    assert.equal(browser.status, 200);
    assert.equal((await browser.json()).cursorReading, undefined);
    for (const route of ["/api/summary", "/api/stats?edges=" + at + "," + (at + 1)])
      assert.equal((await fetch(base + route, wb()).then((r) => r.json())).cursorReading, undefined);
    assert.equal(calls, 0);
    const report = await fetch(path, wb()).then((r) => r.json());
    assert.deepEqual(report.cursorReading, ringValue);
    assert.deepEqual(report.models, []);
    assert.deepEqual(report.charges, []);
    assert.deepEqual(report.availability, { "grok-acp": "unavailable" });
    for (const end of [at, at + 2])
      assert.equal((await fetch(base + "/api/stats?view=agents&edges=" + (end - 1) + "," + end, wb()).then((r) => r.json())).cursorReading, undefined);
    assert.equal(db.prepare("SELECT count(*) as n FROM events").get()?.n, 0);
  } finally {
    server.close();
    server.closeAllConnections();
    db.close();
  }
});
