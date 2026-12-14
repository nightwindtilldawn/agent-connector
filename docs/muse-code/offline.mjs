// M0 design checks only. These normalized observations are not an MSP wire fixture.
// Run this file by itself in a fresh directory. No packages, user state or Muse.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync, readFileSync } from "node:fs"

mkdirSync("workspace")
mkdirSync("test-state")
process.chdir("workspace")
const session = "synthetic-root"
const turn = "synthetic-turn"
const rows = [
  { kind: "ack" },
  { kind: "start", turn: "other" },
  { kind: "start" },
  { kind: "todos", cursor: "z", revision: 3, items: ["synthetic step"] },
  { kind: "text", revision: 1, text: "draft" },
  { kind: "delta", text: "!" },
  { kind: "cancelAck" },
  { kind: "text", revision: 2, text: "final" },
  { kind: "text", revision: 1, text: "old" },
  { kind: "todos", cursor: "a", revision: 1, items: [] },
  { kind: "cancelled", session: "child" },
  { kind: "cancelled" },
].map((r, i) => ({ session, turn, cursor: "c" + i, ...r }))

function fold(events, state = { observed: false, stopped: false, revision: 0 }) {
  for (const e of events) {
    if (e.session !== session || e.turn !== turn) continue
    // One synthetic text item. Input order represents a verified, gap-free suffix.
    if (e.kind === "start") state.observed = true
    if (e.kind === "todos") state.todos = e.items
    if (e.kind === "text" && e.revision > state.revision) {
      state.text = e.text
      state.revision = e.revision
    }
    if (e.kind === "delta") state.text += e.text
    if (e.kind === "cancelled") state.stopped = true
    state.cursor = e.cursor
  }
  return state
}
const prefix = n => fold(rows.slice(0, n))
assert.equal(prefix(2).observed, false)
assert.equal(prefix(3).observed, true)
assert.deepEqual(prefix(4).todos, ["synthetic step"])
assert.equal(prefix(6).text, "draft!")
assert.equal(prefix(11).stopped, false)
const expected = fold(rows)
assert.equal(expected.stopped, true)
assert.equal(expected.text, "final")
assert.deepEqual(expected.todos, [])
// Persist the projection and opaque cursor together, then supply only the suffix.
for (let i = 1; i <= rows.length; i++) {
  const path = "../test-state/checkpoint.json"
  writeFileSync(path, JSON.stringify(prefix(i)))
  const saved = JSON.parse(readFileSync(path, "utf8"))
  const at = rows.findIndex(r => r.cursor === saved.cursor)
  assert.ok(at >= 0)
  assert.deepEqual(fold(rows.slice(at + 1), saved), expected)
}
console.log("PASS projection and " + rows.length + " checkpoint cuts")

// A counterexample to inferring a caller from the MCP server's launch context.
// Both requests present the same evidence if the host multiplexes descendants.
const launchEvidence = { host: "h", server: "relay", envSession: session }
const root = { actor: "root", launchEvidence }
const child = { actor: "child", launchEvidence }
assert.notEqual(root.actor, child.actor)
assert.deepEqual(root.launchEvidence, child.launchEvidence)

const subject = { origin: "managed", owner: "root", epoch: 2, relayEpoch: 2, boundActor: "root" }
const eligible = s => s.origin === "managed" && s.owner === "root" &&
  Number.isSafeInteger(s.epoch) && s.epoch === s.relayEpoch && s.boundActor === "root"
assert.ok(eligible(subject))
for (const change of [{ origin: "native" }, { owner: "child" }, { owner: null },
  { relayEpoch: 1 }, { boundActor: undefined }, { boundActor: "child" }]) {
  assert.equal(eligible({ ...subject, ...change }), false)
}
console.log("PASS ambiguous launch context and six ineligible caller cases")

// Account observations can inform a display, never produce per-operation proof.
const windows = u => u && [u.window, u.weekly].map(w => [w.usedPercent, w.resetsAtMs])
const sample = { observedAtMs: 50, window: { usedPercent: 1, resetsAtMs: 200 },
  weekly: { usedPercent: 102, resetsAtMs: 500 } }
assert.deepEqual(windows(sample), [[1, 200], [102, 500]])
assert.equal(windows(undefined), undefined)
// Model the proposed Muse subset. No queue or paid route qualified.
const included = ({ proof, privacy }) => privacy === "off-confirmed" &&
  proof?.source === "subscription" && proof.paidFallback === false
for (const mode of ["subscription", "provider", "strict", "monitored"]) {
  for (const proof of [undefined, { source: "unknown" }, { source: "subscription" },
    { source: "subscription", paidFallback: true }, { source: "api" }]) {
    assert.equal(included({ mode, proof, privacy: "off-confirmed", usage: sample }), false)
  }
}
const proof = { source: "subscription", paidFallback: false }
assert.equal(included({ proof }), false)
assert.ok(included({ proof, privacy: "off-confirmed" }))
console.log("PASS quota display, 20 unqualified route cases and privacy gate")
