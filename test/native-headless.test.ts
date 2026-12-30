// Headless sessions at the adapter boundary (NativeStart.headless, src/native-start.ts): what a delegated start hands
// out of them, and under which gate. Synthetic adapters only: no client is located or started.
import "./empty-homes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Integrations } from "../src/messaging/integration.ts";
import { LaunchRefusal, type NativeHeadless, type NativeStart, NativeStarts } from "../src/native-start.ts";

const root = "C:\\synthetic-root";
function world() {
  const state = {
    identity: "identity" as string | null,
    billing: true,
    available: true,
    current: true,
    /** What the adapter was asked, in order. */
    asked: [] as string[],
    kept: new Set<string>(["made"]),
    during: {} as { resume?: () => Promise<void> },
  };
  const headless: NativeHeadless = {
    async open(folder, name, check, model, retained) {
      check();
      state.asked.push(["open", folder, name, model, retained].join("|"));
      return "made";
    },
    resumable: (id, folder) => folder === root && state.kept.has(id),
    async resume(id, folder, check) {
      check();
      await state.during.resume?.();
      state.asked.push(["resume", folder, id].join("|"));
    },
    async end(id, folder) {
      state.asked.push(["end", folder, id].join("|"));
    },
  };
  const adapter: NativeStart = {
    blankWorker: true,
    note: "synthetic",
    unavailable: () => (state.available ? undefined : "The client is unavailable."),
    models: async () => ({ models: [{ id: "steady-1", name: "steady-1" }], current: () => state.current, installation: "build-1" }),
    review: async () => ({ rows: [], key: "kept" }),
    async open(_root, name, check) {
      check();
      state.asked.push("window|" + name);
      return "window";
    },
    headless,
  };
  const replies = { send: () => ({ error: "no prompt" }), status: () => undefined };
  const integrations = new Integrations().register({ id: "sample", replies, workbench: { nativeStart: adapter } });
  const engine = new NativeStarts(integrations, { providerReady: () => state.billing }, (p) => (p === root ? state.identity : null));
  const delegated = async (until = Date.now() + 60_000) => {
    const token = engine.preview(root).token!;
    await engine.models(token, "sample");
    const { id: review } = await engine.review(token, "sample", "steady-1");
    return engine.delegate(root, { token, id: "sample", model: "steady-1", review }, until);
  };
  return { state, adapter, headless, engine, delegated };
}

test("a delegated start hands out its adapter's headless sessions with the reviewed folder, model and settings, and none where the adapter declares none", async () => {
  const { state, adapter, delegated } = world();
  const start = await delegated();
  assert.ok(start.headless);
  let authorized = 0;
  assert.equal(await start.headless.open("Worker", () => void authorized++), "sample:made");
  assert.deepEqual(state.asked, ["open|" + root + "|Worker|steady-1|kept"]);
  assert.ok(authorized >= 2, "asked before the launch and again by the adapter right before its client");

  // The same conversation, by its own id, in the same folder. Never another adapter's, and never one its client lost.
  assert.equal(start.headless.resumable("sample:made"), true);
  assert.equal(start.headless.resumable("other:made"), false);
  assert.equal(start.headless.resumable("sample:lost"), false);
  await start.headless.resume("sample:made", () => {});
  await assert.rejects(
    start.headless.resume("other:made", () => {}),
    LaunchRefusal,
  );
  await assert.rejects(
    start.headless.resume("sample:lost", () => {}),
    LaunchRefusal,
  );
  await start.headless.end("sample:made");
  await start.headless.end("other:made");
  assert.deepEqual(state.asked.slice(1), ["resume|" + root + "|made", "end|" + root + "|made"]);

  // The adapter stops declaring them: the same start has none from then on, and its ordinary start is as it was.
  adapter.headless = undefined;
  assert.equal(start.headless, null);
  assert.equal(await start.open("Worker", () => {}), "sample:window");
});

test("a headless start and a resume pass the same gate as any delegated start: billing, the project, the installation, the lifetime and the caller's own check", async () => {
  const { state, adapter, headless, delegated } = world();
  const start = await delegated();
  const refused = async (label: string, change: () => () => void) => {
    const undo = change();
    const before = state.asked.length;
    await assert.rejects(
      start.headless!.open("Worker", () => {}),
      LaunchRefusal,
      label,
    );
    await assert.rejects(
      start.headless!.resume("sample:made", () => {}),
      LaunchRefusal,
      label,
    );
    assert.equal(state.asked.length, before, label);
    undo();
  };
  await refused("billing", () => ((state.billing = false), () => void (state.billing = true)));
  await refused("project", () => ((state.identity = "another"), () => void (state.identity = "identity")));
  await refused("installation", () => ((state.current = false), () => void (state.current = true)));
  await refused("client", () => ((state.available = false), () => void (state.available = true)));
  // A capability put in the place of the one the owner's review found is none of this start's: it has none then, and
  // what was handed out before reaches nothing.
  const handed = start.headless!;
  adapter.headless = { ...headless };
  assert.equal(start.headless, null);
  const asked = state.asked.length;
  await assert.rejects(
    handed.open("Worker", () => {}),
    LaunchRefusal,
  );
  await assert.rejects(
    handed.resume("sample:made", () => {}),
    LaunchRefusal,
  );
  assert.deepEqual([handed.resumable("sample:made"), state.asked.length], [false, asked]);
  await handed.end("sample:made");
  assert.equal(state.asked.length, asked);
  adapter.headless = headless;
  assert.equal(start.headless, handed);
  // The caller's own check is asked right before the client is reached, and its refusal reaches nothing.
  const before = state.asked.length;
  const no = () => {
    throw new LaunchRefusal("The delegation ended.");
  };
  await assert.rejects(handed.open("Worker", no), LaunchRefusal);
  await assert.rejects(handed.resume("sample:made", no), LaunchRefusal);
  assert.equal(state.asked.length, before);

  // One client start of an adapter at a time, of whichever kind.
  const taken = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  state.during.resume = () => {
    entered.resolve();
    return taken.promise;
  };
  const pending = handed.resume("sample:made", () => {});
  await entered.promise;
  await assert.rejects(
    handed.open("Worker", () => {}),
    /Another session is opening/,
  );
  await assert.rejects(
    start.open("Worker", () => {}),
    /Another session is opening/,
  );
  taken.resolve();
  await pending;
  state.during.resume = undefined;

  // Past the delegation's time nothing is opened or taken up.
  const short = await delegated(Date.now() + 40);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await assert.rejects(
    short.headless!.open("Worker", () => {}),
    LaunchRefusal,
  );
  await assert.rejects(
    short.headless!.resume("sample:made", () => {}),
    LaunchRefusal,
  );
});
