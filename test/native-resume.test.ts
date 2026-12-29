// What a restart may take up again of a delegated start (NativeStarts.resume), and how Claude Code's adapter tells
// whether a session ran the model it was started with. Synthetic adapters only: no client is located or started.
import "./empty-homes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Integrations } from "../src/messaging/integration.ts";
import { LaunchRefusal, NativeStarts, PinChanged, type NativeStart, type WorkerPin } from "../src/native-start.ts";
import { claudeSameModel, claudeStart } from "../src/agents/native-start.ts";

const root = "C:\\synthetic-root";
function world() {
  const state = {
    installation: "build-1" as string | undefined,
    models: ["steady-1"],
    key: "kept",
    identity: "identity" as string | null,
    billing: true,
    available: true,
    current: true,
    opened: [] as string[],
    reviews: 0,
  };
  const adapter: NativeStart = {
    blankWorker: true,
    note: "synthetic",
    unavailable: () => (state.available ? undefined : "The client is unavailable."),
    models: async () => ({ models: state.models.map((id) => ({ id, name: id })), current: () => state.current, installation: state.installation }),
    review: async () => {
      state.reviews++;
      return { rows: [], key: state.key };
    },
    async open(_root, name, check, model, retained) {
      check();
      state.opened.push([name, model, retained].join("|"));
      return "made";
    },
  };
  const replies = { send: () => ({ error: "no prompt" }), status: () => undefined };
  const integrations = new Integrations()
    .register({ id: "sample", replies, workbench: { nativeStart: adapter } })
    // Another capability of the same kind of client: it opens sessions for the owner, and offers no blank worker.
    .register({ id: "plain", replies, workbench: { nativeStart: { note: "synthetic", unavailable: () => undefined, open: async () => "plain" } } });
  /** A new engine each time: it remembers nothing of what the one before it previewed or delegated. */
  const engine = () => new NativeStarts(integrations, { providerReady: () => state.billing }, (p) => (p === root ? state.identity : null));
  return { state, adapter, engine };
}

test("after a restart a delegated start is the same again only where everything it was reviewed against reads the same", async () => {
  const { state, adapter, engine } = world();
  const first = engine();
  const token = first.preview(root).token!;
  await first.models(token, "sample");
  const { id: review } = await first.review(token, "sample", "steady-1");
  const until = Date.now() + 60_000;
  const pin = (await first.delegate(root, { token, id: "sample", model: "steady-1", review }, until)).pin!;
  // What is written down with the grant: nothing but what is compared.
  assert.deepEqual(pin, { id: "sample", model: "steady-1", identity: "identity", installation: "build-1", retained: "kept" });

  const second = engine();
  const reviews = state.reviews;
  const again = await second.resume(root, pin, until, false);
  // The settings a session would keep were read again, and the start is held to the same ones.
  assert.equal(state.reviews, reviews + 1);
  assert.deepEqual([again.pin, again.modelUnverified], [pin, false]);
  assert.equal(await again.open("Worker", () => {}), "sample:made");
  assert.deepEqual(state.opened, ["Worker|steady-1|kept"]);

  const refused = async (label: string, differs: boolean, change: () => () => void, with_: Partial<WorkerPin> = {}, project = root, ends = until) => {
    const undo = change();
    await assert.rejects(
      second.resume(project, { ...pin, ...with_ }, ends, false),
      (error: Error) => error instanceof LaunchRefusal && error instanceof PinChanged === differs,
      label,
    );
    undo();
  };
  const set = <K extends keyof typeof state>(key: K, value: (typeof state)[K]) => {
    const had = state[key];
    state[key] = value;
    return () => void (state[key] = had);
  };
  const nothing = () => () => {};
  // No longer what the owner reviewed: the caller retires the choice.
  await refused("another installation, as after an upgrade", true, () => set("installation", "build-2"));
  await refused("an installation the adapter no longer names", true, () => set("installation", undefined));
  await refused("the model is no longer offered", true, () => set("models", ["steady-2"]));
  await refused("a session would keep other settings", true, () => set("key", "looser"));
  await refused("the project is another one now", true, () => set("identity", "other"));
  await refused("the adapter no longer offers a blank worker", true, () => {
    adapter.blankWorker = undefined;
    return () => void (adapter.blankWorker = true);
  });
  await refused("settings were reviewed and the adapter shows none now", true, () => {
    const review = adapter.review;
    adapter.review = undefined;
    return () => void (adapter.review = review);
  });
  // Written for one choice, it serves no other: not another model, not what another adapter can do, not another project.
  await refused("another model under the same record", true, nothing, { model: "steady-2" });
  await refused("an adapter with no blank worker", true, nothing, { id: "plain" });
  await refused("a record with no settings where the adapter reviews them", true, nothing, { retained: null });
  await refused("another project", false, nothing, {}, "C:\\other-root");
  // Only can't be asked now: left as it is, and may be asked again.
  await refused("the project can't be verified now", false, () => set("identity", null));
  await refused("billing isn't ready", false, () => set("billing", false));
  await refused("the client is unavailable", false, () => set("available", false));
  await refused("an adapter that isn't registered", false, nothing, { id: "absent" });
  await refused("a grant whose time is over", false, nothing, {}, root, Date.now() - 1);
  assert.deepEqual(state.opened, ["Worker|steady-1|kept"], "nothing was started by any comparison");

  // A start taken up again is held to what it read, as one the owner delegated is.
  const held = await second.resume(root, pin, until, false);
  state.current = false;
  assert.throws(() => held.current(), LaunchRefusal);
  await assert.rejects(
    held.open("Worker", () => {}),
    LaunchRefusal,
  );
  state.current = true;
  state.billing = false;
  assert.throws(() => held.current(), LaunchRefusal);
  state.billing = true;
  assert.deepEqual(state.opened, ["Worker|steady-1|kept"]);

  // An adapter that confirms its model only after a first turn is taken up with the owner's acceptance as it stands
  // now, and waits without it.
  adapter.modelUnverified = true;
  await assert.rejects(second.resume(root, pin, until, false), (error: Error) => error instanceof LaunchRefusal && !(error instanceof PinChanged));
  assert.equal((await second.resume(root, pin, until, true)).modelUnverified, true);
  assert.deepEqual([second.unverified("sample"), second.unverified("plain"), second.unverified("absent")], [true, false, false]);
});

