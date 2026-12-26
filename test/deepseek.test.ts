// DeepSeek Harness: sessions (plain and zstd-compressed), forks, retried
// calls, the conversation, and the Platform balance. Lines follow the
// reference's examples of the v4 format. Temporary folders only; the real
// ~/.dsh is never touched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

const root = mkdtempSync(join(tmpdir(), "agent-connector-dsh-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.DSH_HOME = join(root, "dsh");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.ANTIGRAVITY_HOME = join(root, "antigravity-none"); // never the real Antigravity conversations
process.env.GROK_HOME = join(root, "grok");
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none"); // never the real Grok Bot cache
process.env.GROK_HOME ??= join(root, "grok");
process.env.DSH_HOME ??= join(root, "dsh");

const { deepseek, words } = await import("../src/agents/deepseek.ts");
const { readYamlMaps, platformBalances, deepseekQuota, PLATFORM_BALANCE } = await import("../src/agents/deepseek-quota.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { listSessions, conversation } = await import("../src/queries.ts");

const T = 1793127112000;
const L = (o: object) => JSON.stringify(o);
const sessionLines = (id: string, extra: object = {}) => [
  L({ type: "session", version: 4, id, createdAt: T, cwd: "C:\\work", isSeeded: false, delegationDepth: 0, ...extra }),
  L({ type: "request/header", seq: 1, time: T + 1, data: { header: { config: { model: "deepseek-flash", provider: "deepseek-account" } } } }),
  L({ type: "turn/start", seq: 2, time: T + 10, data: { turn: 1 } }),
  L({
    type: "user/message",
    seq: 3,
    time: T + 11,
    data: { content: [{ type: "text", text: "Which model are you?" }], source: { kind: "user" }, role: "user" },
  }),
  L({
    type: "user/message",
    seq: 4,
    time: T + 11,
    data: { content: [{ type: "text", text: "Time sampled while preparing turn 1" }], source: { kind: "time-context" } },
  }),
  // A tool step, then its retry: one call.
  L({ type: "assistant/chunk", seq: 5, time: T + 20, data: { turn: 1, step: 1, chunk: { type: "usage", usage: { inputTokens: 1000, outputTokens: 10 } } } }),
  L({
    type: "assistant/message",
    seq: 6,
    time: T + 21,
    data: {
      turn: 1,
      step: 1,
      message: {
        content: [
          { type: "reasoning", text: "" },
          { type: "tool-call", id: "c0", name: "read_file", arguments: '{"path":"a.txt"}' },
        ],
      },
      usage: { inputTokens: 1000, outputTokens: 12 },
    },
  }),
  L({
    type: "assistant/message",
    seq: 7,
    time: T + 30,
    data: {
      turn: 1,
      step: 2,
      message: {
        content: [
          { type: "reasoning", text: "The user wants one sentence." },
          { type: "text", text: "我是 deepseek-flash 模型。" },
        ],
        source: { kind: "model", model: "deepseek-flash" },
      },
      usage: { inputTokens: 6841, outputTokens: 134, reasoningTokens: 30, cacheReadTokens: 6000 },
    },
  }),
  L({ type: "session/title", seq: 8, time: T + 31, data: { title: "Model check" } }),
  L({ type: "turn/end", seq: 9, time: T + 32, data: { turn: 1, reason: { kind: "completed" } } }),
];

function workspace(name: string) {
  const dir = join(root, "dsh", "sessions", "--C-work--", name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("a session: title, model, one count per call, and the conversation without reasoning", () => {
  const dir = workspace("session-a");
  writeFileSync(join(dir, "session.v4.jsonl"), sessionLines("session-a").join("\n") + "\n");
  const db = openDb(":memory:");
  const integrations = workbenchIntegrations(db);
  const engine = new Engine(db, [deepseek]);
  engine.discover();
  engine.poll();
  const [s] = listSessions(db, integrations, new Map(), new Set());
  assert.equal(s.key, "deepseek:session-a");
  assert.equal(s.title, "Model check");
  assert.equal(s.cwd, "C:\\work");
  assert.equal(s.model, "deepseek-flash");
  assert.equal(s.tokens.calls, 2); // the step-1 chunk and message are one call
  assert.equal(s.tokens.output, 12 + 134);
  assert.equal(s.tokens.reasoning, 30);
  assert.equal(s.tokens.cacheRead, 6000);

  const items = conversation(db, engine, s.key)!;
  assert.deepEqual(
    items.map((i) => [i.role, i.tool?.name ?? i.text]),
    [
      ["user", "Which model are you?"], // the Harness's time context is left out
      ["assistant", "read_file"],
      ["assistant", "我是 deepseek-flash 模型。"], // the reasoning is not shown
    ],
  );
  assert.match(items[1].tool!.input!, /"path": "a.txt"/);
  assert.equal(
    words([
      { type: "reasoning", text: "x" },
      { type: "text", text: "y" },
    ]),
    "y",
  );
});

test("a session file is read when its format version is known; a newer or odd one is left out, not misread", () => {
  const db = openDb(":memory:");
  const integrations = workbenchIntegrations(db);
  const engine = new Engine(db, [deepseek]);
  const versions = { none: undefined, v0: 0, v1: 1, v2: 2, v3: 3, v4: 4, v5: 5, odd: "next" };
  for (const [name, version] of Object.entries(versions))
    writeFileSync(join(workspace(`format-${name}`), "session.v4.jsonl"), sessionLines(`format-${name}`, { version }).join("\n") + "\n");
  engine.discover();
  engine.poll();
  const read = listSessions(db, integrations, new Map(), new Set()).filter((s) => s.sessionId.startsWith("format-"));
  assert.deepEqual(read.map((s) => s.sessionId).sort(), ["format-none", "format-v0", "format-v2", "format-v3", "format-v4"]);
  assert.ok(read.every((s) => s.tokens.calls === 2 && s.model === "deepseek-flash"));
});

test("a compressed session reads the same, and compressing a read one counts nothing twice", () => {
  const dir = workspace("session-b");
  const plain = join(dir, "session.v4.jsonl");
  const text = sessionLines("session-b").join("\n") + "\n";
  writeFileSync(plain, text);
  const db = openDb(":memory:");
  const integrations = workbenchIntegrations(db);
  const engine = new Engine(db, [deepseek]);
  engine.discover();
  engine.poll();
  const before = listSessions(db, integrations, new Map(), new Set()).find((s) => s.sessionId === "session-b")!;

  // The Harness compresses the cold session in place.
  writeFileSync(plain + ".zstd", zstdCompressSync(Buffer.from(text)));
  rmSync(plain);
  engine.discover();
  engine.poll();
  const after = listSessions(db, integrations, new Map(), new Set()).find((s) => s.sessionId === "session-b")!;
  assert.deepEqual(after.tokens, before.tokens);
  assert.equal(conversation(db, engine, after.key)!.length, 3); // read from the compressed copy
});

test("a live session written as one zstd frame per write reads whole, and new frames are read next poll", () => {
  const dir = workspace("session-d");
  const file = join(dir, "session.v4.jsonl.zstd");
  const lines = sessionLines("session-d").map((l) => l + "\n");
  // The Harness appends a frame per write; the first is only the header.
  const frames = (ls: string[]) => Buffer.concat(ls.map((l) => zstdCompressSync(Buffer.from(l))));
  writeFileSync(file, frames(lines.slice(0, 5)));
  const db = openDb(":memory:");
  const integrations = workbenchIntegrations(db);
  const engine = new Engine(db, [deepseek]);
  engine.discover();
  engine.poll();
  const first = listSessions(db, integrations, new Map(), new Set()).find((s) => s.sessionId === "session-d")!;
  assert.equal(first.tokens.calls, 0);
  assert.equal(conversation(db, engine, first.key)!.length, 1);

  // The rest arrive, the last frame cut short mid-write.
  const rest = frames(lines.slice(5));
  writeFileSync(file, Buffer.concat([frames(lines.slice(0, 5)), rest.subarray(0, rest.length - 3)]));
  engine.poll();
  writeFileSync(file, Buffer.concat([frames(lines.slice(0, 5)), rest]));
  engine.poll();
  const s = listSessions(db, integrations, new Map(), new Set()).find((x) => x.sessionId === "session-d")!;
  assert.equal(s.title, "Model check");
  assert.equal(s.tokens.calls, 2);
  assert.equal(s.tokens.output, 12 + 134);
  assert.equal(conversation(db, engine, s.key)!.length, 3);
});

test("a forked session leaves its parent's history out", () => {
  const dir = workspace("session-c");
  const lines = [
    L({ type: "session", version: 4, id: "session-c", createdAt: T + 100, isSeeded: true }),
    // The parent's call, copied in before the seed's end.
    L({
      type: "assistant/message",
      seq: 1,
      time: T + 30,
      data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "old" }] }, usage: { inputTokens: 500, outputTokens: 50 } },
    }),
    L({ type: "session/end-seed", seq: 2, time: T + 100, data: { inherited: true } }),
    L({
      type: "assistant/message",
      seq: 3,
      time: T + 200,
      data: { turn: 2, step: 1, message: { content: [{ type: "text", text: "new" }] }, usage: { inputTokens: 700, outputTokens: 7 } },
    }),
  ];
  writeFileSync(join(dir, "session.v4.jsonl"), lines.join("\n") + "\n");
  const db = openDb(":memory:");
  const integrations = workbenchIntegrations(db);
  const engine = new Engine(db, [deepseek]);
  engine.discover();
  engine.poll();
  const s = listSessions(db, integrations, new Map(), new Set()).find((x) => x.sessionId === "session-c")!;
  assert.equal(s.tokens.calls, 1);
  assert.equal(s.tokens.output, 7);
});

test("the Platform balance: the Harness's sign-in and every listed wallet, a listed zero included", async () => {
  const yaml = [
    "version: 1",
    "records:",
    "  client-connection/browser-session:",
    "    kind: secret",
    "    payload:",
    "      version: 1",
    "      secret: 'not-sent'",
    "  deepseek-account-platform/default:",
    "    kind: grant",
    "    payload:",
    "      version: 1",
    '      token: "tok-123"',
    "      issuer: https://platform.deepseek.com",
  ].join("\n");
  const creds = readYamlMaps(yaml);
  assert.equal(creds.records["deepseek-account-platform/default"].payload.token, "tok-123");
  assert.equal(creds.records["deepseek-account-platform/default"].payload.issuer, "https://platform.deepseek.com");

  const body = {
    code: 0,
    data: {
      biz_code: 0,
      biz_data: {
        normal_wallets: [{ currency: "CNY", balance: "12.50" }],
        bonus_wallets: [
          { currency: "CNY", balance: "0" },
          { currency: "USD", balance: "1e1" },
        ],
      },
    },
  };
  assert.deepEqual(platformBalances(body), [
    { id: "normal:CNY", label: "Topped-up balance", amount: 12.5, currency: "CNY", pool: "normal" },
    // A granted wallet listed at zero is a confirmed zero, kept: dropping it would read as "not reported".
    { id: "bonus:CNY", label: "Granted balance", amount: 0, currency: "CNY", pool: "bonus" },
    { id: "bonus:USD", label: "Granted balance", amount: 10, currency: "USD", pool: "bonus" },
  ]);
  assert.throws(() => platformBalances({ code: 40003 }), /no longer accepted/);
  // A CNY account: the Platform also lists an empty USD wallet, first.
  const cny = {
    code: 0,
    data: {
      biz_code: 0,
      biz_data: {
        normal_wallets: [
          { currency: "USD", balance: "0" },
          { currency: "CNY", balance: "83.4993169" },
        ],
        bonus_wallets: [{ currency: "CNY", balance: "0.98089824" }],
      },
    },
  };
  // Every topped-up wallet is kept, the empty one too: the toolbar's chosen currency must not vanish when it empties.
  assert.deepEqual(
    platformBalances(cny).map((b) => b.id),
    ["normal:USD", "normal:CNY", "bonus:CNY"],
  );
  const empty = {
    code: 0,
    data: {
      biz_code: 0,
      biz_data: {
        normal_wallets: [
          { currency: "USD", balance: "0" },
          { currency: "CNY", balance: "0" },
        ],
        bonus_wallets: [],
      },
    },
  };
  assert.deepEqual(
    platformBalances(empty).map((b) => b.id),
    ["normal:USD", "normal:CNY"],
  );
  // Whatever currency the Platform reports is read as reported; none is assumed.
  const wallet = (currency: unknown) => ({ code: 0, data: { biz_code: 0, biz_data: { normal_wallets: [{ currency, balance: "3" }], bonus_wallets: [] } } });
  assert.deepEqual(platformBalances(wallet("EUR")), [{ id: "normal:EUR", label: "Topped-up balance", amount: 3, currency: "EUR", pool: "normal" }]);
  for (const bad of ["cny", "YUAN", "", null, 5]) assert.throws(() => platformBalances(wallet(bad)), /unsupported amount or currency/);

  mkdirSync(join(root, "dsh"), { recursive: true });
  writeFileSync(join(root, "dsh", ".credentials.yaml"), yaml);
  const sent: Array<{ url: string; headers: any }> = [];
  const fake = (async (url: string, init: any) => {
    sent.push({ url, headers: init.headers });
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const r = (await deepseekQuota(fake).read())!;
  assert.equal(r.balances!.length, 3);
  // The account is the sign-in: a digest, never the token itself.
  assert.match(r.account!.id!, /^sign-in:[0-9a-f]{16}$/);
  assert.ok(!r.account!.id!.includes("tok-123"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, PLATFORM_BALANCE);
  assert.equal(sent[0].headers["x-dsh-auth-token"], "tok-123");
  assert.ok(!JSON.stringify(sent).includes("not-sent")); // other secrets never leave

  rmSync(join(root, "dsh", ".credentials.yaml"));
  assert.equal(await deepseekQuota(fake).read(), null);
});
