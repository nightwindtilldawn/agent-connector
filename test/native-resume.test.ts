// What a restart may take up again of a delegated start (NativeStarts.resume), and how Claude Code's adapter tells
// whether a session ran the model it was started with. Synthetic adapters only: no client is located or started.
// The name an installation goes by is read of synthetic files in a temporary folder.
import "./empty-homes.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Integrations } from "../src/messaging/integration.ts";
import { LaunchRefusal, NativeStarts, PinChanged, type NativeStart, type WorkerPin } from "../src/native-start.ts";
import { claudeSameModel, claudeStart, installationName } from "../src/agents/native-start.ts";
import { pinInstallation } from "../src/windows-installation.ts";
import { tempDir } from "./temp-dir.ts";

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
    /** What happens while the client is asked for its list, or for the settings a session would keep. */
    during: {} as { models?: () => void; review?: () => void },
  };
  const adapter: NativeStart = {
    blankWorker: true,
    note: "synthetic",
    unavailable: () => (state.available ? undefined : "The client is unavailable."),
    models: async () => {
      const read = { models: state.models.map((id) => ({ id, name: id })), current: () => state.current, installation: state.installation };
      state.during.models?.();
      return read;
    },
    review: async () => {
      state.reviews++;
      const key = state.key;
      state.during.review?.();
      return { rows: [], key };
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
  return { state, adapter, engine, integrations };
}

test("after a restart a delegated start is the same again only where everything it was reviewed against reads the same", async () => {
  const { state, adapter, engine, integrations } = world();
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
  // Everything the owner's own delegation is held to while the client is read is asked here too, after each wait.
  const meanwhile = (when: "models" | "review", change: () => () => void) => () => {
    let undo = () => {};
    state.during[when] = () => {
      undo = change();
    };
    return () => {
      state.during[when] = undefined;
      undo();
    };
  };
  await refused("the installation isn't the one that was read any more", false, () => set("current", false));
  await refused(
    "its adapter is another one once the list was read",
    false,
    meanwhile("models", () => {
      const sample = integrations.get("sample")!;
      sample.workbench!.nativeStart = { ...adapter };
      return () => void (sample.workbench!.nativeStart = adapter);
    }),
  );
  await refused(
    "billing ends while the settings are read",
    false,
    meanwhile("review", () => set("billing", false)),
  );
  await refused(
    "the project is another one once the settings were read",
    false,
    meanwhile("review", () => set("identity", "other")),
  );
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

test("the name an installation goes by covers its path, its file and the folder it is in: the same name in another folder is another installation", (t) => {
  const dir = tempDir(t, "ac-installation-");
  const [a, b, spare] = ["a", "b", "spare"].map((name) => join(dir, name));
  for (const folder of [a, b, spare]) mkdirSync(folder);
  for (const folder of [a, b]) writeFileSync(join(folder, "client.exe"), "synthetic");
  const exe = join(a, "client.exe");
  const pin = (path: string) => pinInstallation(() => path);
  const first = pin(exe);
  const name = installationName(first);
  // Read again, as an engine that starts again does, it has the same name.
  assert.equal(installationName(pin(exe)), name);
  // A file of the same name and the same content in another folder is another installation.
  assert.notEqual(installationName(pin(join(b, "client.exe"))), name);

  // The very same file under the very same path, in another folder that took the first one's place.
  renameSync(exe, join(dir, "held.exe"));
  renameSync(a, join(dir, "a-before"));
  renameSync(spare, a);
  renameSync(join(dir, "held.exe"), exe);
  const moved = pin(exe);
  assert.deepEqual([moved.exe, moved.file], [first.exe, first.file], "the same path and the same file");
  assert.notEqual(moved.directory, first.directory);
  // The pin that was taken before says so while the engine runs, and the name says so after a restart.
  assert.equal(first.current(), false);
  assert.notEqual(installationName(moved), name);

  // The file written again where it is, as an upgrade in place does.
  writeFileSync(exe, "synthetic");
  const written = pin(exe);
  assert.equal(written.directory, moved.directory);
  assert.notEqual(installationName(written), installationName(moved));
  // Each of the three parts counts by itself.
  const parts = { exe: "C:\\x\\client.exe", file: "f", directory: "d" };
  const names = [parts, { ...parts, exe: "C:\\y\\client.exe" }, { ...parts, file: "g" }, { ...parts, directory: "e" }].map(installationName);
  assert.equal(new Set(names).size, 4);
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