test("an adapter that names no installation has nothing a restart could compare", async () => {
  const { state, engine } = world();
  state.installation = undefined;
  const first = engine();
  const token = first.preview(root).token!;
  await first.models(token, "sample");
  const { id: review } = await first.review(token, "sample", "steady-1");
  const start = await first.delegate(root, { token, id: "sample", model: "steady-1", review }, Date.now() + 60_000);
  assert.equal(start.pin, null);
});

test("whether a session ran the model it was started with is its adapter's to say, and what can't be compared is not the same", () => {
  const { engine, adapter } = world();
  const starts = engine();
  // With nothing said by the adapter, only the very same id is the same.
  assert.deepEqual([starts.sameModel("sample", "steady-1", "steady-1"), starts.sameModel("sample", "steady-1", "steady-1-b")], [true, false]);
  assert.equal(starts.sameModel("absent", "steady-1", "steady-1"), true);
  adapter.sameModel = (chosen, reported) => reported.startsWith(chosen);
  assert.equal(starts.sameModel("sample", "steady-1", "steady-1-b"), true);

  // Claude Code: the picker's alias or full id against the full id a transcript names.
  const same = (chosen: string, reported: string) => claudeSameModel(chosen, reported);
  assert.equal(same("family", "vendor-family-4-5"), true);
  assert.equal(same("family[1m]", "vendor-family-4-5-20260101"), true);
  assert.equal(same("vendor-family-4-5", "vendor-family-4-5"), true);
  assert.equal(same("vendor-family-4-5", "vendor-family-4-5-20260101"), true);
  assert.equal(same("Family", "VENDOR-FAMILY-4-5"), true);
  // Another family, a nearby id, an alias that names no family, and nothing at all.
  assert.equal(same("family", "vendor-other-4-5"), false);
  assert.equal(same("vendor-family-4", "vendor-family-40"), false);
  assert.equal(same("familyplan", "vendor-family-4-5"), false);
  assert.equal(same("fam", "vendor-family-4-5"), false);
  assert.equal(same("", "vendor-family-4-5"), false);
  assert.equal(same("family", ""), false);
  // Its adapter says so itself, beside saying that it can't confirm the model before a first turn.
  const claude = claudeStart(
    { canReach: () => false },
    async () => {
      throw new LaunchRefusal("not started in a test");
    },
    async () => new Map(),
    { unavailable: () => undefined, models: async () => ({ models: [], current: () => true }) },
    () => false,
  );
  assert.deepEqual([claude.modelUnverified, claude.sameModel], [true, claudeSameModel]);
});
