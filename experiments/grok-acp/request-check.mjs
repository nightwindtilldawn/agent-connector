// Counts the model requests one ACP prompt causes, including after failures,
// with each launcher switch on and off. See local-client.mjs for the setup.
import assert from "node:assert/strict";
import { trialPrompt, trialReply } from "../../src/grok-native-policy.ts";
import { onePrompt, qualifiedExecutable, runCases, stream } from "./local-client.mjs";

const executable = await qualifiedExecutable(process.argv[2]);
const RETRY = "GROK_TURN_TRANSIENT_RETRY";
const SUMMARY = "GROK_TURN_SUMMARY";
const failed = "error -32603";
// [failure, switches left out, turn requests, summary requests, outcome]
// Unfixed repeats come at about 2 and 10 seconds, so those turns outlast the wait.
const cases = [
  ["none", [], 1, 0, "end_turn"],
  ["error", [], 1, 0, failed],
  ["limit", [], 1, 0, "error -32003"],
  ["drop", [], 1, 0, failed],
  ["cut", [], 1, 0, failed],
  ["none", [SUMMARY], 1, 1, "end_turn"],
  ["none", [RETRY], 1, 0, "end_turn"],
  ["error", [SUMMARY], 1, 0, failed],
  ["error", [RETRY], 3, 0, "no result"],
  ["drop", [RETRY], 3, 0, "no result"],
  ["cut", [RETRY], 3, 0, failed],
];

async function exchange([failure, omit]) {
  const seen = { turn: 0, title: 0, summary: 0 };
  const turns = new Set();
  const { outcome, answer } = await onePrompt(executable, {
    prompt: trialPrompt,
    omit,
    promptMs: 16_000,
    model({ kind, raw, req, res }) {
      seen[kind]++;
      if (kind === "turn") turns.add(raw);
      if (failure === "error") return res.writeHead(500, { "content-type": "application/json" }).end('{"error":{"message":"fixture"}}');
      if (failure === "limit") return res.writeHead(429, { "content-type": "application/json", "retry-after": "1" }).end('{"error":{"message":"fixture"}}');
      if (failure === "drop") return req.socket.destroy();
      const { send, finish } = stream(res);
      if (failure === "cut") {
        send({ role: "assistant", content: "AC_" });
        return setTimeout(() => req.socket.destroy(), 200);
      }
      send({ role: "assistant", content: trialReply });
      finish();
    },
  });
  return { failure, without: omit.join() || "-", ...seen, distinct: turns.size, outcome, answered: answer === trialReply };
}

const results = await runCases(cases, exchange);
console.table(results);
for (const [i, r] of results.entries()) {
  const [failure, , turn, summary, outcome] = cases[i];
  const label = failure + " without " + r.without;
  assert.deepEqual([r.turn, r.title, r.summary, r.outcome], [turn, 1, summary, outcome], label);
  assert.equal(r.distinct, 1, "The repeats were not identical: " + label);
  assert.equal(r.answered, failure === "none", label);
}
console.log("With both switches one prompt caused one turn request and one title request in every case.");
