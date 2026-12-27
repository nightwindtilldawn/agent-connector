// The DeepSeek Harness plugin against a fake Harness host, the engine's side
// of the shared folder, and the edit of cordis.patch.yml. Temporary folders
// only; the real ~/.dsh is never touched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "agent-connector-dshplugin-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.DSH_HOME = join(root, "dsh");
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none");

const { ClaudeChannel } = await import("../src/claude-channel.ts");
const { editPatch, block, installDshPlugin, removeDshPlugin, dshPluginInstalled, DSH_PLUGIN_SOURCE } = await import("../src/dsh-plugin-install.ts");
const plugin = await import(pathToFileURL(DSH_PLUGIN_SOURCE).href);

/** A Harness host with one root session and one subagent. */
function fakeHost() {
  const prompted: any[] = [];
  const handlers = new Map<string, (...args: any[]) => any>();
  const ctx = {
    agents: { list: () => [{ id: "session-1" }, { id: "session-sub", parent: "session-1" }] },
    get: (key: string) =>
      key === "sessionController"
        ? {
            prompt: async (req: any) => {
              prompted.push(req);
              return req.content[0].text === "no" ? { accepted: false, reason: "busy" } : { accepted: true };
            },
          }
        : undefined,
    on: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn),
  };
  return { ctx, prompted, handlers };
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test("a DeepSeek prompt still being submitted survives ordinary channel cleanup", async (t) => {
  const dir = join(root, "channel-b");
  const host = fakeHost();
  const waiting = Promise.withResolvers<{ accepted: boolean }>();
  host.ctx.get = () => ({ prompt: () => waiting.promise });
  let now = Date.now();
  const pluginHost = plugin.start(host.ctx, dir, { now: () => now, checkInMs: 60_000, promptPollMs: 60_000 });
  t.after(() => pluginHost.stop());
  const channel = new ClaudeChannel(dir);
  const left = channel.leave("session-1", "Long wait");
  assert.ok("id" in left);
  pluginHost.tick();
  now += 2 * 60 * 60_000;
  pluginHost.tick();
  channel.tidy(now);
  assert.equal(channel.read("session-1", left.id)?.state, "taken");
  waiting.resolve({ accepted: true });
  await settle();
  pluginHost.tick();
  assert.equal(channel.read("session-1", left.id)?.state, "started");
  assert.equal(channel.submitting("session-1", left.id, now), false);
});

test("a session checks in, takes words left for it once, and says when it ends", async () => {
  const dir = join(root, "channel-a");
  const host = fakeHost();
  const p = plugin.start(host.ctx, dir, { checkInMs: 60_000, promptPollMs: 60_000 });
  const channel = new ClaudeChannel(dir);
  assert.deepEqual([...channel.reachable()], ["session-1"]); // the subagent is not a session to talk to

  const left = channel.leave("session-1", "  what's in this folder?  ");
  assert.ok("id" in left);
  p.tick();
  await settle();
  p.tick(); // taken already: never submitted twice
  await settle();
  assert.equal(host.prompted.length, 1);
  assert.deepEqual(host.prompted[0].content, [{ type: "text", text: "what's in this folder?" }]);
  assert.equal(host.prompted[0].mode, "queue");
  assert.equal(host.prompted[0].sessionId, "session-1");
  assert.equal(channel.status("session-1", left.id)!.state, "started");
  const receipt = (id: string) => JSON.parse(readFileSync(join(dir, "prompts", "session-1", id + ".json"), "utf8"));
  assert.equal(receipt(left.id).text, undefined);

  const no = channel.leave("session-1", "no") as { id: string };
  p.tick();
  await settle();
  assert.deepEqual(channel.status("session-1", no.id), { id: no.id, state: "refused", reason: "busy" });
  assert.equal(receipt(no.id).text, undefined);

  p.stop();
  assert.equal(channel.reachable().size, 0);
  const gone = channel.leave("session-1", "hi");
  assert.match("error" in gone ? gone.error : "", /isn't reachable/);
});

test("cordis.patch.yml: added to nothing, to [] and to a list; taken out the same way", () => {
  const b = block("C:\\data\\p.mjs", "C:\\data\\ch");
  assert.match(b, /name: "C:\\\\data\\\\p.mjs"/);
  assert.equal(editPatch(null, b), b);
  assert.equal(editPatch(b, null), null); // it held only our row: the file goes
  assert.equal(editPatch("[]\n", b), b);
  const theirs = "- insert:\n    - id: someone-else\n      name: x.mjs\n";
  const both = editPatch(theirs, b)!;
  assert.equal(both, theirs + b);
  assert.equal(editPatch(both, b), both); // already there
  assert.equal(editPatch(both, null), theirs);
  assert.equal(editPatch("# just a note\n" + b, null), "# just a note\n[]\n"); // never an empty list file
  assert.throws(() => editPatch("plugins: {}\n", b), /by hand/);
  assert.throws(() => editPatch("- id: agent-connector-plugin-old\n", b), /by hand/);
});

test("install and remove against a Harness folder", () => {
  assert.throws(() => installDshPlugin(), /install and open the Harness/);
  mkdirSync(join(root, "dsh"), { recursive: true });
  installDshPlugin();
  assert.ok(dshPluginInstalled());
  const text = readFileSync(join(root, "dsh", "cordis.patch.yml"), "utf8");
  const file = JSON.parse(/name: (".*")/.exec(text)![1]);
  assert.ok(existsSync(file));
  // The copy has LF line ends whatever the checkout has, so its version names the code.
  assert.equal(readFileSync(file, "utf8"), readFileSync(DSH_PLUGIN_SOURCE, "utf8").replace(/\r\n/g, "\n"));
  removeDshPlugin();
  assert.ok(!existsSync(join(root, "dsh", "cordis.patch.yml")));
  assert.ok(!existsSync(file));
  writeFileSync(join(root, "dsh", "cordis.patch.yml"), "[]\n");
  removeDshPlugin(); // nothing of ours: left alone
  assert.equal(readFileSync(join(root, "dsh", "cordis.patch.yml"), "utf8"), "[]\n");
});
