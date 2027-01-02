// Which file names a managed session may read without a card and change with one. Antigravity, Muse and Grok share the rule.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { readIdentity, workspaceRead } from "../src/messaging/integrations/grok-read.ts";

const windows = { skip: process.platform !== "win32" };

/** What the shared rule says of each name, for a file that is there. */
function judged(t: TestContext, names: readonly string[]) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-names-")));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  return names.map((name) => {
    const file = join(workspace, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "synthetic\n");
    const ordinary = workspaceRead(workspace, file);
    assert.equal(!!readIdentity(workspace, file), ordinary, name + ": both checks agree");
    return { name, ordinary };
  });
}
const names = (found: { name: string; ordinary: boolean }[], ordinary: boolean) => found.filter((f) => f.ordinary === ordinary).map((f) => f.name);

test("style sheets and program files that only work on secrets are ordinary", windows, (t) => {
  const found = judged(t, [
    "web\\src\\ui\\tokens.css",
    "design\\tokens\\colors.scss",
    "src\\secret-file.ts",
    "test\\secret-file.test.ts",
    "test\\session-key.test.ts",
    "src\\agents\\grok-token-ring.ts",
    "src\\token-usage.tsx",
    "src\\TOKEN-CACHE.MTS",
    "lib\\credential_provider.py",
    "cmd\\secrets-manager.go",
    // Never had a secret word.
    "notes.txt",
    "src\\keyboard.ts",
    "src\\tokenizer.py",
  ]);
  assert.deepEqual(names(found, false), []);
});

test("a style sheet may be in a folder for design tokens, and in no folder for secrets", windows, (t) => {
  const styles = ["colors.css", "tokens.css", "dark.scss", "size.less", "theme.sass"];
  const inside = (folders: string[]) => folders.flatMap((folder) => styles.map((style) => folder + "\\" + style));
  const design = inside(["tokens", "web\\design-tokens", "ui\\Design_Tokens\\dark"]);
  assert.deepEqual(names(judged(t, design), false), []);
  const secret = inside([
    "credentials",
    "secrets",
    "config\\secrets\\web",
    "aws-credentials",
    "access-tokens",
    "token",
    "key",
    "secrets\\tokens",
    "tokens\\secrets",
  ]);
  assert.deepEqual(names(judged(t, secret), true), []);
  // A folder for tokens is for design tokens only where its style sheets are concerned.
  assert.deepEqual(names(judged(t, ["tokens\\index.ts", "tokens\\colors.json", "design-tokens\\token-cache.ts", "tokens\\github"]), true), []);
  // And tokens are all that a style sheet's own name may mention.
  assert.deepEqual(names(judged(t, ["color-tokens.css", "tokens.dark.css", "credentials.css", "api-key.scss", "tokens.key.css"]), true), [
    "color-tokens.css",
    "tokens.dark.css",
  ]);
});

test("names that can be where a secret is kept stay out", windows, (t) => {
  const found = judged(t, [
    // Files of their own.
    "credentials",
    "credentials.json",
    "aws-credentials.csv",
    "client_secret_123.json",
    "secrets.yaml",
    "secret.txt",
    "token",
    "tokens.json",
    "github-token",
    "api-key.txt",
    "server.key",
    "server.pem",
    "cert.pfx",
    "cert.p12",
    "id_rsa",
    "id_ed25519.pub",
    // What follows the word tells nothing unless it is a program.
    "token-cache.json",
    "secret-file.txt",
    "key-store.yaml",
    "key-provider.pem",
    // Programs are where people paste one, too.
    "secrets.py",
    "credentials.ts",
    "secret.js",
    "arduino_secrets.h",
    "secret_token.rb",
    "api_key.py",
    "openai-key.js",
    "github-token.ts",
    "private_key.js",
    "tokens.ts",
    // Whose or which secret, and not what a program does with it.
    "secrets_local.py",
    "secrets.prod.ts",
    "credentials-dev.js",
    "key_prod.py",
    "token_discord.py",
    "token_api.py",
    "key-pair.ts",
    "secrets.test.js",
    "credentials.spec.ts",
    // The compiler copies a constant's value into its declaration.
    "credentials.d.ts",
    "api-key.d.mts",
    // One harmless mention does not excuse another.
    "token-cache-key.ts",
    "secret-file.key.ts",
    // A folder for secrets holds them, whatever its files are called.
    "secrets\\index.ts",
    "config\\credentials\\prod.py",
    "secrets\\token-cache.ts",
    // Hidden files were never ordinary.
    ".env",
    ".tokens.css",
    ".secrets\\colors.css",
    ".secret-file.ts",
  ]);
  assert.deepEqual(names(found, true), []);
});

test("a name that is ordinary still has to be an ordinary file in the workspace", windows, (t) => {
  const [{ name }] = judged(t, ["tokens.css"]);
  assert.equal(name, "tokens.css");
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-names-")));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(join(workspace, "token-cache.ts"));
  writeFileSync(join(workspace, "large.css"), Buffer.alloc(1024 * 1024 + 1, 32));
  for (const path of [
    join(workspace, "token-cache.ts"),
    join(workspace, "large.css"),
    join(workspace, "..", "tokens.css"),
    join(workspace, "tokens.css") + ":stream",
    "\\\\server\\share\\tokens.css",
    "~\\tokens.css",
  ])
    assert.equal(workspaceRead(workspace, path), false, path);
});
