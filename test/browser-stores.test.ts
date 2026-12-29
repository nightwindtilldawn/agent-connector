// What the page remembers in this browser (moneyPrefs.ts, viewPrefs.ts, stripPrefs.ts, finished.ts), each with a
// fresh page and a stand-in for localStorage. Two of them follow changes made in another window, two don't.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";

/** A page's storage and window. `broken`: storage is there, and every use of it throws, as when a browser blocks it. */
function page(kept: Record<string, string> = {}, { broken = false } = {}) {
  const data = new Map(Object.entries(kept));
  const writes: string[] = [];
  const refuse = () => {
    if (broken) throw new DOMException("denied", "SecurityError");
  };
  const storage = {
    getItem(key: string) {
      refuse();
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      refuse();
      writes.push(key);
      data.set(key, value);
    },
  };
  const window = new EventTarget();
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  Object.defineProperty(globalThis, "window", { value: window, configurable: true });
  return {
    writes,
    read: (key: string) => JSON.parse(data.get(key) ?? "null"),
    /** Another window saved `value` (null: it removed the key, or, without a key, cleared everything). */
    elsewhere(key: string | null, value: unknown) {
      if (key === null) data.clear();
      else if (value === null) data.delete(key);
      else data.set(key, JSON.stringify(value));
      window.dispatchEvent(Object.assign(new Event("storage"), { key }));
    },
  };
}
const noStorage = () => Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true });
afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
  Reflect.deleteProperty(globalThis, "window");
});

/** The module as a newly opened page loads it. */
let opened = 0;
const open = (name: string) => import(new URL(`../web/src/${name}.ts?page=${++opened}`, import.meta.url).href);

const MONEY = "agent-connector.money";
const VIEW = "agent-connector.view";
const STRIP = "agent-connector.strip";
const FINISHED = "agent-connector.finished";
const STRIP_DEFAULTS = {
  style: "traditional",
  topmost: true,
  snap: true,
  monitor: "primary",
  reset: 0,
  opacity: 100,
  size: "medium",
  privacy: false,
  previews: true,
  sounds: false,
  quiet: false,
  quietStart: "22:00",
  quietEnd: "07:00",
  reducedMotion: false,
  orientation: "auto",
  minimized: false,
  indicators: true,
  agents: "active",
  animation: "plane",
  enabled: true,
  showWhen: "background",
  position: "top-right",
  mode: "adaptive",
  manual: null,
  showWorking: true,
  showLimits: true,
  showFinished: true,
};

test("each store saves the whole record: what was kept, with the change", async () => {
  const p = page({ [MONEY]: '{"convert":true,"to":"EUR"}', [VIEW]: '{"mode":"raw","width":"wide"}', [STRIP]: '{"mode":"compact","showLimits":false}' });
  (await open("moneyPrefs")).setMoneyPrefs({ to: "USD" });
  assert.deepEqual(p.read(MONEY), { convert: true, to: "USD" });
  (await open("viewPrefs")).setViewPrefs({ width: "default" });
  assert.deepEqual(p.read(VIEW), { mode: "raw", width: "default" });
  (await open("stripPrefs")).setStripPrefs({ manual: "expanded" });
  assert.deepEqual(p.read(STRIP), { ...STRIP_DEFAULTS, mode: "compact", showLimits: false, manual: "expanded" });
});

test("a missing or damaged record is the defaults", async () => {
  for (const text of [undefined, "", "{", "null", "7", '"x"', "[]", '{"convert":"yes","to":"euro","mode":"loud","width":"3","position":"middle"}']) {
    const kept: Record<string, string> = text === undefined ? {} : { [MONEY]: text, [VIEW]: text, [STRIP]: text, [FINISHED]: text };
    const p = page(kept);
    // Saving nothing new writes what the store holds.
    (await open("moneyPrefs")).setMoneyPrefs({});
    assert.deepEqual(p.read(MONEY), { convert: false, to: null }, text);
    (await open("viewPrefs")).setViewPrefs({});
    assert.deepEqual(p.read(VIEW), { mode: "default", width: "default" }, text);
    (await open("stripPrefs")).setStripPrefs({});
    assert.deepEqual(p.read(STRIP), STRIP_DEFAULTS, text);
    assert.deepEqual((await open("finished")).getFinished(), {}, text);
  }
});

test("without storage, or with storage that refuses, the page opens and a choice lasts the visit", async () => {
  for (const prepare of [() => page({}, { broken: true }), noStorage]) {
    prepare();
    const finished = await open("finished");
    assert.deepEqual(finished.getFinished(), {});
    finished.setFinished({ "claude:a": 5 });
    assert.deepEqual(finished.getFinished(), { "claude:a": 5 });
    for (const [name, set] of [
      ["moneyPrefs", "setMoneyPrefs"],
      ["viewPrefs", "setViewPrefs"],
      ["stripPrefs", "setStripPrefs"],
    ])
      assert.doesNotThrow((await open(name))[set].bind(null, {}), name);
  }
});

