// Offline only. Vendor artifacts are data. No host, SDK import, network, prompts or live state.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileSha256 } from "./qualified-builds.ts";

const root = import.meta.dirname;
const read = (file) => readFileSync(join(root, file), "utf8");
const json = (file) => JSON.parse(read(file));
const pins = json("pins.json");
const state = join(root, "test-state", "checkpoint.json");
const flows = new Map();
for (const [path, sha] of Object.entries(pins.blobs)) {
  const bytes = readFileSync(join(root, path));
  const header = `blob ${bytes.length}\0`;
  assert.equal(createHash("sha1").update(header).update(bytes).digest("hex"), sha, path);
  if (!path.endsWith(".ndjson")) continue;
  const frames = bytes.toString().trim().split("\n").map((line) => {
    const { dir, raw } = JSON.parse(line);
    const frame = JSON.parse(raw);
    assert.equal(frame.jsonrpc, "2.0");
    return { ...frame, dir };
  });
  flows.set(path.split("/")[3], frames);
}

const stable = json("schema/msp/stable/msp.schema.json");
const experimental = json("schema/msp/experimental/msp.schema.json");
const events = (name, method) => flows.get(name).filter((x) => x.method === method).map((x) => x.params);
// This exact stable file has no experimental tags or single-branch unions.
// Use the published v1 preimage only for this pinned schema. Refuse other shapes.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  assert.notEqual(value["x-msp-stability"], "experimental");
  assert.notEqual(value.oneOf?.length, 1);
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}
function checkFields(type, object) {
  // Field checks only. This is not a general JSON Schema validator.
  for (const key of stable.$defs[type].required ?? []) assert.ok(Object.hasOwn(object, key), `${type}.${key}`);
}
async function inspectContract() {
  const doc = { normalization_version: 1, domain: "muse.msp.schema-bundle", experimental: false, document: canonical(stable) };
  const fingerprint = "sha256:" + createHash("sha256").update(JSON.stringify(doc)).digest("hex");
  assert.equal(fingerprint, pins.fingerprint);
  const manifest = json("manifest.json");
  assert.equal(await fileSha256(join(root, "manifest.json")), pins.manifestSha256);
  assert.equal(manifest.version, pins.release);
  assert.equal(manifest.checksum_algorithm, "sha256");
  assert.equal(manifest.msp_schema_fingerprint, fingerprint);
  const windows = manifest.artifacts.x86_windows;
  assert.equal(windows.checksum, pins.cli.sha256);
  assert.equal(windows.size, pins.cli.size);
  assert.equal(windows.url, pins.cli.url);
  const stamp = read("node_modules/@muse-code/sdk/dist/src/fingerprint.stamped.js");
  assert.ok(stamp.includes(`STAMPED_SCHEMA_FINGERPRINT = "${fingerprint}"`));
  assert.equal(stable.compatibilityEpoch, 0);
  const methods = Object.keys(stable.methods);
  const notifications = Object.keys(stable.notifications);
  const declarations = read("node_modules/@muse-code/sdk/dist/src/msp.d.ts");
  for (const [alias, names] of [["MspMethod", methods], ["MspNotification", notifications]]) {
    const line = declarations.split("\n").find((s) => s.startsWith(`export type ${alias} = `));
    assert.deepEqual([...line.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(), names.sort());
  }
  for (const method of ["session/start", "session/list", "session/read", "session/resume", "usage/read"]) {
    assert.ok(stable.methods[method]);
  }
  for (const method of ["account/read", "usage/refresh", "settings/read"]) {
    assert.ok(experimental.methods[method] && !stable.methods[method]);
  }
  console.log("Stable schema, manifest and SDK stamp agree", fingerprint, methods.length, notifications.length);
}
function checkPackage(pkg, pin) {
  assert.equal(pkg.name, pin.name);
  assert.equal(pkg.version, pin.version);
  const fields = ["dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta",
    "bundledDependencies", "bundleDependencies", "os", "cpu"];
  const declarations = Object.fromEntries(fields.filter((key) => Object.hasOwn(pkg, key)).map((key) => [key, pkg[key]]));
  assert.deepEqual(declarations, pin.expected, "Unexpected package declarations");
}
async function inspectLayout() {
  const binary = join(root, "bin", "muse.exe");
  assert.equal(realpathSync(join(process.env.PATH, "muse.exe")), realpathSync(binary));
  assert.equal(await fileSha256(binary), pins.cli.sha256);
  const resolved = fileURLToPath(import.meta.resolve("@muse-code/sdk"));
  assert.equal(resolved, join(root, "node_modules", "@muse-code", "sdk", "dist", "src", "index.js"));
  assert.deepEqual(pins.packages.map((p) => p.name), ["@muse-code/sdk", "esbuild", "@esbuild/win32-x64"]);
  for (const dependency of pins.packages) {
    const pkg = json(`node_modules/${dependency.name}/package.json`);
    checkPackage(pkg, dependency);
    for (const group of ["dependencies", "peerDependencies", "optionalDependencies"]) {
      const drift = { ...pkg, [group]: { ...pkg[group], unexpected: "1" } };
      assert.throws(() => checkPackage(drift, dependency), /Unexpected package declarations/);
    }
  }
  assert.equal(json("node_modules/@muse-code/sdk/package.json").dependencies.esbuild, pins.packages[1].version);
  assert.equal(json("node_modules/esbuild/package.json").optionalDependencies["@esbuild/win32-x64"], pins.packages[2].version);
  console.log("Private file resolution and package versions passed");
}

function checkTranscripts() {
  const stamps = new Set();
  for (const frames of flows.values()) {
    const [request, reply, ready] = frames;
    assert.equal(request.method, "initialize");
    assert.equal(request.dir, "client");
    assert.equal(reply.id, request.id);
    assert.equal(reply.dir, "server");
    checkFields("InitializeResult", reply.result);
    assert.equal(reply.result.platformOs, "linux");
    assert.equal(reply.result.serverInfo.version, "0.0.0-fixture");
    assert.equal(ready.dir, "client");
    assert.equal(ready.method, "initialized");
    assert.notEqual(reply.result.schema.fingerprint, pins.fingerprint);
    stamps.add(reply.result.schema.fingerprint);
    for (const frame of frames) {
      if (!frame.method) continue;
      const table = frame.id === undefined ? stable.notifications : frame.dir === "client" ? stable.methods : stable.requests;
      assert.ok(Object.hasOwn(table, frame.method), frame.method);
    }
  }
  assert.equal(flows.size, 14);
  assert.equal([...flows.values()].flat().length, 151);
  assert.equal(new Set([...flows.values()].map((flow) => JSON.stringify(flow))).size, 13);
  assert.equal(stamps.size, 3);
  assert.deepEqual(flows.get("cursor-retained"), flows.get("resume-after-cursor"));
  assert.deepEqual(flows.get("handshake-liststream-granted")[1].result.grantedCapabilities, ["sessionListStream"]);
  assert.deepEqual(flows.get("handshake-liststream-not-granted")[1].result.grantedCapabilities, []);
  const start = flows.get("session-start");
  assert.equal(start[3].dir, "client");
  assert.equal(start[3].method, "session/start");
  assert.equal(start[4].dir, "server");
  assert.equal(start[5].dir, "server");
  const id = start[3].params.sessionId;
  assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(start[4].method, "session/started");
  assert.equal(start[4].params.session.sessionId, id);
  assert.equal(start[5].id, start[3].id);
  assert.equal(start[5].result.session.sessionId, id);
  const text = "text-run-single-turn";
  const deltas = events(text, "item/delta");
  const item = events(text, "item/completed").find((x) => x.item.kind === "agentMessage").item;
  assert.ok(deltas.length === 2 && deltas.every((x) => x.itemId === item.itemId));
  assert.equal(deltas.map((x) => x.delta).join(""), item.text);
  const [cancel] = events("cancel-mid-turn", "turn/cancel");
  const [terminal] = events("cancel-mid-turn", "turn/completed");
  assert.equal(terminal.turnId, cancel.turnId);
  assert.equal(terminal.terminal, "cancelled");
  const [removed] = events("turn-unqueued-round-trip", "turn/unqueued");
  assert.ok(events("turn-unqueued-round-trip", "turn/completed").every((e) => e.turnId !== removed.turnId));
  const [denied] = events("approval-deny-round-trip", "approval/resolved");
  assert.equal(denied.policyResult, "deny");
  assert.equal(denied.decidedByCommandId, events("approval-deny-round-trip", "approval/decide")[0].commandId);
  const children = flows.get("subagent-nested-lifecycle").map((x) => x.params?.item).filter((i) => i?.kind === "subagent");
  assert.equal(new Set(children.map((i) => i.childSessionId).filter(Boolean)).size, 2);
  const actors = new Set(children.map((i) => i.subagentId));
  assert.equal(actors.size, 2);
  for (const actor of actors) {
    const updates = children.filter((i) => i.subagentId === actor);
    assert.ok(actor && !updates[0].childSessionId);
    const linked = updates.findIndex((i) => i.childSessionId);
    assert.ok(linked > 0);
    assert.ok(updates.slice(linked).every((i) => i.childSessionId === updates[linked].childSessionId));
  }
  assert.ok(children.every((i) => i.depth === 1 && !i.parentSubagentId));
  console.log("Transcript paths, frames, historical stamps", flows.size, [...flows.values()].flat().length, stamps.size);
}
function checkSyntheticProjection() {
  const original = flows.get("session-start")[5].result.session;
  const preview = { ...original, kind: "root", firstUserPrompt: "synthetic-private-preview" };
  // Only compare explicit metadata. No actor or messaging grant is issued here.
  const project = (row) => {
    checkFields("Session", row);
    if (row.kind !== "root" || row.parentSessionId || row.spawnedBy || row.workspaceRoot !== original.workspaceRoot) return null;
    return { sessionId: row.sessionId, status: row.status };
  };
  assert.equal(project(original), null);
  assert.deepEqual(project(preview), { sessionId: original.sessionId, status: "idle" });
  for (const patch of [{ kind: "subagent" }, { kind: undefined }, { kind: "future" }, { workspaceRoot: "other" }, { parentSessionId: "outer" }]) {
    assert.equal(project({ ...preview, ...patch }), null);
  }
  assert.deepEqual(stable.$defs.TodoStatus.enum, ["pending", "inProgress", "completed", "cancelled"]);
  const sample = (revision, items, viewCursor) => ({
    sessionId: original.sessionId, sourceRange: events("text-run-single-turn", "item/completed")[0].sourceRange,
    sourceTool: "fixture", revision, items, viewCursor,
  });
  let current;
  for (const update of [sample(3, [{ text: "synthetic", status: "inProgress" }], "z"), sample(1, [], "a")]) {
    checkFields("SessionTodoListChangedParams", update);
    for (const item of update.items) checkFields("TodoItem", item);
    current = update.items;
  }
  assert.deepEqual(current, []);
  const reading = { observedAtMs: 5, tier: "synthetic", weekly: { usedPercent: 102, resetsAtMs: 80 },
    window: { usedPercent: 3, resetsAtMs: 25, windowDurationMins: 300 } };
  const display = ({ usage }) => {
    if (!usage) return undefined;
    checkFields("SubscriptionUsage", usage);
    checkFields("SubscriptionUsageWeekly", usage.weekly);
    checkFields("SubscriptionUsageWindow", usage.window);
    return [usage.window, usage.weekly].map((w) => [w.usedPercent, w.resetsAtMs]);
  };
  assert.deepEqual(display({ usage: reading }), [[3, 25], [102, 80]]);
  assert.equal(display({}), undefined);
  assert.throws(() => display({ usage: { ...reading, weekly: {} } }), /resetsAtMs|usedPercent/);
  console.log("Synthetic metadata minimization, exclusion, checklist clear and quota fields passed");
}

if (process.argv[2] === "inspect") {
  await inspectLayout();
  await inspectContract();
  checkTranscripts();
  checkSyntheticProjection();
  // Persist a mid-stream checkpoint, not the resume request's own cursor.
  const stream = flows.get("resume-after-cursor");
  const firstDelta = stream[5];
  assert.equal(firstDelta.dir, "server");
  assert.equal(firstDelta.method, "item/delta");
  const { sessionId, viewCursor, delta, itemId } = firstDelta.params;
  assert.ok(viewCursor && delta && itemId);
  writeFileSync(state, JSON.stringify({ sessionId, viewCursor, delta, itemId }), { flag: "wx" });
} else {
  assert.equal(process.argv[2], "recover");
  const saved = JSON.parse(readFileSync(state, "utf8"));
  const suffix = flows.get("resume-after-cursor");
  assert.equal(suffix[3].method, "session/resume");
  assert.equal(suffix[3].dir, "client");
  assert.equal(suffix[3].params.sessionId, saved.sessionId);
  assert.equal(suffix[4].id, suffix[3].id);
  assert.equal(saved.sessionId, suffix[4].result.session.sessionId);
  assert.equal(suffix[4].result.history.noneReason, "cursorSuffix");
  const after = (cursor) => {
    const index = suffix.findIndex((f) => f.dir === "server" && f.params?.sessionId === saved.sessionId && f.params.viewCursor === cursor);
    if (index < 0) throw Error("Unknown checkpoint");
    return suffix.slice(index + 1);
  };
  assert.throws(() => after("synthetic-missing"), /Unknown checkpoint/);
  const remaining = after(saved.viewCursor);
  assert.deepEqual(remaining.map((f) => f.method), ["item/completed", "turn/completed"]);
  assert.ok(remaining.every((f) => f.dir === "server" && f.params.sessionId === saved.sessionId));
  const finalItem = remaining[0].params.item;
  assert.equal(finalItem.itemId, saved.itemId);
  assert.ok(finalItem.text.endsWith(saved.delta));
  assert.equal(remaining[1].params.turnId, finalItem.turnId);
  assert.equal(finalItem.turnId, suffix[4].result.session.activeTurnId);
  assert.equal(flows.get("cursor-never-existed").at(-1).error.data.reason, "missingAnchor");
  assert.equal(flows.get("cursor-truncated").at(-1).error.data.kind, "viewTruncated");
  const gap = flows.get("gap-recovery-reanchor");
  assert.ok(gap.findIndex((f) => f.method === "view/gap") >= 0);
  assert.equal(gap.at(-2).params.anchor, "latestCompaction");
  const resumed = flows.get("snapshot-suffix-pending-approval")[4].result;
  assert.equal(resumed.history.mode, "snapshot");
  assert.equal(resumed.pendingRequests[0].kind, "approval");
  console.log("Fixture checkpoint, cursor errors, re-anchor and pending decision passed");
}
