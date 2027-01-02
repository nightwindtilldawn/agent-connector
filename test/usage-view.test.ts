// Synthetic usage only. Render the real components and shared controls with the app's JSX transforms.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { breakdown, dayStart, periodsFor, type Stats, type StatsSnapshot } from "../web/src/statsModel.ts";
import { usageEdges } from "../web/src/agent-usage.ts";

const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { ApiSetupLink } = await vite.ssrLoadModule("/src/ApiSetupLink.tsx");
const { SpendingOverview } = await vite.ssrLoadModule("/src/SpendingOverview.tsx");
const { UsageSummary } = await vite.ssrLoadModule("/src/UsageSummary.tsx");
const { SourceReport, UsageContext } = await vite.ssrLoadModule("/src/AgentUsage.tsx");
const { AccountSummary, costText } = await vite.ssrLoadModule("/src/UsageAccount.tsx");
const { LimitsPanel } = await vite.ssrLoadModule("/src/Limits.tsx");
const { StatsPage, StatsReport, UsageTable } = await vite.ssrLoadModule("/src/Stats.tsx");
const { ApiReadError } = await vite.ssrLoadModule("/src/api.ts");
const { ComparisonError, periodName } = await vite.ssrLoadModule("/src/statsModel.ts");
const checked = new Date(2026, 11, 26, 9, 30).getTime();

test("Integration and Usage show every returned window, with per-window dates and stale handling", () => {
  const at = Date.now() + 8_000_000;
  const windows = [
    { id: "other", name: "A new window", usedPercent: 12, resetAt: at },
    { id: "family", name: "Model with no reset", usedPercent: 100, resetAt: null },
    { id: "expired", name: "Expired", usedPercent: 9, resetAt: Date.now() - 10 },
    { id: "product:cli", name: "CLI", usedPercent: 41 },
  ];
  for (const agent of ["codex", "claude", "antigravity", "future-provider"]) {
    const quotas = [
      { agent, windows, observedAt: Date.now(), source: "offline" },
      { agent: "other", windows: [{ id: "weekly", name: "Foreign", usedPercent: 28 }] },
    ];
    const summary = (quotaFailed = false) =>
      renderToStaticMarkup(createElement(UsageContext.Provider, { value: { quotas, quotaFailed, days: 7 } }, createElement(UsageSummary, { agent })));
    for (const html of [summary(), renderToStaticMarkup(createElement(AccountSummary, { charges: [], build: false, quotas: quotas.slice(0, 1) }))]) {
      for (const text of [
        "A new window",
        "88% remaining",
        new Date(at).toLocaleString(),
        "Model with no reset",
        "0% remaining",
        "Reset time unknown",
        "9% used at last reading",
        "41% of shared credits",
      ])
        assert.ok(html.includes(text), text);
      assert.doesNotMatch(html, /Foreign|91% remaining|59% remaining/);
    }
    assert.doesNotMatch(summary(true), /% remaining/);
  }
});

test("An absent desktop bridge shows applicable API setup without a key field or invented connection", () => {
  const render = (agent: string) => renderToStaticMarkup(createElement(ApiSetupLink, { agent }));
  assert.match(render("codex"), /OpenAI API/);
  assert.match(render("codex"), /Unavailable/);
  assert.doesNotMatch(render("codex"), /<button|<input|Connected/);
  assert.equal(render("unsupported"), "");
});

test("Budget totals never advertise shared availability or count external spending", () => {
  const view = {
    month: "2026-12",
    providers: [
      { charged: 10, reserved: 5, pending: 1 },
      { charged: 3, reserved: 0, pending: 1 },
    ],
  };
  const html = renderToStaticMarkup(createElement(SpendingOverview, { view, stale: true }));
  assert.match(html, /Last known spending/);
  assert.match(html, /Provider Managed charges are external/);
  assert.match(html, /\$0\.13/);
  assert.match(html, /\$0\.05/);
  assert.doesNotMatch(html, /remaining|available/i);
});

