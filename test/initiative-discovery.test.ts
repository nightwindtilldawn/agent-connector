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
  const registry = { get: (id: string) => ({ id, billing: { provider: "synthetic" }, tools: ["discover_initiative"] }) };
  const core = new InitiativeDiscovery(grants, registry, () => now);
  const recipient = { session: "future:self", integration: "transport", provider: "synthetic", incarnation: "verified:1" };
  const admission: DiscoveryAdmission = {
    ...recipient,
    schema: "initiative/1",
    current: { ...principal },
    eligible: true,
    mode: "suggest",
    participation: "ask",
    standing: "first",
    policy: 3,
    publication: 5,
  };
  const publish = (name: string, id = "private-id"): Publication => ({ recipient, approved: name, activeName: name, stream: id, policy: 3, publication: 5 });
  const run = async (rows: Publication[], args: unknown = { label: "Desk" }, a: DiscoveryAdmission | null = admission, g = grant) => {
    const raw = await core.discover(
      g,
      () => a,
      args,
      () => rows,
    );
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
    registry,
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
test("initiative matches retain spelling and treat any other plausible match as ambiguous", async () => {
  const { run, publish } = fixture();
  assert.equal(initiativeKey("Straße"), initiativeKey("STRASSE"));
  assert.equal(initiativeKey("  Ｄesk \u00a0  Test "), "desk test");
  assert.equal(initiativeKey("É"), initiativeKey("E\u0301"));
  const exact = publish("Ｄesk");
  assert.equal((await run([exact])).code, "MATCHED_");
  assert.equal((await run([publish("Desk two")])).code, "AMBIG___");
  const many = await run([...Array.from({ length: 9 }, (_, i) => publish("Desk " + (9 - i), String(i))), exact]);
  assert.equal(many.code, "AMBIG___");
  assert.deepEqual(many.candidates, []);
  assert.deepEqual((await run([publish("Desk soft")])).candidates, []);
  assert.equal((await run([exact])).candidates[0].name, "Ｄesk");
  assert.equal((await run([exact, publish("Desk", "second")])).code, "AMBIG___");
  assert.equal((await run([publish("other")])).code, "NO_MATCH");
});
test("audience, active spelling, incarnation and publication filter before matching or truncation", async () => {
  const { run, publish } = fixture();
  const row = publish("Desk private");
  const hidden = [
    { ...row, activeName: null },
    { ...row, activeName: "Desk" },
    { ...row, policy: 2 },
    { ...row, publication: 4 },
    ...["provider", "incarnation", "session", "integration"].map((k) => ({ ...row, recipient: { ...row.recipient, [k]: "other" } })),
  ];
  assert.equal((await run(hidden)).code, "NO_MATCH");
  const shown = await run([...hidden, publish("Desk")]);
  assert.equal(shown.code, "MATCHED_");
  assert.equal(shown.candidates.length, 1);
  assert(!JSON.stringify(shown).includes("private"));
});
test("missing or weak admission and unsupported input cannot reach the scoped catalog", async () => {
  const { core, admission: a, grant } = fixture();
  const denied = async (args: unknown, ac: DiscoveryAdmission | null = a) => {
    const r = await core.discover(
      grant,
      () => ac,
      args,
      () => assert.fail("read before admission"),
    );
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
    await denied(arg);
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
    await denied({ label: "Desk" }, ac);
  grant.principal.trust = "routing";
  await denied({ label: "Desk" });
});
test("a handle belongs to one discovery, audience, grant and five-minute interval", async () => {
  const { run, publish, core, admission: a, grant, issue, tick, grants, registry } = fixture();
  const row = publish("Desk");
  const one = await run([row]),
    two = await run([row]);
  const candidate = one.candidates[0].candidate;
  const resolve = (g = grant, b = a) => core.resolve(g, b, one.discovery, candidate);
  assert(resolve()?.uniqueExact);
  assert.equal(resolve()?.target?.stream, row.stream);
  assert.equal(core.resolve(grant, a, two.discovery, candidate), null);
  assert.equal(resolve(issue("two")), null);
  for (const updated of [{ policy: 4 }, { publication: 6 }, { standing: "later" }, { incarnation: "elsewhere" }, { provider: "other" }])
    assert.equal(resolve(grant, { ...a, ...updated }), null);
  assert.equal(new InitiativeDiscovery(grants, registry).resolve(grant, a, one.discovery, candidate), null);
  tick(299999);
  assert(resolve());
  tick(1);
  assert.equal(resolve(), null);
});
test("eviction counts candidate handles and never crosses a grant partition", async () => {
  const { run, publish, core, admission: a, grant, issue, grants } = fixture();
  const second = issue("two");
  const rows = [publish("Desk")];
  const old = await run(rows);
  const parallel = await run(rows, undefined, a, second);
  for (let i = 0; i < 29; i++) await run(rows);
  assert(core.resolve(grant, a, old.discovery));
  await run([]);
  assert.equal(core.resolve(grant, a, old.discovery), null);
  assert(core.resolve(second, a, parallel.discovery));
  grants.revoke(second.token);
  assert.equal(core.resolve(second, a, parallel.discovery), null);
  assert.equal((await run(rows, undefined, a, second)).code, "REFUSED_");
});
test("unavailable and interrupted catalogs stay generic and a revoked grant never releases matches", async () => {
  const { core, grant, admission: a, grants, publish } = fixture();
  const read = async (fn: () => Publication[] | null) => {
    const raw = await core.discover(grant, () => a, { label: "Desk" }, fn);
    assert.equal(Buffer.byteLength(raw), 8192);
    assert(!raw.includes("private-id"));
    return JSON.parse(raw).code;
  };
  assert.equal(await read(() => null), "UNAVAIL_");
  assert.equal(
    await read(() => {
      throw Error("private-id");
    }),
    "RETRY___",
  );
  assert.equal(
    await read(() => {
      grants.revoke(grant.token);
      return [publish("Desk")];
    }),
    "REFUSED_",
  );
});
test("admission is independently derived again after matching and fails closed on change", async () => {
  const { grant, admission: a, core, publish, registry } = fixture();
  const row = publish("Desk");
  for (const after of [
    null,
    { ...a, mode: "off" as const },
    { ...a, mode: "auto-join" as const },
    { ...a, current: { ...a.current, sessionId: "changed" } },
    { ...a, current: { ...a.current, trust: "routing" as const } },
    { ...a, policy: 9 },
    { ...a, publication: 6 },
    { ...a, standing: "changed" },
  ]) {
    let calls = 0;
    const r = await core.discover(
      grant,
      async () => (++calls === 1 ? a : after),
      { label: "Desk" },
      () => [row],
    );
    assert.equal(calls, 2);
    assert.equal(JSON.parse(r).code, "REFUSED_");
    assert(!r.includes("Desk"));
  }
  for (const other of [{ ...a, provider: "fake" }, { ...a, schema: "initiative/2" } as unknown as DiscoveryAdmission]) {
    assert.equal(
      JSON.parse(
        await core.discover(
          grant,
          () => other,
          { label: "Desk" },
          () => assert.fail(),
        ),
      ).code,
      "REFUSED_",
    );
  }
  registry.get = (id) => ({ id, billing: { provider: "synthetic" }, tools: [] });
  assert.equal(
    JSON.parse(
      await core.discover(
        grant,
        () => a,
        { label: "Desk" },
        () => assert.fail(),
      ),
    ).code,
    "REFUSED_",
  );
});
test("indistinguishable duplicate labels have no order-dependent selectable reference", async () => {
  const { run, publish } = fixture();
  const ties = Array.from({ length: 7 }, (_, i) => publish("Desk", String(i)));
  for (const rows of [ties, [...ties].reverse()]) {
    const r = await run(rows);
    assert.equal(r.code, "AMBIG___");
    assert.deepEqual(r.candidates, []);
  }
});

test("duplicate visible rows for a stream are withheld in both input orders", async () => {
  const { run, publish } = fixture();
  for (const name of ["Desks", "Desk", "bad\u202e"]) {
    const pairs = [publish("Desk"), publish(name)];
    for (const rows of [pairs, [...pairs].reverse()]) {
      const r = await run(rows);
      assert.equal(r.code, "AMBIG___");
      assert.deepEqual(r.candidates, []);
    }
  }
});
test("a registered integration cannot use an invalid provider declaration even when admission echoes it", async () => {
  const { run, admission, registry } = fixture();
  registry.get = (id) => ({ id, billing: { provider: "invalid provider!" }, tools: ["discover_initiative"] });
  assert.equal((await run([], undefined, { ...admission, provider: "invalid provider!" })).code, "REFUSED_");
});
test("caller-visible rows alone contribute to the W1 bound", async () => {
  const { run, publish } = fixture();
  const rows = Array.from({ length: 500 }, (_, i) => publish("other", String(i)));
  const hidden = rows.map((r) => ({ ...r, recipient: { ...r.recipient, session: "future:someone-else" } }));
  assert.equal((await run([...hidden, publish("Desk")])).code, "MATCHED_");
  const inactive = Array.from({ length: 501 }, (_, i) => ({ ...publish("Desk", String(i)), activeName: null }));
  assert.equal((await run([...inactive, publish("Desk")])).code, "MATCHED_");
  assert.equal((await run([...rows, publish("Desk")])).code, "UNAVAIL_");
});
test("both transport and principal must still declare discovery for each reference", async () => {
  const { core, registry, run, grant, admission, publish } = fixture();
  const r = await run([publish("Desk")]);
  const original = registry.get;
  registry.get = (id) => (id === grant.integration ? { ...original(id), tools: [] } : original(id));
  assert.equal(core.resolve(grant, admission, r.discovery), null);
  assert.equal((await run([publish("Desk")])).code, "REFUSED_");
  const lookup: (id: string) => ReturnType<typeof original> | undefined = original;
  Object.assign(registry, { get: (id: string) => (id === grant.principal.agent ? undefined : lookup(id)) });
  assert.equal(core.resolve(grant, admission, r.discovery), null);
  assert.equal((await run([publish("Desk")])).code, "REFUSED_");
  registry.get = (id) => (id === grant.principal.agent ? { ...original(id), tools: [] } : original(id));
  assert.equal(core.resolve(grant, admission, r.discovery), null);
  assert.equal((await run([publish("Desk")])).code, "REFUSED_");
});
