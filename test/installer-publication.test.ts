import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { config } from "../src/config.ts";
import { block, dshPatchPath, DSH_PLUGIN_SOURCE, installDshPlugin, pluginVersion, removeDshPlugin } from "../src/dsh-plugin-install.ts";
import { PLUGIN_DIR } from "../src/plugin-install.ts";
import { codexBlock, installRelay, removeRelay } from "../src/relay-install.ts";

function home(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "ac-stage-"));
  const previous = { dataDir: config.dataDir, dshHome: config.dshHome, codexHome: config.codexHome };
  config.dataDir = join(root, "data");
  config.dshHome = join(root, "harness");
  config.codexHome = join(root, "codex");
  fs.mkdirSync(config.dshHome);
  fs.mkdirSync(config.codexHome);
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    Object.assign(config, previous);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

// The real installer sees only disposable inputs. Inject the failure at the filesystem boundary.
function intercept(t: TestContext, method: string, wrap: (original: (...args: any[]) => any) => (...args: any[]) => any) {
  const methods = fs as unknown as Record<string, (...args: any[]) => any>;
  t.mock.method(methods, method, wrap(methods[method]));
  syncBuiltinESMExports();
}

function installed(t: TestContext) {
  home(t);
  const patch = dshPatchPath();
  const version = pluginVersion();
  const older = createHash("sha256").update("version A").digest("hex").slice(0, 12);
  const next = JSON.parse(/name: (".*")/.exec(block())![1]) as string;
  const previous = next.replace(version, older);
  const other = "- insert:\n    - id: unrelated\n      name: other.mjs\n";
  const original = other + block().replaceAll(version, older);
  fs.mkdirSync(dirname(previous), { recursive: true });
  fs.writeFileSync(previous, "version A");
  fs.writeFileSync(patch, original);
  return { patch, next, previous, other, original };
}

for (const phase of ["module write", "verification", "module rename", "patch write", "patch rename", "prune", "concurrent edit"]) {
  test(`DeepSeek installation survives interrupted ${phase} and converges on retry`, (t) => {
    const { patch, next, previous, other, original } = installed(t);
    const fail = () => {
      throw Error("interrupted");
    };
    intercept(t, "writeFileSync", (write) => (path, text, ...args) => {
      if (phase === "module write" && path.startsWith(next)) fail();
      if (phase === "patch write" && path.startsWith(patch)) fail();
      if (phase === "verification" && path.startsWith(next)) return write(path, "short", ...args);
      return write(path, text, ...args);
    });
    intercept(t, "renameSync", (rename) => (from, to) => {
      if ((phase === "module rename" && to === next) || (phase === "patch rename" && to === patch)) fail();
      rename(from, to);
      if (phase === "concurrent edit" && to === next) fs.writeFileSync(patch, "# newer\n" + original);
    });
    intercept(t, "rmSync", (remove) => (path, ...args) => {
      if (phase === "prune" && path === previous) fail();
      return remove(path, ...args);
    });
    assert.throws(() => installDshPlugin(), /interrupted|verif|changed/i);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const published = phase === "prune";
    const prefix = phase === "concurrent edit" ? "# newer\n" : "";
    assert.equal(fs.readFileSync(patch, "utf8"), prefix + (published ? other + block() : original));
    assert.equal(fs.readFileSync(previous, "utf8"), "version A");
    const source = fs.readFileSync(DSH_PLUGIN_SOURCE, "utf8").replaceAll("\r\n", "\n");
    if (published) assert.equal(fs.readFileSync(next, "utf8"), source);
    installDshPlugin();
    installDshPlugin();
    assert.equal(fs.readFileSync(patch, "utf8"), prefix + other + block());
    assert.equal(fs.readFileSync(next, "utf8"), source);
    assert.equal(fs.existsSync(previous), false);
    assert.deepEqual(fs.readdirSync(config.dshHome), ["cordis.patch.yml"]);
    assert.equal(fs.readdirSync(dirname(next)).length, 1);
    removeDshPlugin();
    assert.equal(fs.readFileSync(patch, "utf8"), prefix + other);
  });
}

test("DeepSeek preflights malformed and duplicate patches before modifying any installed module", (t) => {
  const { patch, next, previous, original } = installed(t);
  for (const malformed of ["bad: true\n", original + block(), original.split("# <<<")[0]]) {
    fs.writeFileSync(patch, malformed);
    assert.throws(() => installDshPlugin(), /by hand/);
    assert.equal(fs.readFileSync(previous, "utf8"), "version A");
    assert.equal(fs.existsSync(next), false);
    assert.equal(fs.readFileSync(patch, "utf8"), malformed);
  }
});

test("DeepSeek pruning leaves unrelated files and references to prior copies alone", (t) => {
  const { patch, previous, original } = installed(t);
  const custom = join(dirname(previous), "agent-connector-local.mjs");
  fs.writeFileSync(custom, "custom");
  const keep = original.replace("other.mjs", JSON.stringify(previous));
  fs.writeFileSync(patch, keep);
  installDshPlugin();
  assert.equal(fs.readFileSync(previous, "utf8"), "version A");
  assert.equal(fs.readFileSync(custom, "utf8"), "custom");
  removeDshPlugin();
  assert.equal(fs.readFileSync(previous, "utf8"), "version A");
  assert.equal(fs.readFileSync(custom, "utf8"), "custom");
});

