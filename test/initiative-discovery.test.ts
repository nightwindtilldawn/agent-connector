import assert from "node:assert/strict";
import test from "node:test";
import { InitiativeDiscovery, initiativeKey, type DiscoveryAdmission, type Publication } from "../src/initiative-discovery.ts";
import { Grants } from "../src/messaging/grants.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";

function fixture() {
  const principal: AgentSessionPrincipal = {
    kind: "agent-session",
    agent: "future",
    sessionId: "self",
    trust: "corroborated",
    workspace: "synthetic",
    evidence: [{ kind: "runtime-corroborated", source: "synthetic" }],
  };
  const grants = new Grants();
  const issue = (relay: string) => {
    const g = grants.issue("transport", relay, "context", principal);
    assert(g.ok);
    return g.grant;
  };
  const grant = issue("one");
  let now = 0;
  const core = new InitiativeDiscovery(grants, () => now);
  const recipient = { session: "future:self", integration: "transport", provider: "synthetic", incarnation: "verified:1" };
  const admission: DiscoveryAdmission = {
    ...recipient,
    current: { ...principal },
    eligible: true,
    mode: "suggest",
    participation: "ask",
    standing: "first",
    policy: 3,
    publication: 5,
  };
  const publish = (name: string, id = "private-id"): Publication => ({ recipient, approved: name, activeName: name, stream: id, policy: 3, publication: 5 });
  const run = (rows: Publication[], args: unknown = { label: "Desk" }, a: DiscoveryAdmission | null = admission, g = grant) => {
    const raw = core.discover(g, a, args, () => rows);
    assert.equal(Buffer.byteLength(raw), 8192);
    const result = JSON.parse(raw);
    assert.equal(raw, JSON.stringify(result) + " ".repeat(8192 - Buffer.byteLength(JSON.stringify(result))));
    assert.deepEqual(Object.keys(result), ["code", "discovery", "candidates"]);
    assert.match(result.discovery, /^[\w-]{43}$/);
    assert.equal(result.code.length, 8);
    for (const item of result.candidates) {
      assert.deepEqual(Object.keys(item), ["candidate", "name", "reason"]);
      assert.match(item.candidate, /^[\w-]{43}$/);
    }
    return result;
  };
  return {
    core,
    run,
    grant,
    grants,
    issue,
    admission,
    publish,
    tick: (ms: number) => {
      now += ms;
    },
  };
}
test("initiative matches retain spelling and treat any other plausible match as ambiguous", () => {
  const { run, publish } = fixture();
  assert.equal(initiativeKey("Straße"), initiativeKey("STRASSE"));
  assert.equal(initiativeKey("  Ｄesk \u00a0  Test "), "desk test");
  assert.equal(initiativeKey("É"), initiativeKey("E\u0301"));
  const exact = publish("Ｄesk");
  assert.equal(run([exact]).code, "MATCHED_");
  assert.equal(run([publish("Desk two")]).code, "AMBIG___");
  const many = run([...Array.from({ length: 9 }, (_, i) => publish("Desk " + (9 - i), String(i))), exact]);
  assert.equal(many.code, "AMBIG___");
  assert.deepEqual(
    many.candidates.map((m: { name: string }) => m.name),
    ["Ｄesk", "Desk 1", "Desk 2", "Desk 3", "Desk 4"],
  );
  assert.equal(run([exact, publish("Desk", "second")]).code, "AMBIG___");
  assert.equal(run([publish("other")]).code, "NO_MATCH");
});
test("audience, active spelling, incarnation and publication filter before matching or truncation", () => {
  const { run, publish } = fixture();
  const row = publish("Desk private");
  const hidden = [
    { ...row, activeName: null },
    { ...row, activeName: "Desk" },
    { ...row, policy: 2 },
    { ...row, publication: 4 },
    ...["provider", "incarnation", "session", "integration"].map((k) => ({ ...row, recipient: { ...row.recipient, [k]: "other" } })),
  ];
  assert.equal(run(hidden).code, "NO_MATCH");
  const shown = run([...hidden, publish("Desk")]);
  assert.equal(shown.code, "MATCHED_");
  assert.equal(shown.candidates.length, 1);
  assert(!JSON.stringify(shown).includes("private"));
});
test("missing or weak admission and unsupported input cannot reach the scoped catalog", () => {
  const { core, admission: a, grant } = fixture();
  const denied = (args: unknown, ac: DiscoveryAdmission | null = a) => {
    const r = core.discover(grant, ac, args, () => assert.fail("read before admission"));
    assert.equal(JSON.parse(r).code, "REFUSED_");
    assert.equal(Buffer.byteLength(r), 8192);
  };
  for (const arg of [
    null,
    {},
    [],
    { label: "a", project: "a" },
    { label: "a", session: "x" },
    ...["\u202e", "a\n", "x\u0000", "\ud800", " ", "a".repeat(81), 1].map((label) => ({ label })),
  ])
    denied(arg);
  for (const ac of [
    null,
    { ...a, mode: "off" as const },
    { ...a, participation: "off" as const },
    { ...a, current: { ...a.current, trust: "routing" as const } },
    { ...a, current: { ...a.current, sessionId: "elsewhere" } },
    { ...a, eligible: false },
    { ...a, policy: 0 },
    { ...a, integration: "other" },
    { ...a, provider: "" },
  ])
    denied({ label: "Desk" }, ac);
  grant.principal.trust = "routing";
  denied({ label: "Desk" });
});
test("a handle belongs to one discovery, audience, grant and five-minute interval", () => {
  const { run, publish, core, admission: a, grant, issue, tick, grants } = fixture();
  const row = publish("Desk");
  const one = run([row]),
    two = run([row]);
  const candidate = one.candidates[0].candidate;
  const resolve = (g = grant, b = a) => core.resolve(g, b, one.discovery, candidate);
  assert(resolve()?.uniqueExact);
  assert.equal(resolve()?.target?.stream, row.stream);
  assert.equal(core.resolve(grant, a, two.discovery, candidate), null);
  assert.equal(resolve(issue("two")), null);
  for (const updated of [{ policy: 4 }, { publication: 6 }, { standing: "later" }, { incarnation: "elsewhere" }, { provider: "other" }])
    assert.equal(resolve(grant, { ...a, ...updated }), null);
  assert.equal(new InitiativeDiscovery(grants).resolve(grant, a, one.discovery, candidate), null);
  tick(299999);
  assert(resolve());
  tick(1);
  assert.equal(resolve(), null);
});
test("eviction counts candidate handles and never crosses a grant partition", () => {
  const { run, publish, core, admission: a, grant, issue, grants } = fixture();
  const second = issue("two");
  const rows = Array.from({ length: 5 }, (_, i) => publish("Desk " + i, String(i)));
  const old = run(rows);
  const parallel = run(rows, undefined, a, second);
  for (let i = 0; i < 9; i++) run(rows);
  assert(core.resolve(grant, a, old.discovery));
  run([]);
  assert.equal(core.resolve(grant, a, old.discovery), null);
  assert(core.resolve(second, a, parallel.discovery));
  grants.revoke(second.token);
  assert.equal(core.resolve(second, a, parallel.discovery), null);
  assert.equal(run(rows, undefined, a, second).code, "REFUSED_");
});
test("unavailable and interrupted catalogs stay generic and a revoked grant never releases matches", () => {
  const { core, grant, admission: a, grants, publish } = fixture();
  const read = (fn: () => Publication[] | null) => {
    const raw = core.discover(grant, a, { label: "Desk" }, fn);
    assert.equal(Buffer.byteLength(raw), 8192);
    assert(!raw.includes("private-id"));
    return JSON.parse(raw).code;
  };
  assert.equal(
    read(() => null),
    "UNAVAIL_",
  );
  assert.equal(
    read(() => {
      throw Error("private-id");
    }),
    "RETRY___",
  );
  assert.equal(
    read(() => {
      grants.revoke(grant.token);
      return [publish("Desk")];
    }),
    "REFUSED_",
  );
});
