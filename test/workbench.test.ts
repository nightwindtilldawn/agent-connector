import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { RequestView } from "../src/api-types.ts";
import type { ConversationItem } from "../src/agents/types.ts";
import { watchQuery } from "../web/src/watchQuery.ts";

test("a slow read survives a burst of changes and cannot replace the next conversation", async () => {
  const changes = new EventTarget();
  const reads: Array<(text: string) => void> = [];
  const seen: string[] = [];
  const watch = () =>
    watchQuery(
      changes,
      () => new Promise<string>((resolve) => reads.push(resolve)),
      (text) => seen.push(text),
    );
  const first = watch();
  for (let i = 0; i < 4; i++) changes.dispatchEvent(new Event("change"));
  assert.equal(reads.length, 1);
  reads[0]("A");
  await Promise.resolve();
  assert.deepEqual(seen, ["A"]);
  assert.equal(reads.length, 2);
  first();
  const second = watch();
  reads[2]("B");
  await Promise.resolve();
  reads[1]("late A");
  await Promise.resolve();
  assert.deepEqual(seen, ["A", "B"]);
  second();
});

// Load the real components with the workbench's JSX and image transforms.
const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { RequestCard } = await vite.ssrLoadModule("/src/RequestCard.tsx");
const { Transcript } = await vite.ssrLoadModule("/src/Transcript.tsx");

const request: RequestView = {
  id: "r1",
  sessionId: "s1",
  agent: "codex",
  createdAt: 1,
  kind: "permission",
  toolName: "Bash",
  summary: "Run tests",
  questions: [],
};

function card(overrides: Partial<RequestView> = {}) {
  return renderToStaticMarkup(createElement(RequestCard, { request: { ...request, ...overrides } }));
}

test("a permission card identifies the agent and offers persistent approval only with a rule", () => {
  const html = card();
  assert.match(html, /aria-label="Codex waits for you: Bash, Run tests"/);
  assert.match(html, />Allow once</);
  assert.match(html, />Deny</);
  assert.doesNotMatch(html, /Always allow/);
  assert.match(card({ agent: "claude", alwaysRule: "Bash(npm test:*)" }), /Always allow <code>Bash\(npm test:\*\)<\/code>/);
});

test("a question card displays choices and a custom answer field and requires an answer before sending", () => {
  const html = card({ kind: "question", questions: [{ question: "Which model?", options: [{ label: "Model A" }], multiSelect: false }] });
  assert.match(html, /type="radio"/);
  assert.match(html, />Model A</);
  assert.match(html, /aria-label="Other answer to: Which model\?"/);
  assert.match(html, /<button[^>]*disabled[^>]*>Send answers</);
  assert.match(html, />Skip</);
});

test("a plan card displays the plan, feedback field and approval choices", () => {
  const html = card({ agent: "claude", kind: "plan", plan: "Review the diff" });
  assert.match(html, />Review the diff</);
  assert.match(html, /aria-label="Feedback for the plan"/);
  for (const action of ["Keep planning", "Approve", "Approve and auto-accept edits"]) assert.ok(html.includes(`>${action}</button>`));
});

function transcript(items: ConversationItem[], mode: "default" | "raw") {
  const d = { isOpen: (_id: string, byDefault: boolean) => byDefault, toggle() {} };
  return renderToStaticMarkup(createElement(Transcript, { items, mode, live: false, d }));
}

test("completed calls appear as a collapsed group by default and with their own output in raw mode", () => {
  const items: ConversationItem[] = [
    { id: "a", role: "assistant", tool: { name: "Bash", input: "echo first" } },
    { id: "b", role: "assistant", tool: { name: "Bash", input: "echo second" } },
    { id: "c", role: "tool", text: "first result" },
    { id: "d", role: "tool", text: "second result" },
  ];
  const grouped = transcript(items, "default");
  assert.match(grouped, /Ran 2 commands/);
  assert.match(grouped, /aria-expanded="false"/);
  assert.doesNotMatch(grouped, /first result|second result/);
  const raw = transcript(items, "raw");
  assert.doesNotMatch(raw, /Ran 2 commands/);
  assert.match(raw, />echo first<.*?>first result<.*?>echo second<.*?>second result</s);
});

test("a long assistant message renders through its final Markdown paragraph", () => {
  const words = "review ".repeat(700);
  const html = transcript([{ id: "long", role: "assistant", text: `${words}\n\n**Final recommendation**` }], "default");
  assert.ok(html.includes(words.trimEnd()));
  assert.match(html, /<strong>Final recommendation<\/strong>/);
});
