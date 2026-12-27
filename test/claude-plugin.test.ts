// Run the registered hooks with a scripted host. No Claude runtime or plugin installation.
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

// The plugin's type-only SDK is supplied by the host.
const { register } = await import(new URL("../claude-plugin/hooks/register.ts", import.meta.url).href);

async function host(files = new Map<string, string>()) {
  const handlers = new Map<string, (...args: any[]) => Promise<void>>();
  register((name: string, callback: (...args: any[]) => Promise<void>) => handlers.set(name, callback));
  const state = {
    session: "s",
    now: 1_000,
    aborts: [] as string[],
    submits: [] as string[],
    result: Promise.withResolvers<{ drop?: string }>(),
    afterClaim: undefined as (() => Promise<void>) | undefined,
    tick: () => {},
  };
  const $ = {
    plugin: { root: "plugin" },
    session: { version: async () => ({ version: "fixture" }), id: async () => state.session },
    clock: {
      now: async () => state.now,
      every: (_ms: number, callback: () => void) => {
        state.tick = callback;
      },
    },
    turn: { abort: async (e: { turnId: string }) => state.aborts.push(e.turnId) },
    prompt: {
      submit: ({ text }: { text: string }) => {
        state.submits.push(text);
        return state.result.promise;
      },
    },
    fs: {
      read: async (path: string) => (path === "plugin/channel.json" ? JSON.stringify({ channel: "fake" }) : files.get(path)),
      list: async (dir: string) => [...files.keys()].filter((p) => p.startsWith(dir + "/")).map((p) => ({ kind: "file", name: p.slice(dir.length + 1) })),
      exists: async (dir: string) => [...files.keys()].some((p) => p.startsWith(dir + "/")),
      write: async (path: string, text: string) => {
        files.set(path, text);
        if (path.includes("/stops/") && state.afterClaim) {
          const after = state.afterClaim;
          state.afterClaim = undefined;
          await after();
        }
      },
    },
  };
  const fire = (name: string, turnId?: string) => handlers.get(name)!($, { turnId }, async (e: unknown) => e);
  await fire("session.start");
  const path = "fake/stops/s/click.json";
  return {
    state,
    files,
    start: (id: string) => fire("turn.start", id),
    complete: (id: string) => fire("turn.complete", id),
    click: () => files.set(path, JSON.stringify({ id: "click", at: 2_000 })),
    poll: async () => {
      state.tick();
      await setImmediate();
      return JSON.parse(files.get(path) ?? "null");
    },
  };
}

for (const mode of ["accepted", "refused", "expired"]) {
  test(`claimed prompts preserve expiry until settlement and are never submitted twice on reload (${mode})`, async () => {
    const h = await host();
    const path = "fake/prompts/s/m-1.json";
    const expiresAt = mode === "expired" ? 999 : 3_600_000;
    h.files.set(path, JSON.stringify({ id: "m-1", at: 500, text: "synthetic", expiresAt }));
    const receipt = () => JSON.parse(h.files.get(path)!);
    await h.poll();
    assert.deepEqual(h.state.submits, mode === "expired" ? [] : ["synthetic"]);
    assert.equal(receipt().expiresAt, expiresAt);
    assert.equal(receipt().takenAt, 1_000);
    assert.equal(receipt().text, undefined);
    const reloaded = await host(h.files);
    await reloaded.poll();
    assert.deepEqual(reloaded.state.submits, []);
    if (mode === "expired") return assert.equal(receipt().refused, "expired");
    h.state.now = 90_000_000;
    for (let i = 0; i < 5; i++) await h.poll();
    assert.deepEqual(JSON.parse(h.files.get("fake/sessions/s.json")!).pending, ["m-1"]);
    h.state.result.resolve(mode === "accepted" ? {} : { drop: "busy" });
    await setImmediate();
    if (mode === "accepted") assert.equal(receipt().startedAt, h.state.now);
    else assert.equal(receipt().refused, "busy");
    assert.equal(receipt().expiresAt, expiresAt);
    for (let i = 0; i < 5; i++) await h.poll();
    assert.deepEqual(JSON.parse(h.files.get("fake/sessions/s.json")!).pending ?? [], []);
  });
}

test("Stop claims once and stops only the still-running outer turn, including across a reload", async () => {
  const h = await host();
  await h.start("A");
  await h.start("child");
  h.click();
  await h.complete("child");
  h.state.now = 4_000;
  assert.equal((await h.poll()).stoppedAt, 4_000);
  await h.poll();
  assert.deepEqual(h.state.aborts, ["A"]);
  const reloaded = await host(h.files);
  await reloaded.start("A");
  reloaded.state.now = 5_000;
  await reloaded.poll();
  assert.deepEqual(reloaded.state.aborts, []);
});

for (const at of [2_000, 2_750, 4_000]) {
  test(`Stop refuses a replacement that started at ${at} for a click at 2000`, async () => {
    const h = await host();
    await h.start("A");
    h.click();
    await h.complete("A");
    h.state.now = at;
    await h.start("B");
    const receipt = await h.poll();
    assert.deepEqual(h.state.aborts, []);
    assert.ok(receipt.refused);
  });
}

for (const change of ["turn", "reused id", "session", "completion", "expiry"]) {
  test(`Stop rechecks after the claim write on ${change}`, async () => {
    const h = await host();
    await h.start("A");
    h.click();
    h.state.now = 4_000;
    h.state.afterClaim = async () => {
      if (change === "session") h.state.session = "other";
      else if (change === "expiry") h.state.now += 20_000;
      else {
        await h.complete("A");
        if (change !== "completion") await h.start(change === "turn" ? "B" : "A");
      }
    };
    const receipt = await h.poll();
    assert.deepEqual(h.state.aborts, []);
    assert.ok(receipt.refused);
    const reloaded = await host(h.files);
    await reloaded.start("A");
    reloaded.state.now = 5_000;
    await reloaded.poll();
    assert.deepEqual(reloaded.state.aborts, []);
  });
}

for (const mode of ["idle", "expired", "future", "other session"]) {
  test(`Stop refuses when ${mode}`, async () => {
    const h = await host();
    if (mode === "other session") h.state.session = "other";
    if (mode !== "idle") await h.start("A");
    h.state.session = "s";
    h.click();
    h.state.now = mode === "expired" ? 17_001 : mode === "future" ? 1_999 : 4_000;
    const receipt = await h.poll();
    assert.deepEqual(h.state.aborts, []);
    assert.ok(receipt.refused);
  });
}
