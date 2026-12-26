import { test } from "node:test";
import assert from "node:assert/strict";
import { startJsonProcess } from "../src/quotas.ts";

test("a program's JSON lines are read whole and in order, however its output is cut", async () => {
  const source = `const say = (text) => new Promise((ok) => process.stdout.write(text, () => setTimeout(ok, 40)));
(async () => {
  await say('starting up\\n\\n{"n":1}\\r\\n{"n":2}\\n{"n":');
  await say('3}');
  await say('\\n{broken\\n  {"n":4}  \\n[5]\\n{"n":6}');
  process.stdin.resume();
})();`;
  const proc = startJsonProcess([process.execPath], ["-e", source]);
  try {
    const seen: number[] = [];
    while (seen.length < 4) seen.push((await proc.next(() => true, Date.now() + 10_000))?.n);
    assert.deepEqual(seen, [1, 2, 3, 4]);
    assert.equal(await proc.next(() => true, Date.now() + 100), null, "a line without its end isn't read");
  } finally {
    proc.close();
  }
});
