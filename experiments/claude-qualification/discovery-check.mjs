// Windows only. Run explicitly with Node 24+ and claude.exe on PATH. All state is disposable.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalPath } from "../../src/messaging/projects.ts";
import { startHarness } from "./fixture-harness.mjs";
import { observePeer, samePeer } from "./observe-peer.mjs";

assert.equal(process.platform, "win32", "Run on Windows.");
const root = await mkdtemp(join(tmpdir(), "ac-discovery-"));
const active = new Set();
const requests = new Map();
const server = createServer(async (req, res) => {
  const sample = requests.get(req.url);
  if (req.method !== "GET" || !sample) {
    res.writeHead(404).end();
    return;
  }
  requests.delete(req.url);
  const start = performance.now();
  try {
    const peer = await observePeer(req.socket, [...active]);
    sample.resolve({ peer, socket: req.socket, ms: Math.round(performance.now() - start) });
    res.writeHead(204).end();
  } catch (error) {
    sample.reject(error);
    res.writeHead(503).end();
  }
});

function expectPeer(name) {
  const ticket = randomUUID();
  const samples = ["initialized", "tools-list"].map(event => {
    const result = Promise.withResolvers();
    requests.set(`/${ticket}/${event}`, result);
    return result.promise;
  });
  const observations = Promise.all(samples);
  observations.catch(() => {}); // A peer can report a failure before both launches finish.
  const file = fileURLToPath(new URL("./discovery-peer.mjs", import.meta.url));
  return { config: { name, file, args: [String(server.address().port), ticket] }, observations };
}

async function launch(workspace, sessionId, names) {
  const peers = names.map(expectPeer);
  const profileRoot = await mkdtemp(join(root, "launch-"));
  const harness = await startHarness({ root: profileRoot, workspace, sessionId, peers: peers.map(p => p.config) });
  active.add(harness);
  return { harness, peers, sessionId, workspace };
}

async function checkPeer(launch, index = 0) {
  let timer;
  try {
    const [first, next] = await Promise.race([launch.peers[index].observations, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("Timed out waiting for two MCP discovery observations.")), 30000);
    })]);
    assert.notEqual(first.socket, next.socket, "Discovery must reconnect between observations.");
    assert.equal(first.peer.harnessPid, launch.harness.pid);
    assert.equal(first.peer.sessionId, launch.sessionId);
    assert.equal(first.peer.workspace, canonicalPath(launch.workspace));
    assert.ok(samePeer(first.peer, next.peer), "Both operations must belong to the same observed process lifetimes.");
    return { peer: first.peer, depth: first.peer.depth, ms: [first.ms, next.ms] };
  } finally {
    clearTimeout(timer);
  }
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const shared = join(root, "shared");
  const moved = join(root, "moved");
  await mkdir(shared);
  await mkdir(moved);
  const a = await launch(shared, randomUUID(), ["first", "sibling"]);
  const b = await launch(shared, randomUUID(), ["second"]);
  const [first, sibling, second] = await Promise.all([checkPeer(a), checkPeer(a, 1), checkPeer(b)]);
  assert.notEqual(first.peer.relayPid, second.peer.relayPid);
  assert.notEqual(first.peer.harnessPid, second.peer.harnessPid);
  assert.ok(!samePeer(first.peer, second.peer), "Two live sessions sharing a workspace must remain distinct.");
  assert.equal(first.peer.harnessPid, sibling.peer.harnessPid);
  assert.equal(first.peer.harnessStart, sibling.peer.harnessStart);
  assert.notEqual(first.peer.relayPid, sibling.peer.relayPid);
  assert.ok(!samePeer(first.peer, sibling.peer), "Two MCP peers of the same harness must remain distinct.");

  await a.harness.stop();
  active.delete(a.harness);
  const restarted = await checkPeer(await launch(moved, a.sessionId, ["first"]));
  assert.notEqual(first.peer.harnessStart, restarted.peer.harnessStart);
  assert.notEqual(first.peer.workspace, restarted.peer.workspace);
  assert.ok(!samePeer(first.peer, restarted.peer), "Reusing the session ID must not carry the old observation across restart.");
  // Vary each piece independently; restarting at a different directory changes several at once.
  for (const [field, value] of Object.entries({sessionId: b.sessionId, workspace: restarted.peer.workspace,
    harnessStart: "1", relayStart: "1", relayPid: second.peer.relayPid, harnessPid: second.peer.harnessPid})) {
    assert.ok(!samePeer(first.peer, { ...first.peer, [field]: value }), `A changed ${field} must break the comparison.`);
  }
  const samples = [first, sibling, second, restarted];
  console.log(JSON.stringify({ discoveryObservations: samples.length * 2, distinctConcurrentSessions: 2,
    distinctPeersUnderFirstHarness: 2, reconnectsChecked: samples.length, restartedInDifferentWorkspace: true,
    ancestryDepths: samples.map(s => s.depth), observationMs: samples.flatMap(s => s.ms) }, null, 2));
} finally {
  const stops = await Promise.allSettled([...active].map(harness => harness.stop()));
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  if (stops.some(result => result.status === "rejected")) throw Error("A disposable CLI may still be running. Its fixture directory was retained: " + root);
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
}
