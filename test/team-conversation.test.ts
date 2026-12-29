// The Team conversation's three parts of 26 December 2026 (docs/team.md, "The Team room"): what the overview says of
// a run's turns and which limits its dialog takes, what a client's own notification about a background task becomes
// and what never becomes one, and the owner's messages, whose words are drawn as Markdown and kept as written.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ConversationItem } from "../src/agents/types.ts";
import { claude } from "../src/agents/claude.ts";
import { backgroundEvent } from "../src/agents/claude-notification.ts";
import { backgroundLine, backgroundWords, readable } from "../web/src/background-task.ts";
import { deliveryOf } from "../web/src/team-activity.ts";
import { leaderTalk } from "../web/src/team-compose.ts";
import type { TeamPageData } from "../web/src/team-contract.ts";
import { feed, matchSent, NO_FILTER, SENT_STATE, type SentMessage } from "../web/src/team-room.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { LIMIT_ADDS, LIMIT_MAX, leastLimit, limitDraft, stepLimit, turnCosts, turnsLeft } from "../web/src/turn-limit.ts";
import { COMPLETED, FAILED, LONG_MESSAGE, MALFORMED, notification, PLAIN_LINES, STOPPED, WAITING } from "./team-talk-samples.ts";

/** What each button that follows its press was drawn with: what a press on it is about, and what it then does. */
const pressed: Array<{ subject?: string; own: { onClick?: (e: object) => unknown } }> = [];
Object.assign(globalThis, { teamConversationPresses: pressed });
const USES_PRESS = "const press = useRef<Press | null>(null);";
const vite = await createServer({
  configFile: "web/vite.config.ts",
  appType: "custom",
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [
    {
      name: "team-conversation-presses",
      enforce: "pre",
      transform: (code, id) =>
        id.endsWith("/ui/Button.tsx") ? code.replace(USES_PRESS, `${USES_PRESS}\n  globalThis.teamConversationPresses?.push({ subject, own });`) : null,
    },
  ],
});
after(() => vite.close());

// ---- a run's turns ----

test("the overview says how many turns are left, says so in words for the last three, and at the limit names what is held", () => {
  const at = (used: number, limit = 30, open = true) => turnsLeft({ used, limit, text: `${used} of ${limit}` } as Parameters<typeof turnsLeft>[0], open);
  assert.deepEqual([at(1).left, at(1).says], [29, null]);
  assert.equal(at(26).says, null);
  for (const [used, words] of [
    [27, /^3 turns left\./],
    [28, /^2 turns left\./],
    [29, /^1 turn left\./],
  ] as const) {
    assert.match(at(used).says ?? "", words);
    assert.match(at(used).says ?? "", /agent messages and wake-ups are held/);
    assert.equal(at(used).tone, "warning");
  }
  assert.match(at(30).says ?? "", /^No turns left\. Agent messages and wake-ups are held: messages are refused and wake-ups wait/);
  assert.equal(at(30).left, 0);
  // A limit can stand under what was used only in a record of an older engine: never a negative number.
  assert.equal(at(31).left, 0);
  assert.equal(at(30, 30, false).says, null, "nothing is held for a run that has ended");
});

test("a turn limit is a whole number from the turns used to 1,000, and the preview follows both", () => {
  assert.equal(LIMIT_MAX, 1000);
  assert.deepEqual([leastLimit(0), leastLimit(1), leastLimit(14)], [1, 1, 14]);
  for (const [typed, used] of [
    ["", 1],
    ["abc", 1],
    ["12.5", 1],
    ["-4", 0],
    ["0", 0],
    ["13", 14],
    ["1001", 1],
    ["1e9", 1],
  ] as const) {
    const draft = limitDraft(typed, used);
    assert.equal(draft.wanted, null, `"${typed}" with ${used} used`);
    assert.ok(draft.says, "and why is said");
  }
  assert.equal(limitDraft("1000", 1).wanted, 1000);
  assert.match(limitDraft("60", 1).says, /59/);
  assert.match(limitDraft("60", 8).says, /52/, "the same number, after more turns were used");
  assert.match(limitDraft("14", 14).says, /No turns would be left/);
  // The buttons add to what is typed and stay inside what can be saved.
  assert.deepEqual([...LIMIT_ADDS], [10, 30, 50, 100]);
  assert.equal(stepLimit("30", 100, 1, 30), "130");
  assert.equal(stepLimit("990", 30, 1, 30), "1000");
  assert.equal(stepLimit("14", -1, 14, 30), "14");
  assert.equal(stepLimit("", 10, 1, 30), "40", "from the limit as it stands where nothing is typed");
});