function relay(t: TestContext) {
  const root = home(t);
  const claude = join(root, "fixture.mcp.json");
  const codex = join(config.codexHome, "config.toml");
  const original = join(PLUGIN_DIR, ".mcp.json");
  const redirect = (value: unknown) => (typeof value === "string" && value.startsWith(original) ? claude + value.slice(original.length) : value);
  for (const method of ["lstatSync", "readFileSync", "writeFileSync", "existsSync", "rmSync", "renameSync", "copyFileSync"]) {
    intercept(
      t,
      method,
      (fn) =>
        (...args) =>
          fn(...args.map(redirect)),
    );
  }
  return { claude, codex };
}

test("relay installation and removal both preflight Codex before mutating Claude", (t) => {
  const { claude, codex } = relay(t);
  const original = 'title = "preserve"\n';
  const malformed = original + codexBlock().split("# <<<")[0];
  fs.writeFileSync(codex, malformed);
  assert.throws(() => installRelay(), /end marker/);
  assert.ok(!fs.existsSync(claude));
  assert.ok(!fs.existsSync(codex + ".agent-connector-backup"));
  fs.writeFileSync(codex, original);
  assert.deepEqual(installRelay(), { claude: true, codex: true });
  const saved = fs.readFileSync(claude, "utf8");
  const installed = fs.readFileSync(codex, "utf8");
  assert.equal(fs.readFileSync(codex + ".agent-connector-backup", "utf8"), original);
  fs.writeFileSync(codex, malformed);
  assert.throws(() => removeRelay(), /end marker/);
  assert.equal(fs.readFileSync(claude, "utf8"), saved);
  fs.writeFileSync(codex, installed);
  assert.deepEqual(removeRelay(), { claude: false, codex: false });
  assert.equal(fs.readFileSync(codex, "utf8"), original);
});

test("the relay leaves invalid Codex TOML and unrelated Claude servers untouched", (t) => {
  const { claude, codex } = relay(t);
  const invalid = "title = [";
  fs.writeFileSync(codex, invalid);
  assert.throws(() => installRelay(), /TOML/);
  assert.ok(!fs.existsSync(claude));
  assert.equal(fs.readFileSync(codex, "utf8"), invalid);
  const unrelated = JSON.stringify({ mcpServers: { other: {} } });
  fs.writeFileSync(claude, unrelated);
  fs.writeFileSync(codex, codexBlock());
  for (const update of [installRelay, removeRelay]) {
    assert.throws(() => update(), /Claude/);
    assert.equal(fs.readFileSync(claude, "utf8"), unrelated);
    assert.equal(fs.readFileSync(codex, "utf8"), codexBlock());
  }
});

test("relay preflight leaves hard-linked settings intact on install and removal", (t) => {
  const { claude, codex } = relay(t);
  const shared = join(config.codexHome, "shared.toml");
  fs.writeFileSync(shared, codexBlock());
  fs.linkSync(shared, codex);
  for (const update of [installRelay, removeRelay]) {
    assert.throws(() => update(), /linked file/);
    assert.equal(fs.statSync(shared).nlink, 2);
    assert.equal(fs.readFileSync(codex, "utf8"), codexBlock());
    assert.ok(!fs.existsSync(claude));
    assert.ok(!fs.existsSync(codex + ".agent-connector-backup"));
  }
});

test("a dangling symbolic link is never treated as an absent relay file", (t) => {
  const { codex, claude } = relay(t);
  // Creating file symlinks requires a Windows privilege. Model the directory entry, with no readable target.
  intercept(t, "lstatSync", (stat) => (path, ...args) => {
    if (path === codex) return { isSymbolicLink: () => true, isFile: () => false, nlink: 1 };
    return stat(path, ...args);
  });
  assert.throws(() => installRelay(), /linked file/);
  assert.ok(!fs.existsSync(claude));
  assert.ok(!fs.existsSync(codex));
});

test("a hard link added while staging stops patch publication and pruning", (t) => {
  const { patch, previous, original } = installed(t);
  const shared = join(config.dshHome, "shared.yml");
  intercept(t, "writeFileSync", (write) => (path, ...args) => {
    write(path, ...args);
    if (path.startsWith(patch + ".")) fs.linkSync(patch, shared);
  });
  assert.throws(() => installDshPlugin(), /linked file/);
  assert.equal(fs.statSync(shared).nlink, 2);
  assert.equal(fs.readFileSync(patch, "utf8"), original);
  assert.equal(fs.readFileSync(previous, "utf8"), "version A");
  assert.deepEqual(fs.readdirSync(config.dshHome).sort(), ["cordis.patch.yml", "shared.yml"]);
});

test("relay reports partial publication and retries without replacing the original backup", (t) => {
  const { claude, codex } = relay(t);
  const original = 'title = "preserve"\n';
  fs.writeFileSync(codex, original);
  let fail = true;
  intercept(t, "renameSync", (rename) => (from, to) => {
    if (fail && to === codex) throw Error("interrupted");
    rename(from, to);
  });
  assert.throws(() => installRelay(), /Claude.*Codex/);
  assert.ok(fs.existsSync(claude));
  assert.equal(fs.readFileSync(codex, "utf8"), original);
  fail = false;
  assert.deepEqual(installRelay(), { claude: true, codex: true });
  assert.equal(fs.readFileSync(codex + ".agent-connector-backup", "utf8"), original);
});
