// The pilot runner's private engine: its own folder under TEMP, ledger, keys and trust. See
// docs/stage-8a-pilot-runner.md. It registers the memory tools and the case-file tools for Claude's relay, and
// nothing from the owner's engine, marker or data is used.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appBearer } from "../../app/engine.mjs";
import { freePort } from "../../test/workbench-client.ts";
import { client } from "../claude-qualification/workbench-read-fixture.mjs";

/**
 * `delivery` serves the context packet and reads by reference instead of the pilot's memory tools, for the genuine
 * delivery acceptance (experiments/delivery-acceptance); `clock` is then the store's clock.
 */
export async function startPilotEngine({ delivery = false, clock } = {}) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-pilot-run-"));
  const dataDir = join(root, "engine");
  const workspace = join(root, "project");
  await mkdir(dataDir);
  await mkdir(workspace);
  const { openDb } = await import("../../src/db.ts");
  const { Engine } = await import("../../src/engine.ts");
  const { ClaudeMemoryAdmission } = await import("../../src/knowledge/claude-admission.ts");
  const { registerCaseTools, registerClaudeMemoryReads } = await import("../../src/knowledge/claude-read-pilot.ts");
  const { ClaudeTaskReads } = await import("../../src/knowledge/task-reads.ts");
  const { AgentAccess } = await import("../../src/messaging/access.ts");
  const { ensureAgentKey } = await import("../../src/messaging/agent-key.ts");
  const { AgentTools } = await import("../../src/messaging/agent-tools.ts");
  const { BindLimiter, Grants } = await import("../../src/messaging/grants.ts");
  const { Integrations } = await import("../../src/messaging/integration.ts");
  const { Messenger } = await import("../../src/messaging/messenger.ts");
  const { Projects } = await import("../../src/messaging/projects.ts");
  const { Requests } = await import("../../src/requests.ts");
  const { startServer } = await import("../../src/server.ts");
  const db = openDb(join(dataDir, "ledger.db"));
  const projects = new Projects(db);
  const access = new AgentAccess(db);
  const tools = new AgentTools();
  const integrations = new Integrations();
  const store = new ClaudeTaskReads(db, undefined, clock);
  const admission = new ClaudeMemoryAdmission(access, delivery ? { cases: true, context: true, references: true } : { proposals: true, cases: true });
  // Each run binds its own packet to its unit; the case tools serve nothing else.
  const packets = new Map();
  // Content-free: how many case calls each unit made, by tool.
  const caseCalls = new Map();
  // Content-free diagnostics for each memory call, in order: argument shape only. They read nothing from the store,
  // and a failure in them never changes a call's result.
  const memoryCalls = new Map();
  recordMemoryCalls(store, memoryCalls);
  registerClaudeMemoryReads(tools, admission, store, delivery ? { context: true, references: true } : { proposals: true });
  registerCaseTools(tools, admission, (unit, _profile, tool) => {
    const packet = packets.get(unit);
    if (packet) {
      const counts = caseCalls.get(unit) ?? {};
      counts[tool] = (counts[tool] ?? 0) + 1;
      caseCalls.set(unit, counts);
    }
    return packet;
  });
  const instance = randomUUID().replaceAll("-", "");
  const workbenchKey = randomUUID().replaceAll("-", "");
  const key = ensureAgentKey(dataDir);
  const port = await freePort();
  const server = startServer({
    db,
    dataDir,
    port,
    instance,
    workbenchKey,
    engine: new Engine(db, []),
    webDir: join(root, "web"),
    requests: new Requests(),
    integrations,
    startClaudeReads: () => ({ claudeReadPilot: undefined, memoryIntegration: admission.integration(), admission, shutdown: async () => {} }),
    messaging: {
      tools,
      projects,
      access,
      agentKey: () => key,
      bindLimiter: new BindLimiter(),
      grants: new Grants(),
      messenger: new Messenger(db, integrations, { projects, access }),
    },
  });
  await once(server, "listening");
  const owner = client(`http://127.0.0.1:${port}`, appBearer(workbenchKey, { instance, pid: process.pid }));
  return {
    root,
    dataDir,
    workspace,
    db,
    store,
    admission,
    packets,
    caseCalls,
    memoryCalls,
    owner,
    async close() {
      if (server.listening) await new Promise((resolve) => (server.close(resolve), server.closeAllConnections()));
      db.close();
    },
  };
}

/**
 * Wraps the store's search, read and propose with best-effort diagnostics that never change their results. Each unit
 * gets an ordered list of call shapes. Whether a read or proposal used a handle that this unit's own searches returned
 * is checked against those results, kept in memory only and never recorded.
 */
export function recordMemoryCalls(store, calls) {
  const issued = new Map();
  const note = (caller, shape) => {
    try {
      if (caller?.unit) calls.set(caller.unit, [...(calls.get(caller.unit) ?? []), shape()]);
    } catch {}
  };
  const handles = (unit) => issued.get(unit) ?? { revisions: new Set(), pairs: new Set() };
  const wrap = (name, record) => {
    const original = store[name].bind(store);
    store[name] = (caller, ...args) => {
      const result = original(caller, ...args);
      note(caller, () => record(caller.unit, result, ...args));
      return result;
    };
  };
  wrap("search", (unit, result) => {
    const h = handles(unit);
    for (const m of result?.matches ?? []) {
      h.revisions.add(m.revision);
      h.pairs.add(`${m.revision} ${m.digest}`);
    }
    issued.set(unit, h);
    return { op: "search", ok: !!result, hits: result?.matches?.length ?? null };
  });
  wrap("read", (unit, result, revision, digest) => ({ op: "read", ok: !!result, ...handleShape(handles(unit), revision, digest) }));
  wrap("propose", (unit, result, input) => {
    const f = input && typeof input === "object" && !Array.isArray(input) ? input : {};
    return { op: "propose", ...proposalShape(input, result), ...handleShape(handles(unit), f.revision, f.digest) };
  });
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HEX64 = /^[a-f0-9]{64}$/;

/** Booleans only: the handle's format, a swap of its two parts, and whether this unit's searches returned it. */
export function handleShape(issued, revision, digest) {
  const str = (v) => typeof v === "string";
  return {
    revisionUuid: str(revision) && UUID.test(revision),
    digestHex64: str(digest) && HEX64.test(digest),
    swapped: str(revision) && str(digest) && HEX64.test(revision) && UUID.test(digest),
    revisionIssued: str(revision) && issued.revisions.has(revision),
    pairIssued: str(revision) && str(digest) && issued.pairs.has(`${revision} ${digest}`),
  };
}

const PROPOSAL_KEYS = ["revision", "digest", "start", "end"];

/**
 * Booleans, types and a span bucket only: never the cited text, the revision or digest, any other key name, or
 * anything read from the store.
 */
export function proposalShape(input, result) {
  const f = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const integer = (v) => (Number.isInteger(v) ? "integer" : typeof v);
  const span = Number.isInteger(f.start) && Number.isInteger(f.end) ? f.end - f.start : null;
  return {
    accepted: !!result,
    present: Object.fromEntries(PROPOSAL_KEYS.map((k) => [k, Object.hasOwn(f, k)])),
    otherKeys: Object.keys(f).filter((k) => !PROPOSAL_KEYS.includes(k)).length,
    revisionString: typeof f.revision === "string",
    types: { start: integer(f.start), end: integer(f.end) },
    span: span === null ? "none" : span <= 0 ? "empty" : span <= 256 ? "1-256" : "over-256",
  };
}