test("Both overview and detail distinguish withheld receipts, confirmed zero and pending charges", () => {
  for (const detail of [true, false]) {
    assert.equal(costText([], detail), "Unreported");
    assert.match(costText([{ cents: 0, pending: 0 }], detail), /^\$0\.00/);
    assert.equal(costText([{ cents: null, pending: 1 }], detail), "1 pending");
  }
});

for (const inspector of [false, true]) {
  const render = (props: object) => renderToStaticMarkup(createElement(LimitsPanel, { inspector, quotas: [], ...props }));
  const surface = inspector ? "inspector" : "standalone";

  test(`${surface} limits stop loading after failure, distinguish no limits and date the last good read`, () => {
    assert.match(render({ loading: true }), /Reading limits/);
    const unread = render({ unavailable: true });
    assert.doesNotMatch(unread, /Reading limits|No plan limits available/);
    assert.match(unread, /Could not load plan limits/);
    assert.match(unread, /Retry/);
    assert.match(render({ updatedAt: checked }), /No plan limits available/);
    const stale = render({ unavailable: true, updatedAt: checked, quotas: [{ agent: "a", windows: [{ id: "a", name: "Day", usedPercent: 0 }] }] });
    assert.match(stale, /stale/i);
    assert.ok(stale.includes(new Date(checked).toLocaleString()));
    assert.match(stale, /0% used/);
    assert.doesNotMatch(stale, /100% remaining/);
  });

  test(`${surface} expired cached limits do not advertise remaining capacity`, () => {
    const html = render({
      updatedAt: Date.now(),
      quotas: [{ agent: "a", windows: [{ id: "day", name: "Day", usedPercent: 25, resetAt: Date.now() - 86400000 }] }],
    });
    assert.match(html, /25% used at last reading/);
    assert.match(html, /Stale · Reset/);
    assert.doesNotMatch(html, /remaining|Resets any moment/);
  });

  test(`${surface} limits label remaining, used, reset and shared credits and never infer a limit`, () => {
    const html = render({
      quotas: [
        {
          agent: "a",
          windows: [
            { id: "day", name: "Daily", usedPercent: 90, resetAt: null },
            { id: "product:cli", name: "CLI", usedPercent: 60 },
          ],
        },
        { agent: "b", windows: [], notice: "Unlimited by provider" },
        { agent: "c", windows: [] },
      ],
    });
    for (const text of ["90% used", "10% remaining", "Reset time unknown", "60% of shared credits", "Unlimited by provider", "Usage unavailable"])
      assert.ok(html.includes(text), text);
    assert.doesNotMatch(html, /40% remaining/);
  });
}

test("Statistics uses one keyboard stop for the five ranges", () => {
  const page = renderToStaticMarkup(createElement(StatsPage, { changes: new EventTarget(), onOpen() {} }));
  assert.match(page, /<select\b/);
  assert.equal(page.match(/<option\b/g)?.length, 5);
  assert.match(page, /<option value="7d" selected="">7 days<\/option>/);
});

const { edges } = periodsFor("7d", checked);
const row = (b: number, agent: string, output: number) => ({
  b,
  agent,
  session: `${agent}:1`,
  model: "test",
  output,
  input: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
});
const sessions: Stats["sessions"] = Object.fromEntries(
  ["alpha", "beta"].map((agent) => {
    const key = `${agent}:1`;
    return [key, { key, agent, title: agent, project: `/${agent}`, cwd: null, label: null }];
  }),
);
const firstAt = { alpha: dayStart(edges[0], -14), beta: dayStart(edges[0], -13) };
const stats: Stats = {
  edges,
  firstAt,
  rows: [row(0, "alpha", 2000), row(0, "beta", 6800), row(1, "alpha", 84500)],
  sessions,
  reported: {
    alpha: { reasoning: false, cacheRead: false, cacheWrite: true },
    beta: { reasoning: false, cacheRead: false, cacheWrite: true },
  },
};
const prior: Stats = { ...stats, edges: [dayStart(edges[0], -7), edges[0]], rows: [row(0, "alpha", 80000)] };
const snapshot: StatsSnapshot = { stats, prior, unit: "day" };
const renderStats = (value: StatsSnapshot | null, selected: number | null = null, cause?: Error) =>
  renderToStaticMarkup(
    createElement(StatsReport, {
      query: { range: "7d", first: edges[0], last: edges.at(-1) },
      usage: { value, updatedAt: value ? checked : null, failure: cause ? { cause, refresh: false } : null, loading: false, activity: null },
      selected,
      onQuery() {},
      onOpen() {},
      setSelected() {},
    }),
  );