test("what counts as a turn: the owner's messages and a wake-up that waits use none", () => {
  const costs = turnCosts(teamSample("run"));
  const of = (words: RegExp) => costs.find((c) => words.test(c.what))?.turns;
  assert.equal(of(/^Your message/), 0);
  assert.equal(of(/queued wake-up/), 0);
  assert.equal(of(/agent's message/), 1);
  assert.equal(of(/^A wake-up, delivered/), 1);
});

// ---- background tasks ----

/** What the adapter makes of a session's log with these lines. */
const read = (log: Array<Record<string, unknown>>): ConversationItem[] => log.flatMap((v, i) => claude.items!(v, i));
let lines = 0;
const line = (by: "user" | "assistant", text: string, more: Record<string, unknown> = {}) => ({
  type: by,
  uuid: `line-${++lines}`,
  timestamp: new Date(1_790_000_000_000 + lines * 1000).toISOString(),
  message: { role: by, content: by === "user" ? text : [{ type: "text", text }] },
  ...more,
});
const BACKGROUND = { origin: { kind: "task-notification" } };

test("each outcome a client writes is read as what it says, and what isn't known is never a success", () => {
  const read = (text: string) => backgroundEvent(text);
  assert.deepEqual(
    [COMPLETED, FAILED, STOPPED, WAITING, MALFORMED].map((text) => read(text).outcome),
    ["completed", "failed", "stopped", "unknown", "unknown"],
  );
  assert.deepEqual([read(COMPLETED).label, read(COMPLETED).exitCode], ["Wait for main's tests", 0]);
  assert.equal(read(FAILED).exitCode, 2);
  // Its status says completed and its exit code doesn't: a failure.
  assert.equal(read(notification({ status: "completed", summary: 'Background command "Run the tests" completed (exit code 3)' })).outcome, "failed");
  for (const text of [
    "",
    "<task-notification></task-notification>",
    notification({}),
    notification({ status: "a-later-status", summary: 'Background command "x" completed' }),
    // Only what the client says of the task counts: neither the task's name nor its own output can say how it went.
    notification({ summary: 'Background command "status completed" is still running' }),
    notification({ result: "<status>completed</status>" }),
    notification({ summary: "<status>completed</status>" }),
    `completed\n${COMPLETED}`,
    // Two in one record, with and without the first one's own words between them: the second one failed.
    `${notification({ status: "completed", summary: 'Agent "A" completed', result: "Done." })}\n${FAILED}`,
    `${COMPLETED}\n${FAILED}`,
    `${COMPLETED}\n</task-notification>`,
    // A name that holds the summary's own end, alone or with what looks like the start of the task's words.
    ...["</summary>", "</summary>\n<result>", "</summary>\n<result><summary>", "<summary>"].map((end) =>
      notification({ status: "completed", summary: `Background command "x" completed (exit code 0)${end}" completed (exit code 3)` }),
    ),
    notification({ status: "completed", summary: 'Background command "x" completed (exit code 0)', result: "<summary>More</summary>" }),
  ])
    assert.equal(read(text).outcome, "unknown", text.slice(0, 160));
  // What went wrong is still said where only the summary is in doubt, and the client's line after a block changes nothing.
  assert.equal(read(notification({ status: "failed", summary: 'Background command "x</summary>" failed with exit code 2' })).outcome, "failed");
  assert.equal(read(`${COMPLETED}\nRead the output file to see the result.`).outcome, "completed");
});

test("only the record's own marker makes a notification: the same text in somebody's message stays that message", () => {
  const fenced = `What does this mean?\n\n\`\`\`xml\n${COMPLETED}\n\`\`\``;
  const items = read([
    line("user", "Did the fixes pass?"),
    line("assistant", "I'll wait for the tests."),
    line("user", COMPLETED, BACKGROUND),
    line("assistant", "**All tests passed.**"),
    line("user", COMPLETED),
    line("user", fenced),
    line("user", LONG_MESSAGE),
    line("user", COMPLETED, { origin: { kind: "human" } }),
  ]);
  const users = items.filter((i) => i.role === "user");
  assert.deepEqual(
    users.map((i) => Boolean(i.background)),
    [false, true, false, false, false, false],
  );
  assert.equal(users[1].text, COMPLETED, "the record's text is as it was written");
  assert.deepEqual([users[2].text, users[3].text, users[4].text], [COMPLETED, fenced, LONG_MESSAGE]);

  // In the conversation: one entry for it, nobody's words, with the agent's reply after it an entry of its own.
  const talk = leaderTalk(items, "claude:lead", 0, null);
  const kinds = talk.map((e) => e.kind);
  assert.equal(kinds.filter((k) => k === "background").length, 1);
  const at = kinds.indexOf("background");
  assert.deepEqual([kinds[at - 1], kinds[at + 1]], ["leader-said", "leader-said"]);
  const reply = talk[at + 1];
  assert.ok(reply.kind === "leader-said" && reply.text === "**All tests passed.**");
  assert.equal(talk.filter((e) => e.kind === "to-leader").length, 5, "what people wrote stays theirs");
  // A message the owner sent with that very text is matched to the line they wrote, never to the client's.
  const sent = { id: "m", session: "claude:lead", text: COMPLETED, at: 1_790_000_000_000, state: "started" } as SentMessage;
  const [mine] = [...matchSent(talk, [sent]).mine.keys()];
  assert.ok(talk.find((e) => e.id === mine)?.kind === "to-leader");
});

test("the line of a background task has a readable name and holds no markup, ids or temporary paths; its details claim no more than the record", () => {
  const all = [COMPLETED, FAILED, STOPPED, WAITING, MALFORMED].map((text) => backgroundLine(backgroundEvent(text)));
  assert.deepEqual(
    all.map((l) => [l.title, l.tone]),
    [
      ["Background task completed", "success"],
      ["Background task failed", "danger"],
      ["Background task stopped", "warning"],
      ["Background task update", "neutral"],
      ["Background task update", "neutral"],
    ],
  );
  assert.equal(all[0].label, "Wait for main's tests");
  assert.match(all[0].says, /exit code 0/);
  for (const l of all) assert.doesNotMatch(`${l.title} ${l.says}`, /pass|success/i, "that a command ended isn't that tests passed");
  assert.match(all[4].says, /doesn't say how it ended/);
  // Names as sessions give them.
  for (const [name, reads] of [
    ["Wait for main's tests", "Wait for main's tests"],
    ["Run <b>all</b> tests", "Run all tests"],
    ["Check toolu_01Xy7PqRsTuVwXyZaBcDeF again", "Check again"],
    ["Watch C:\\Users\\owner\\AppData\\Local\\Temp\\claude\\tasks\\b7k2.output", "Watch a temporary file"],
    ["Read /tmp/claude/tasks/x.output", "Read a temporary file"],
    ["Build C:/Projects/shop/web", "Build web"],
    // A temporary folder below a folder with a space in its name, by a variable, and written from here.
    ["Watch C:\\Users\\Jo Sample\\AppData\\Local\\Temp\\claude\\tasks\\b7.output", "Watch a temporary file"],
    ["Watch C:/Users/Jo Sample/AppData/Local/Temp/claude/b7.output now", "Watch a temporary file now"],
    ["Watch /c/Users/jo.sample work/AppData/Local/Temp/b7.output", "Watch a temporary file"],
    ["Watch D:\\My Work\\Temp\\b7.output", "Watch a temporary file"],
    ["Read %TEMP%\\claude\\b7.output", "Read a temporary file"],
    ["Read $env:TEMP\\claude\\b7.output", "Read a temporary file"],
    ["Read ${TMPDIR}/b7.output", "Read a temporary file"],
    ["Read ../../AppData/Local/Temp/claude/b7.output", "Read a temporary file"],
    ["Read AppData\\Local\\Temp\\b7.output", "Read a temporary file"],
    ["Run C:\\Program Files\\nodejs\\node.exe", "Run node.exe"],
    ["Copy C:\\shop\\a.txt and D:\\shop\\b.txt", "Copy a.txt and b.txt"],
    ["Copy C:\\shop\\a.txt to /tmp/b.txt", "Copy a.txt to a temporary file"],
    ["Measure the temp sensor and /api/v1/items", "Measure the temp sensor and /api/v1/items"],
    ["Test 3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b now", "Test now"],
    ["Compare main and feature/login", "Compare main and feature/login"],
    ["Ask /api/v1/health until it answers", "Ask /api/v1/health until it answers"],
  ])
    assert.equal(readable(name), reads);
  assert.equal(readable("toolu_01Xy7PqRsTuVwXyZaBcDeF"), null, "nothing readable: no name, rather than an id");
  assert.ok((readable("long ".repeat(60)) ?? "").length <= 90);
  assert.doesNotMatch(backgroundWords(backgroundEvent(COMPLETED)), /[<>]|toolu_|AppData/, "a search looks through what is shown");
});

test("a background task is one row of the feed, the same for everybody who filters by its session", async () => {
  const base = teamSample("run");
  const lead = base.leader!.session;
  const event = backgroundEvent(COMPLETED);
  const at = base.conversation.at(-1)!.at + 1000;
  const data: TeamPageData = { ...base, conversation: [...base.conversation, { kind: "background", id: "bg", at, session: lead, event, text: COMPLETED }] };
  const rows = (filter: object) => feed(data, { ...NO_FILTER, ...filter }).filter((i) => i.kind === "background");
  assert.equal(rows({}).length, 1);
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const html: string = renderToStaticMarkup(createElement(Conversation, { data, filter: null, items: feed(data, NO_FILTER), seeTask() {} }));
  const row = html.match(/<li class="team-line"><details[^>]*team-event.*?<\/details>/s)?.[0] ?? "";
  assert.match(row, /Background task completed/);
  assert.match(row, /^<li class="team-line"><details(?![^>]* open)/, "closed at first");
  const summary =
    row
      .match(/<summary.*?<\/summary>/s)?.[0]
      .replace(/<svg.*?<\/svg>/gs, "")
      .replace(/<[^>]+>/g, " ") ?? "";
  assert.match(summary, /Background task completed\s+·\s+Wait for main/);
  assert.doesNotMatch(summary, /&lt;|task-id|toolu_|AppData/);
  assert.match(row, /View raw notification/);
  assert.doesNotMatch(row, /You wrote/);
});

// ---- the owner's messages ----

const draw = async (data: TeamPageData, sent: SentMessage[], more: object = {}): Promise<string> => {
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  return renderToStaticMarkup(createElement(Conversation, { data, filter: null, items: feed(data, NO_FILTER, sent), seeTask() {}, ...more }));
};
const base = teamSample("run");
// As the record of a sent message has it: with what it said of itself when it was written, which sending it again is held to.
const message = (state: SentMessage["state"], text = "Please go ahead."): SentMessage =>
  ({
    id: `m-${state}`,
    session: base.leader!.session,
    text,
    at: base.conversation.at(-1)!.at + 1000,
    state,
    leading: { project: base.project, run: base.run!.id, designation: base.leader!.designation },
  }) as SentMessage;
const lineOf = (html: string) => html.match(/<li class="team-line team-line--owner team-line--newest".*$/s)?.[0] ?? "";
const plain = (html: string) =>
  html
    .replace(/<svg.*?<\/svg>/gs, "")
    .replaceAll("<!-- -->", "")
    .replace(/<[^>]+>/g, "")
    .replaceAll("&#x27;", "'");

test("one line under a message says how it stands, and only what went into the session is called delivered", async () => {
  for (const state of Object.keys(SENT_STATE) as Array<SentMessage["state"]>) {
    const html = lineOf(await draw(base, [message(state)]));
    const summary = plain(html.match(/<summary.*?<\/summary>/s)?.[0] ?? "");
    assert.ok(summary.includes(`· ${SENT_STATE[state]}`), `${state}: ${summary}`);
    assert.equal(/\bDelivered\b/.test(summary), state === "started", `${state}: ${summary}`);
  }
  assert.equal(SENT_STATE.taken, "Queued");
  assert.doesNotMatch(SENT_STATE.unknown, /^Not|^Delivered/, "what isn't known is called neither");
});

test("after another session took over, a message still says whom it was written to, in which workstream, and what is known of its delivery", async () => {
  const other = base.sessions.find((s) => s.session !== base.leader!.session)!.session;
  const sent = { ...message("started"), stream: "ws-login" } as SentMessage;
  const data = { ...base, leader: { ...base.leader!, session: other } };
  const html = lineOf(await draw(data, [sent], { openSession() {}, asGoal() {} }));
  const said = plain(html);
  assert.match(plain(html.match(/<summary.*?<\/summary>/s)?.[0] ?? ""), /· to Claude Code · Lead the login work · Login fixes · Delivered/);
  assert.match(said, /ToClaude Code · Lead the login work/);
  assert.match(said, /WorkstreamLogin fixes/);
  assert.ok(said.includes(`Delivery${deliveryOf(data, sent, true, `sent:${sent.id}`)?.text ?? "Delivered."}`), said);
  assert.match(html, /aria-label="Open Claude Code · Lead the login work(?:'|&#x27;)s own conversation"/);
  assert.match(said, /Copy message.*Use as run goal…/);
});

test("a long message is drawn by the shared Markdown: its list, bold, code and fence, and a plain one keeps its lines", async () => {
  const html = lineOf(await draw(base, [message("started", LONG_MESSAGE)]));
  const list = html.match(/<ol.*?<\/ol>/s)?.[0] ?? "";
  assert.equal(list.match(/<li/g)?.length, 8);
  assert.match(html, /<strong>three short lines<\/strong>/);
  assert.match(html, /<code[^>]*>docs\/sign-up\.md<\/code>/);
  assert.match(html, /<pre/);
  assert.match(html, /An example, pasted/, "what is pasted in a message stays in it");
  const lines = lineOf(await draw(base, [message("started", PLAIN_LINES)]));
  const bubble = lines.match(/<div class="team-bubble">.*?<\/div><\/div><\/div>/s)?.[0] ?? lines;
  assert.deepEqual(
    plain(bubble.replace(/<br\/?>/g, "\n"))
      .trim()
      .split(/\n+/)
      .slice(0, 4),
    PLAIN_LINES.split("\n"),
  );
});

test("how a message is drawn changes none of its characters: copy, retry, editing, run goal and matching have the text as it was written", async () => {
  const bytes = (words: string | undefined) => Buffer.from(words ?? "").toString("hex");
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (words: string) => void copied.push(words) } });
  for (const words of [LONG_MESSAGE, "  two spaces, a tab\t, **bold**\r\n\r\n1. one\n\n\n2) two \\* &amp; <b>x</b>  \n\ttrailing  "]) {
    const got: Record<string, string> = {};
    const take = (what: string) => (from: SentMessage | string) => {
      got[what] = typeof from === "string" ? from : from.text;
    };
    const handlers = { openSession() {}, again: take("again"), takeBack: take("edit"), asGoal: take("goal") };
    const press = async (state: SentMessage["state"], subject: RegExp) => {
      pressed.length = 0;
      await draw(base, [message(state, words)], handlers);
      const buttons = pressed.filter((b) => (b.subject === words ? subject.source === "copy" : subject.test(b.subject ?? "")));
      assert.ok(buttons.length > 0, `${state}: ${subject}`);
      await buttons.at(-1)!.own.onClick?.({ detail: 0, preventDefault() {} });
    };
    await press("failed", /"again"/);
    await press("failed", /"back"/);
    await press("started", /"goal"/);
    await press("started", /copy/);
    got.copy = copied.at(-1) ?? "";
    for (const what of ["again", "edit", "goal", "copy"]) assert.equal(bytes(got[what]), bytes(words), what);
    // It is matched to its line in the session's log by those characters, and not by how they look once they are drawn.
    const started = message("started", words);
    const logged = { kind: "to-leader", id: "talk:1", at: started.at + 1, session: started.session, text: words } as const;
    assert.equal(matchSent([logged], [started]).mine.size, 1);
    assert.equal(matchSent([{ ...logged, text: words.replace("**", "__") }], [started]).mine.size, 0);
  }
});
