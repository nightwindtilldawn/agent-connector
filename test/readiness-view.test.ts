// Tool readiness as the owner reads it (web/src/readiness-view.ts): the one-word state and the six rows.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionReadiness } from "../src/api-types.ts";
import { ago, readinessRows, readinessSummary, readingStale, recordedRow, shownSummary, unattributedNote } from "../web/src/readiness-view.ts";

const NOW = 1_800_000_000_000;
const unknown = (reason: string) => ({ state: "unknown" as const, reason });
/** A session whose client started, listed its tools and was identified at startup; nothing has been called. */
const loaded = (): SessionReadiness => ({
  supported: { state: true },
  connected: { state: true, at: NOW - 20_000 },
  advertised: { state: true, at: NOW - 20_000, tools: ["whoami", "list_sessions", "send_message"] },
  sessionVerified: { state: true, by: "handshake", trust: "corroborated", at: NOW - 20_000 },
  authorized: { state: true, tools: ["whoami", "list_sessions", "send_message"] },
  observedWorking: unknown("No tool call from this session has completed under a live grant."),
  unattributedRelays: 0,
});

test("the summary says one thing, and only an unfinished connection asks for attention", () => {
  const s = loaded();
  assert.deepEqual(readinessSummary(s), { tone: "success", label: "Tools loaded" });
  assert.deepEqual(readinessSummary({ ...s, observedWorking: { state: true, at: NOW, tool: "whoami" } }), { tone: "success", label: "Working" });
  assert.deepEqual(readinessSummary({ ...s, advertised: { state: false, reason: "The client has not listed the tools yet." } }), {
    tone: "info",
    label: "Connected",
  });
  assert.deepEqual(readinessSummary({ ...s, advertised: unknown("The tool list changed after it was advertised.") }), {
    tone: "neutral",
    label: "Tool list changed",
  });
  assert.deepEqual(readinessSummary({ ...s, connected: { state: false, reason: "The relay started, but its client has not completed MCP initialization." } }), {
    tone: "warning",
    label: "Not connected",
  });
  // Not knowing isn't a warning: a session without the plugin, or one behind a shared connection, reads "Unknown".
  const blank = { ...s, connected: unknown("No relay has reported for this session."), advertised: unknown("x"), sessionVerified: unknown("x") };
  assert.deepEqual(readinessSummary(blank), { tone: "neutral", label: "Unknown" });
  // Access the owner took away is stated plainly, whatever the client reports.
  assert.deepEqual(readinessSummary({ ...s, authorized: { state: false, reason: "You revoked this session's access." } }), {
    tone: "neutral",
    label: "No access",
  });
  assert.deepEqual(readinessSummary({ ...blank, authorized: { state: false, reason: "revoked" } }), { tone: "neutral", label: "No access" });
  assert.deepEqual(readinessSummary({ ...s, supported: { state: false }, authorized: { state: false } }), { tone: "neutral", label: "No tools" });
  // A session never reads as loaded or working from anything but its own connection and list.
  for (const tools of [blank, { ...blank, observedWorking: { state: true as const, at: NOW, tool: "whoami" } }])
    assert.notEqual(readinessSummary(tools).tone, "success");
});