test("statistics distinguish unavailable, unsupported, stale and recovered without a false trend", () => {
  const unsupported = renderStats(null, null, new ApiReadError("/api/stats", 404));
  assert.match(unsupported, /This engine does not support Statistics/);
  assert.match(unsupported, /Retry statistics/);
  assert.doesNotMatch(unsupported, /Reading statistics|stats-figure-value/);
  const firstFailed = renderStats(null, null, new ApiReadError("/api/stats", 503));
  assert.match(firstFailed, /HTTP 503/);
  assert.doesNotMatch(firstFailed, /stale/);
  const stale = renderStats(snapshot, null, new ComparisonError());
  assert.match(stale, /Statistics are stale/);
  assert.match(stale, /comparison period could not be loaded/);
  assert.ok(stale.includes(new Date(checked).toLocaleString()));
  assert.match(stale, /93.3K/);
  assert.equal(stale.match(/ui-notice--danger/g)?.length, 1);
  assert.doesNotMatch(stale, /stats-delta|Reading statistics…/);
  const recovered = renderStats(snapshot);
  assert.doesNotMatch(recovered, /stale|Retry statistics/);
  assert.match(recovered, /stats-delta/);
});

test("one period drives figures, agent and project rankings, selection and reset", () => {
  const initial = renderStats(snapshot);
  const selected = renderStats(snapshot, edges[0]);
  assert.match(initial, /stats-figure-value"[^>]*>93\.3K/);
  assert.match(initial, /Focus period/);
  assert.equal(initial.match(/class="stats-hit"/g)?.length, 7);
  assert.doesNotMatch(initial, /Show the whole period/);
  assert.match(selected, /stats-figure-value"[^>]*>8\.8K/);
  assert.match(selected, /Show the whole period/);
  assert.ok(selected.includes(`<option value="${edges[0]}" selected="">${periodName(edges[0], edges[1], "day", true)}`));
  for (const total of ["6.8K", "2K"]) assert.equal(selected.match(new RegExp(`stats-row-value"[^>]*>${total}</span>`, "g"))?.length, 2);
  assert.doesNotMatch(selected, /stats-delta/);
  assert.match(selected, /stats-selected/);
  assert.equal(renderStats(snapshot), initial);
  // Both shared radio groups have a single keyboard stop. The image has none.
  const radios = Array.from(selected.matchAll(/<button [^>]*role="radio"[^>]*>/g), (m) => m[0]);
  assert.equal(radios.length, 6);
  assert.equal(radios.filter((tag) => tag.includes('aria-checked="true"') && tag.includes('tabindex="0"')).length, 2);
  assert.equal(radios.filter((tag) => tag.includes('tabindex="-1"')).length, 4);
  assert.doesNotMatch(selected, /<rect [^>]*tabindex=/);
});

test("legend and plot use the same two distinct SVG patterns, including when an agent is outside the registry", () => {
  const markup = renderStats(snapshot);
  const keys = new Set(Array.from(markup.matchAll(/class="stats-pattern-key"><rect [^>]*fill="url\(#([^)]+)\)"/g), (m) => m[1]));
  const chart = new Set(Array.from(markup.matchAll(/class="stats-series" fill="url\(#([^)]+)\)"/g), (m) => m[1]));
  assert.match(markup, /class="stats-coverage-key"><svg[^>]*class="stats-pattern-key"><defs><pattern[^>]*>[\s\S]*?stats-hatch-line/);
  assert.equal(keys.size, 2);
  assert.deepEqual(keys, chart);
  const paths = new Set(Array.from(markup.matchAll(/<path d="([^"]+)" class="stats-series-ink"/g), (m) => m[1]));
  assert.equal(paths.size, 2);
});

test("no report, pre-ledger date, and a measured zero stay distinct in every breakdown and the date table", () => {
  const partial: Stats = { ...stats, firstAt: { alpha: edges[2], beta: edges[2] }, rows: [row(3, "alpha", 42)] };
  const missing = renderStats({ ...snapshot, stats: partial }, edges[0]);
  assert.match(missing, /stats-figure-value none">Not recorded/);
  assert.match(missing, /stats-figure-value none">Not reported/);
  assert.match(missing, /stats-unrecorded/);
  assert.match(missing, /stats-row-status">Not recorded yet/);
  assert.doesNotMatch(missing, /No usage in this period|stats-figure-value"[^>]*>0</);
  const zero = renderStats({ ...snapshot, stats: partial }, edges[2]);
  assert.match(zero, /stats-figure-value"[^>]*>0</);
  assert.match(zero, /No usage in this period/);
  const table = renderToStaticMarkup(
    createElement(UsageTable, {
      stats: partial,
      view: breakdown(partial, "output", 2),
      unit: "day",
      agents: ["alpha", "beta"],
      labels: edges.slice(0, -1).map((start, i) => periodName(start, edges[i + 1], "day", true)),
      only: 2,
      onPick() {},
    }),
  );
  assert.equal(table.match(/<th scope="row"><button/g)?.length, 7);
  assert.equal(table.match(/aria-pressed="true"/g)?.length, 1);
  assert.ok(table.includes(`aria-pressed="true">${periodName(edges[2], edges[3], "day", true)}`));
  assert.match(table, />—</);
  assert.match(table, /<td class="num">0<\/td>/);
  const empty = renderStats({ ...snapshot, stats: { ...partial, rows: [], firstAt: {} } });
  assert.match(empty, /No token usage has been recorded/);
  assert.doesNotMatch(empty, /stats-figure-value|stats-delta/);
});

test("Statistics keep historical Cursor totals visible without treating missing current coverage as zero", () => {
  const historical: Stats = {
    ...stats,
    rows: [row(0, "grok-acp", 15)],
    sessions: {
      ...sessions,
      "grok-acp:1": { key: "grok-acp:1", agent: "grok-acp", title: "Cursor", project: "/cursor", cwd: null, label: null },
    },
    firstAt: { "grok-acp": edges[0] },
    availability: { "grok-acp": "unavailable" },
  };
  const markup = renderStats({ ...snapshot, stats: historical });
  assert.match(markup, /Token counts are unavailable for Cursor desktop sessions/);
  assert.match(markup, /Totals include only recorded usage/);
  assert.match(markup, /stats-figure-value"[^>]*>15</);
  assert.doesNotMatch(markup, /No token usage has been recorded yet/);
  const empty = renderStats({
    ...snapshot,
    stats: { ...historical, rows: [], firstAt: {}, availability: { "grok-acp": "unavailable" } },
  });
  assert.match(empty, /Token counts are unavailable for Cursor desktop sessions/);
  assert.doesNotMatch(empty, /No token usage has been recorded yet/);
  assert.doesNotMatch(empty, /stats-figure-value"[^>]*>0</);
});

test("Statistics and Usage represent partial Cursor measurements without treating them as complete", () => {
  const historical: Stats = {
    ...stats,
    rows: [row(0, "grok-acp", 15)],
    sessions: {
      ...sessions,
      "grok-acp:1": { key: "grok-acp:1", agent: "grok-acp", title: "Cursor", project: "/cursor", cwd: null, label: null },
    },
    firstAt: { "grok-acp": edges[0] },
    availability: { "grok-acp": "partial" },
  };
  const markup = renderStats({ ...snapshot, stats: historical });
  assert.match(markup, /Some Cursor desktop token counts are missing/);
  assert.match(markup, /Recorded totals are incomplete/);
  assert.match(markup, /stats-figure-value"[^>]*>15</);
  assert.doesNotMatch(markup, /No token usage has been recorded yet/);
  const html = renderToStaticMarkup(
    createElement(
      UsageContext.Provider,
      {
        value: {
          days: 7,
          edges: usageEdges(7),
          usage: {
            models: [{ agent: "grok-acp", model: "grok-4.7-build", origin: "grok", input: 10, output: 5, requests: null, period: 0 }],
            charges: [],
            availability: { "grok-acp": "partial" },
          },
        },
      },
      createElement(UsageSummary, { agent: "grok-acp", onOpen() {} }),
    ),
  );
  assert.match(html, /15<small> tokens<\/small><\/div><span>Grok models · Last 7 days/);
  // What is missing could be a third-party model's, so no use is claimed.
  assert.match(html, /None recorded<\/div><span>Third-party models · Last 7 days/);
  assert.match(html, /Some Cursor desktop token counts are missing. Recorded totals are incomplete/);
  assert.doesNotMatch(html, /No recorded usage/);
});

test("Usage keeps historical Cursor tokens visible while current measurement is unavailable", () => {
  const html = renderToStaticMarkup(
    createElement(
      UsageContext.Provider,
      {
        value: {
          days: 7,
          edges: usageEdges(7),
          usage: {
            models: [{ agent: "grok-acp", model: "grok-4.7-build", origin: "grok", input: 10, output: 5, requests: null, period: 0 }],
            charges: [],
            availability: { "grok-acp": "unavailable" },
          },
        },
      },
      createElement(UsageSummary, { agent: "grok-acp", onOpen() {} }),
    ),
  );
  assert.match(html, /15/);
  assert.match(html, /Token counts are unavailable for Cursor desktop sessions. Totals include only recorded usage/);
  assert.doesNotMatch(html, /No recorded usage/);
  const missing = renderToStaticMarkup(
    createElement(
      UsageContext.Provider,
      { value: { days: 7, usage: { models: [], charges: [], availability: { "grok-acp": "unavailable" } } } },
      createElement(UsageSummary, { agent: "grok-acp", onOpen() {} }),
    ),
  );
  assert.match(missing, /Unavailable/);
  assert.doesNotMatch(missing, /No recorded usage|>0</);
});

test("An earlier Cursor record does not establish zero use in a later unreadable period", () => {
  const html = renderStats({ ...snapshot, stats: { ...stats, rows: [], firstAt: { "grok-acp": edges[0] - 1 }, availability: { "grok-acp": "unavailable" } } });
  assert.match(html, /Unavailable/);
  assert.doesNotMatch(html, /stats-figure-value"[^>]*>0<|No usage in this period|stats-delta/);
});

test("Cursor report and summary agree, and the warning does not leak to other integrations", () => {
  for (const state of ["unavailable", "partial"]) {
    const usage = {
      models: [{ agent: "grok-acp", model: "grok-4.7-build", origin: "grok", input: 10, output: 5, requests: null, period: 0 }],
      charges: [],
      availability: { "grok-acp": state },
    };
    const render = (child: ReturnType<typeof createElement>) =>
      renderToStaticMarkup(createElement(UsageContext.Provider, { value: { days: 7, edges: usageEdges(7), usage } }, child));
    const report = render(createElement(SourceReport, { agent: "grok-acp", filter: "", setFilter() {} }));
    const note =
      state === "partial"
        ? /Some Cursor desktop token counts are missing. Recorded totals are incomplete/
        : /Token counts are unavailable for Cursor desktop sessions. Totals include only recorded usage/;
    assert.match(report, note);
    assert.match(report, /CLI transcript/);
    assert.doesNotMatch(render(createElement(UsageSummary, { agent: "codex", onOpen() {} })), /Cursor desktop|Tokens unavailable/);
  }
});

test("Cursor's logged desktop calls are counted as its usage, under each model and as desktop sessions", () => {
  const row = { agent: "grok-acp", period: 0, requests: 2, origin: "cursor-log" };
  const usage = {
    models: [
      { ...row, model: "grok-4.7", input: 120_000, output: 5_000 },
      { ...row, model: "claude-opus-5.6", input: 30_000, output: 1_000 },
    ],
    charges: [],
  };
  const render = (filter = "") =>
    renderToStaticMarkup(
      createElement(
        UsageContext.Provider,
        { value: { usage, edges: usageEdges(7), days: 7 } },
        filter ? null : createElement(UsageSummary, { agent: "grok-acp" }),
        createElement(SourceReport, { agent: "grok-acp", filter, setFilter() {} }),
      ),
    );
  const all = render();
  assert.match(all, /<strong>156K<\/strong>/);
  assert.match(all, /Desktop session/);
  assert.match(all, /Claude Opus 5\.6<\/strong><small>Third party/);
  assert.doesNotMatch(all, /Latest desktop reading|excluded from totals|unavailable for Cursor desktop/);
  assert.match(render("claude-opus-5.6"), /31K/);
});

test("Cursor has one meter for Grok models and one for third-party models, in the summary and the report", () => {
  const row = { agent: "grok-acp", period: 0, requests: 2, input: 0, output: 0 };
  const models = [
    { ...row, model: "grok-4.7", origin: "cursor-log", input: 120_000 },
    { ...row, model: "grok-4.7-build", origin: "grok", output: 5_000 },
    { ...row, model: "gemini-4-neon", origin: "cursor-log", input: 30_000 },
    { ...row, model: "claude-opus-5.6", origin: "cursor-log", output: 1_000 },
    { ...row, model: "Unknown", origin: "cursor-cloud", input: 7_000 },
    // Another agent's own use of the same model is no part of either.
    { ...row, agent: "claude", model: "claude-opus-5.6", input: 900_000 },
  ];
  type Shown = { usage?: object; failed?: boolean; filter?: string };
  const render = ({ usage = { models, charges: [] }, failed, filter = "" }: Shown, kind: "summary" | "report") =>
    renderToStaticMarkup(
      createElement(
        UsageContext.Provider,
        { value: { usage, failed, edges: usageEdges(7), days: 7 } },
        kind === "summary" ? createElement(UsageSummary, { agent: "grok-acp" }) : createElement(SourceReport, { agent: "grok-acp", filter, setFilter() {} }),
      ),
    );
  const summary = render({}, "summary");
  assert.match(summary, /125K<small> tokens<\/small><\/div><span>Grok models · Last 7 days/);
  assert.match(summary, /31K<small> tokens<\/small><\/div><span>Third-party models · Last 7 days/);
  assert.match(summary, /Other or unnamed models · 7K tokens/);
  // The report's model filter is for its chart. The meters stay whole.
  for (const filter of ["", "gemini-4-neon"]) {
    const report = render({ filter }, "report");
    assert.match(report, /Grok models · Last 7 days<\/small><strong>125K tokens/);
    assert.match(report, /Third-party models · Last 7 days<\/small><strong>31K tokens/);
    assert.match(report, /Other or unnamed models · 7K tokens/);
  }
  const grokOnly = { models: models.slice(0, 2), charges: [] };
  assert.match(render({ usage: grokOnly }, "report"), /Third-party models · Last 7 days<\/small><strong>None recorded/);
  assert.doesNotMatch(render({ usage: grokOnly }, "report"), /Other or unnamed/);
  const unavailable = { ...grokOnly, availability: { "grok-acp": "unavailable" } };
  assert.match(render({ usage: unavailable }, "report"), /Third-party models · Last 7 days<\/small><strong>Unavailable/);
  for (const [failed, text] of [
    [true, "Unavailable"],
    [false, "Reading…"],
  ] as const) {
    const html = renderToStaticMarkup(
      createElement(UsageContext.Provider, { value: { failed, edges: usageEdges(7), days: 7 } }, createElement(UsageSummary, { agent: "grok-acp" })),
    );
    assert.equal(html.split(`<div class="manage-stat">${text}</div>`).length, 3, text);
  }
});
