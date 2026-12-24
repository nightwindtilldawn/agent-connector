import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { admitDiscovery } from "../src/initiative-admission.ts";
import { Grants } from "../src/messaging/grants.ts";
import { Integrations, type AgentIntegration } from "../src/messaging/integration.ts";
import { directoryId } from "../src/messaging/project-consent.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { tempDir } from "./temp-dir.ts";
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

/** Every checkout is made in here. */
const checkouts = tempDir({ after }, "ac-a1-");

function fixture() {
  const root = mkdtempSync(join(checkouts, "checkout-"));
  const metadata = join(root, ".git");
  mkdirSync(metadata);
  const principal: AgentSessionPrincipal = {
    kind: "agent-session",
    agent: "future",
    sessionId: "test",
    trust: "corroborated",
    workspace: root,
    evidence: [{ kind: "runtime-corroborated", source: "fixture" }],
  };
  const grants = new Grants();
  const g = grants.issue("future", "relay", "context", principal, { synthetic: true });
  assert(g.ok);
  const grant = g.grant;
  const context = { integration: "future" };
  const integration: AgentIntegration = {
    id: "future",
    billing: { provider: "example" },
    tools: ["discover_initiative"],
    identity: {
      resolve: async () => ({ ok: true, principal: { ...principal } }),
      stillMatches: (_principal, anchor) => anchor === grant.anchor,
      grantContextKey: () => "context",
    },
    sessions: { eligibility: () => ({ ok: true, session: { agent: "future", sessionId: "test", workspace: root, title: null } }) },
  };
  const registry = new Integrations().register(integration);
  const project = { id: root, kind: "git" as const };
  const checks: Parameters<typeof admitDiscovery>[0] = {
    registry,
    grants,
    revision: () => 1,
    generation: () => 1,
    access: { check: () => ({ ok: true }) },
    projects: {
      contactProject: (folder) => (folder === root ? project : null),
      placeUncached: (workspace) => ({ workspace, project }),
      registered: () => [],
      commonDirectory: () => metadata,
    },
    standing: () => ({ kind: "top", version: "v", reviewerOnly: false }),
    policy: () => ({ mode: "suggest", schema: "initiative/1", policy: 1, publication: 1 }),
    participation: () => "ask",
    permitted: () => true,
  };
  return { checks, grant, context, root, metadata, integration, read: () => admitDiscovery(checks, grant, context) };
}
test("engine admission denies a missing anchor, unsupported transport, weak fresh proof and grant loss during lookup", async () => {
  const { checks, grant, context, integration, read } = fixture();
  assert.equal(await admitDiscovery(checks, grant, { ...context, integration: "wrong" }), null);
  assert.equal(await admitDiscovery(checks, { ...grant, anchor: undefined }, context), null);
  const id = integration.identity!;
  const original = id.resolve;
  id.resolve = async () => ({ ok: true, principal: { ...grant.principal, trust: "routing" } });
  assert.equal(await read(), null);
  id.resolve = original;
  id.stillMatches = async () => {
    grant.retired = true;
    return true;
  };
  assert.equal(await read(), null);
});
test("engine admission requires current top-level standing, strict placement and policy for the verified Git incarnation", {
  skip: process.platform !== "win32",
}, async () => {
  const { checks, grant, root, metadata, integration, read } = fixture();
  assert(directoryId(root));
  const first = await read();
  assert(first);
  const original = checks.policy;
  checks.policy = (r) => (r.incarnation === first.incarnation ? original(r) : null);
  assert(await read());
  for (const change of [
    { standing: () => ({ kind: "subordinate" as const, version: "v", reviewerOnly: false }) },
    { standing: () => ({ kind: "top" as const, version: "v", reviewerOnly: true }) },
    { generation: () => null },
    { generation: () => 2 },
    { permitted: () => false },
    { participation: () => "off" as const },
    { policy: () => null },
    { projects: { ...checks.projects, contactProject: () => null } },
    { access: { check: () => ({ ok: false as const, reason: "revoked" }) } },
  ])
    assert.equal(await admitDiscovery({ ...checks, ...change }, grant, { integration: "future" }), null);
  const source = integration.sessions!;
  const current = source.eligibility;
  source.eligibility = () => ({ ok: true, session: { agent: "future", sessionId: "test", workspace: join(root, "wrong"), title: null } });
  assert.equal(await read(), null);
  source.eligibility = current;
  renameSync(metadata, metadata + "-former");
  assert.equal(await read(), null);
  mkdirSync(metadata);
  assert.equal(await read(), null);
});
test("the adapter refuses either missing declaration before resolving the relay identity", async () => {
  const { checks, grant, context, integration } = fixture();

  const relay = { ...integration, id: "transport" };
  let resolved = false;
  relay.identity = {
    ...integration.identity!,
    resolve: async () => {
      resolved = true;
      return { ok: false, reason: "should not resolve" };
    },
  };
  const grants = new Grants();
  const issued = grants.issue(relay.id, "relay", "context", grant.principal, grant.anchor);
  assert(issued.ok);
  for (const omit of [relay.id, integration.id]) {
    const registry = new Integrations();
    for (const i of [relay, integration]) registry.register({ ...i, tools: i.id === omit ? [] : ["discover_initiative"] });
    assert.equal(await admitDiscovery({ ...checks, grants, registry }, issued.grant, { ...context, integration: relay.id }), null);
    assert.equal(resolved, false);
  }
});
