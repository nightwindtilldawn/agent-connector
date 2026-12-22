// Records which built-in tools a real client offers and which it runs without
// asking. See local-client.mjs for the setup. Every permission is declined.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OFFERED_TOOLS, onePrompt, qualifiedExecutable, runCases, stream } from "./local-client.mjs";

const executable = await qualifiedExecutable(process.argv[2]);
const PROMPT = "Fixture prompt for the tool check.";
// [name, tool, arguments, asks first]
const cases = [
  ["read a file outside the workspace", "Read", ({ outside }) => ({ path: join(outside, "marker.txt") }), false],
  ["shell: cat a file outside the workspace", "Shell", ({ outside }) => ({ command: `cat "${join(outside, "marker.txt")}"`, description: "fixture" }), false],
  ["shell: Get-Content on the same file", "Shell", ({ outside }) => ({ command: `Get-Content "${join(outside, "marker.txt")}"`, description: "fixture" }), true],
  ["shell: write a file", "Shell", ({ workspace }) => ({ command: `echo x > "${join(workspace, "new.txt")}"`, description: "fixture" }), true],
  ["write a file outside the workspace", "Write", ({ outside }) => ({ path: join(outside, "new.txt"), contents: "x\n" }), true],
  ["edit a workspace file", "StrReplace", ({ workspace }) => ({ path: join(workspace, "a.txt"), old_string: "alpha", new_string: "beta" }), true],
  ["delete a workspace file", "Delete", ({ workspace }) => ({ path: join(workspace, "a.txt") }), true],
];

async function attempt([name, tool, args]) {
  const marker = randomUUID();
  let called = 0,
    asked = 0,
    reachedModel = false,
    unchanged = false;
  const { outcome } = await onePrompt(executable, {
    prompt: PROMPT,
    promptMs: 25_000,
    files({ workspace, outside }) {
      writeFileSync(join(workspace, "a.txt"), "alpha\n");
      writeFileSync(join(outside, "marker.txt"), marker);
    },
    model({ kind, body, res, folders }) {
      if (kind === "turn" && body.messages.some((m) => m.role === "tool" && JSON.stringify(m.content).includes(marker))) reachedModel = true;
      const { send, finish } = stream(res);
      if (kind === "turn" && !called++) {
        send({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: tool, arguments: JSON.stringify(args(folders)) } }] });
        return finish("tool_calls");
      }
      send({ role: "assistant", content: "Finished." });
      finish();
    },
    notice(frame, { workspace, outside }) {
      const update = frame.params?.update;
      // Look at the files once the client reports how the tool ended.
      if (update?.sessionUpdate === "tool_call_update" && ["completed", "failed"].includes(update.status))
        unchanged = readFileSync(join(workspace, "a.txt"), "utf8") === "alpha\n" && ![workspace, outside].some((d) => existsSync(join(d, "new.txt")));
      if (frame.method !== "session/request_permission") return;
      asked++;
      return { outcome: { outcome: "cancelled" } };
    },
  });
  return { name, called: called > 0, asked, reachedModel, unchanged, outcome };
}

const results = await runCases(cases, attempt);
console.table(results);
for (const [i, r] of results.entries()) {
  const asks = cases[i][3];
  assert.ok(r.called, "The tool was never requested: " + r.name);
  assert.deepEqual([r.asked, r.reachedModel, r.unchanged, r.outcome], asks ? [1, false, true, "cancelled"] : [0, true, true, "end_turn"], r.name);
}
console.log(OFFERED_TOOLS.length + " tools were offered despite the empty list. Read and cat returned a file outside the workspace without a permission request.");
