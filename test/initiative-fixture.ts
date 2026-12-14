import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { Workstreams } from "../src/workstreams.ts";
import { InitiativeDiscovery, type DiscoveryAdmission } from "../src/initiative-discovery.ts";
import { InitiativeLedger } from "../src/initiative-ledger.ts";
import { InitiativeIntake } from "../src/initiative-intake.ts";
import { Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
export const project = "C:\\fake-project";
const inc = "fixture-1";
export function setup(db = openDb(":memory:"), resume = false) {
  const offered = new Map<string, { session: string; provider: string; integration: string; incarnation: string }>();
  let notices = 0;
  const ws = new Workstreams(db, {
    projects: { contactProject: (r) => (r === project ? { id: project, kind: "git" } : null) },
    sessions: () => "top",
    onChange: () => notices++,
  });
  const rev = () => ws.initiativeRevision();
  let missing = false;
  let fail = "";
  const check = (field: string) => {
    if (field === fail) throw Error("fixture unavailable");
    return true;
  };
  const l = new InitiativeLedger(db, ws, {
    verify: () => {
      assert(!db.isTransaction);
      return inc;
    },
    eligible: () => check("eligibility"),
    inventory: () => (missing ? new Map() : new Map([[project, [...offered.values()]]])),
    qualified: (mode) => check("qualification") && (mode === "suggest" || mode === "auto-join"),
  });
  const mode = (mode: DiscoveryAdmission["mode"]) => l.confirm(l.preview(project, rev(), { kind: "policy", mode }).token);
  const tools = ["discover_initiative", "propose_initiative", "join_initiative"];
  const registry = new Integrations().register({ id: "synthetic", billing: { provider: "future" }, tools });
  const grants = new Grants();
  const core = new InitiativeDiscovery(grants, registry);
  let allowed = true,
    available = true,
    lost = false,
    conflict = false,
    generation = "running";
  const service = () =>
    new InitiativeIntake(l, core, {
      grants,
      registry,
      current: () => allowed,
      generation: () => generation,
      standing: () => (lost ? "lost" : conflict ? "blocked" : "available"),
    });
  const intake = service();
  const caller = (sessionId: string, relay = "relay-" + sessionId) => {
    const g = grants.issue(
      "synthetic",
      relay,
      "ctx",
      { kind: "agent-session", agent: "synthetic", sessionId, workspace: project, evidence: [], trust: "verified" },
      { test: 1 },
    );
    assert(g.ok);
    const grant = g.grant;
    const recipient = { session: "synthetic:" + sessionId, integration: "synthetic", provider: "future", incarnation: inc };
    offered.set(recipient.session, recipient);
    const admit = async (): Promise<DiscoveryAdmission | null> => {
      if (!available) throw Error("unavailable");
      const scope = l.policy(recipient);
      return scope ? { ...scope, ...recipient, current: grant.principal, eligible: allowed, standing: "running", participation: "ask", observed: rev() } : null;
    };
    const discover = async (label = "Database") => {
      const r = JSON.parse(await core.discover(grant, admit, { label }, (r) => l.catalog(r)));
      const candidate = r.candidates[0]?.candidate;
      return { discovery: r.discovery as string, ...(candidate ? { candidate: String(candidate) } : {}) };
    };
    return { grant, admit, discover, recipient };
  };
  const publish = (stream: string, name: string, ...audience: ReturnType<typeof caller>[]) =>
    l.confirm(l.preview(project, rev(), { kind: "publish", stream, name, audience: audience.map((c) => c.recipient) }).token);
  const create = (name: string) => ws.apply({ action: "create", name, project, expectedRevision: rev() }).workstream!;
  const submit = async (c: ReturnType<typeof caller>, op: object, key = "k", verb: "propose" | "join" = "propose") => {
    const raw = await intake.submit(c, verb, key, op);
    assert.equal(Buffer.byteLength(raw), 256);
    const row = JSON.parse(raw);
    assert.deepEqual(Object.keys(row), ["code", "receipt"]);
    assert.match(row.receipt, /^[\w-]{43}$/);
    return row as { code: string; receipt: string };
  };
  if (!resume) mode("suggest");
  return {
    db,
    rev,
    ws,
    intake,
    core,
    ledger: l,
    registry,
    service,
    offered,
    failProbe: (name: string) => {
      fail = name;
    },
    unavailable: () => {
      missing = true;
    },
    mode,
    create,
    caller,
    publish,
    submit,
    grants,
    loss: (v: boolean) => {
      lost = v;
    },
    conflict: (v: boolean) => {
      conflict = v;
    },
    availability: (v: boolean) => {
      available = v;
    },
    bump: () => {
      generation = "other";
    },
    access: (v: boolean) => {
      allowed = v;
    },
    notices: () => notices,
  };
}