test("notification privacy distinguishes saved settings from a local-only change, including delayed retry", async () => {
  const original = page({ [STRIP]: '{"mode":"compact"}' });
  const strip = await open("stripPrefs");
  const before = { ...STRIP_DEFAULTS, mode: "compact" };
  assert.equal(strip.stripPrefsSaved(before), true);
  const storage = globalThis.localStorage;
  const write = storage.setItem;
  storage.setItem = () => {
    throw new DOMException("full", "QuotaExceededError");
  };
  strip.setStripPrefs({ privacy: true });
  const after = { ...before, privacy: true };
  assert.equal(strip.stripPrefsSaved(after), false);
  assert.deepEqual(original.read(STRIP), { mode: "compact" });
  storage.setItem = write;
  strip.setStripPrefs({});
  assert.equal(strip.stripPrefsSaved(after), true);
  assert.deepEqual(original.read(STRIP), after);
  page({}, { broken: true });
  assert.equal(strip.stripPrefsSaved(strip.STRIP_DEFAULTS), false);
});

test("finished: an unchanged record isn't saved again, a changed one is, and seen sessions leave it", async () => {
  const p = page({ [FINISHED]: '{"claude:a":1,"codex:b":2,"bad":"x"}' });
  const f = await open("finished");
  const before = f.getFinished();
  assert.deepEqual(before, { "claude:a": 1, "codex:b": 2 });
  f.setFinished({ "codex:b": 2, "claude:a": 1 });
  f.clearFinished(["grok:none"]);
  assert.deepEqual(p.writes, []);
  assert.equal(f.getFinished(), before); // the same object: nothing draws again
  f.clearFinished(["claude:a"]);
  assert.deepEqual(p.read(FINISHED), { "codex:b": 2 });
  assert.deepEqual(p.writes, [FINISHED]);
});

test("the strip's preferences and the finished list follow another window; saving here keeps its change", async () => {
  const p = page();
  const strip = await open("stripPrefs");
  const f = await open("finished");
  p.elsewhere(STRIP, { position: "bottom-left" });
  p.elsewhere(FINISHED, { "claude:a": 1 });
  assert.deepEqual(f.getFinished(), { "claude:a": 1 });
  p.elsewhere("another-key", { position: "top-left" }); // not theirs
  assert.deepEqual(p.writes, []); // following never writes
  strip.setStripPrefs({ showLimits: false });
  assert.deepEqual(p.read(STRIP), { ...STRIP_DEFAULTS, position: "bottom-left", showLimits: false });
  p.elsewhere(null, null); // storage was cleared
  assert.deepEqual(f.getFinished(), {});
  strip.setStripPrefs({});
  assert.deepEqual(p.read(STRIP), STRIP_DEFAULTS);
});

test("the money and view preferences are this window's own: a change elsewhere is not taken", async () => {
  const p = page();
  const money = await open("moneyPrefs");
  const view = await open("viewPrefs");
  p.elsewhere(MONEY, { convert: true, to: "EUR" });
  p.elsewhere(VIEW, { mode: "raw", width: "wide" });
  money.setMoneyPrefs({});
  view.setViewPrefs({});
  assert.deepEqual(p.read(MONEY), { convert: false, to: null });
  assert.deepEqual(p.read(VIEW), { mode: "default", width: "default" });
});

test("whoever shows a record hears each change: made here, or in another window where the store follows it", async () => {
  const { browserStore } = await import("../web/src/browserStore.ts");
  const p = page({ a: "1" });
  const read = (text: string | null) => Number(text ?? 0);
  const own = browserStore("a", read);
  const following = browserStore("a", read, { followsWindows: true });
  const heard: string[] = [];
  const stop = own.subscribe(() => heard.push(`own ${own.get()}`));
  following.subscribe(() => heard.push(`following ${following.get()}`));
  own.set(2); // the same window hears no storage event of its own
  p.elsewhere("a", 3);
  p.elsewhere("b", 9);
  p.elsewhere("a", null);
  stop();
  own.set(4);
  assert.deepEqual(heard, ["own 2", "following 3", "following 0"]);
  assert.deepEqual([own.get(), following.get(), p.read("a")], [4, 0, 4]);
});

test("a collapse before the other window's storage event preserves the owner's privacy and style", async () => {
  const p = page();
  const settings = await open("stripPrefs");
  const strip = await open("stripPrefs");
  settings.setStripPrefs({ privacy: true, style: "hud" });
  strip.setStripPrefs({ manual: "collapsed" });
  assert.deepEqual(p.read(STRIP), { ...STRIP_DEFAULTS, privacy: true, style: "hud", manual: "collapsed" });
});