test("the six rows say yes, no or unknown in words, with what is worth knowing", () => {
  const rows = readinessRows(loaded(), NOW);
  assert.deepEqual(
    rows.map((r) => [r.id, r.label, r.tone, r.value, r.note]),
    [
      ["supported", "Agent offers tools", "success", "Yes", undefined],
      ["connected", "Client connected", "success", "Yes · just now", undefined],
      ["advertised", "Tools listed", "success", "Yes · 3 tools · just now", undefined],
      ["sessionVerified", "Session identified", "success", "Yes · at startup · confirmed by Agent Connector · just now", undefined],
      ["authorized", "Allowed now", "success", "Yes · 3 tools", undefined],
      ["observedWorking", "Seen working", "neutral", "Unknown", "No tool call from this session has completed under a live grant."],
    ],
  );
  const called = readinessRows(
    {
      ...loaded(),
      sessionVerified: { state: true, by: "call", trust: "routing", at: NOW - 5 * 60_000 },
      authorized: { state: true, tools: ["whoami"], reason: "Listed for the lowest identity level: this session's identity has not been checked recently." },
      observedWorking: { state: true, at: NOW - 2 * 3_600_000, tool: "send_message" },
    },
    NOW,
  );
  assert.equal(called[3].value, "Yes · by a tool call · named by its client · 5 min ago");
  assert.deepEqual(
    [called[4].value, called[4].note],
    ["Yes · 1 tool", "Listed for the lowest identity level: this session's identity has not been checked recently."],
  );
  assert.equal(called[5].value, "Yes · send_message · 2 h ago");
  // No is quiet except where something started and didn't finish.
  const stuck = readinessRows(
    {
      ...loaded(),
      connected: { state: false, reason: "The relay started, but its client has not completed MCP initialization.", at: NOW },
      authorized: { state: false, reason: "You revoked this session's access." },
    },
    NOW,
  );
  assert.deepEqual(
    [stuck[1].tone, stuck[1].value, stuck[1].note],
    ["warning", "No", "The relay started, but its client has not completed MCP initialization."],
  );
  assert.deepEqual([stuck[4].tone, stuck[4].value, stuck[4].note], ["off", "No", "You revoked this session's access."]);
  // The value stays a few words, so it fits one line in a narrow window; the sentence goes in the note.
  for (const row of [...rows, ...called, ...stuck]) assert.ok(row.value.length <= 60, row.value);
  // Every row carries its state as a word: colour is never the only cue.
  for (const row of [...rows, ...called, ...stuck]) assert.match(row.value, /^(Yes|No|Unknown)\b/);
});

test("ages and shared connections read plainly", () => {
  assert.equal(ago(undefined, NOW), null);
  assert.equal(ago(NOW + 5_000, NOW), "just now", "a clock a little ahead is not a negative age");
  assert.equal(ago(NOW - 44_000, NOW), "just now");
  assert.equal(ago(NOW - 50_000, NOW), "1 min ago");
  assert.equal(ago(NOW - 59 * 60_000, NOW), "59 min ago");
  assert.equal(ago(NOW - 3 * 3_600_000, NOW), "3 h ago");
  assert.equal(unattributedNote(1), "1 connected client not tied to a session");
  assert.equal(unattributedNote(3), "3 connected clients not tied to a session");
});

test("a reading left on screen goes out of date and stops claiming a current state", () => {
  assert.equal(readingStale(NOW, NOW + 89_999, 90_000), false);
  assert.equal(readingStale(NOW, NOW + 90_000, 90_000), true);
  const working = { ...loaded(), observedWorking: { state: true as const, at: NOW, tool: "whoami" } };
  assert.deepEqual(shownSummary(working, false), { tone: "success", label: "Working" });
  // The words stay, so the page still says what was read; the colour that says "this is so now" goes.
  assert.deepEqual(shownSummary(working, true), { tone: "neutral", label: "Working" });
  assert.deepEqual(shownSummary({ ...loaded(), connected: { state: false } }, true), { tone: "neutral", label: "Not connected" });
});

test("an agent's recorded startup reads as the furthest point reached, and says when it is out of date", () => {
  assert.deepEqual(recordedRow({ status: "resolved", phase: "listed", at: NOW - 40_000 }, NOW), { tone: "success", value: "Tools listed · just now" });
  assert.deepEqual(recordedRow({ status: "resolved", phase: "initialized", at: NOW - 120_000 }, NOW), {
    tone: "neutral",
    value: "Connected, tools not listed · 2 min ago",
  });
  assert.equal(recordedRow({ status: "resolved", phase: "started", at: NOW }, NOW).tone, "warning");
  const stale = recordedRow({ status: "stale", lastPhase: "listed", at: NOW - 3 * 3_600_000 }, NOW);
  assert.deepEqual([stale.tone, stale.value], ["neutral", "Out of date"]);
  assert.equal(stale.note, "Last recorded: tools listed · 3 h ago. No newer confirmation is recorded.");
  assert.deepEqual(recordedRow({ status: "unknown" }, NOW).value, "Nothing recorded");
  assert.equal(recordedRow({ status: "disputed" }, NOW).value, "Unknown");
});
