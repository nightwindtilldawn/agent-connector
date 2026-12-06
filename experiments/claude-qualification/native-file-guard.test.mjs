import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { validateNativeFile } from "./native-file-guard.mjs";

test("native Read and Edit accept only their exact generated files and arguments", () => {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(temp, "ac-engine-read-"));
  const workspace = join(root, "workspace");
  try {
    mkdirSync(workspace);
    for (const name of ["README.md", "dispatcher.mjs", "retry-rules.json"]) writeFileSync(join(workspace, name), "[]");
    const read = (file_path, fields = {}) => validateNativeFile(workspace, "Read", { file_path, ...fields });
    const edit = (file_path, fields = {}) => validateNativeFile(workspace, "Edit", { file_path, old_string: "[]", new_string: "[1]", ...fields });
    assert.equal(read("README.md"), "README.md");
    assert.equal(read(join(workspace,"dispatcher.mjs")), "dispatcher.mjs");
    assert.equal(edit(join(workspace,"retry-rules.json")), "retry-rules.json");
    assert.equal(edit("README.md"), null);
    for (const path of ["../dispatcher.mjs", "./dispatcher.mjs", "dispatcher.mjs:Zone.Identifier", "README.md.", "work*/README.md", join(root,"README.md")])
      assert.equal(read(path), null);
    assert.equal(read("README.md", { workspace: root }), null);
    assert.equal(read("README.md", { pages: "1" }), null);
    assert.equal(read("README.md", { limit: -1 }), null);
    assert.equal(read("README.md", { limit: 3 }), "README.md");
    assert.equal(edit("retry-rules.json", { old_string: "" }), null);
    assert.equal(edit("retry-rules.json", { replace_all: "false" }), null);
    assert.equal(validateNativeFile(workspace, "Write", { file_path: "retry-rules.json" }), null);
    linkSync(join(workspace, "dispatcher.mjs"), join(root, "hardlink"));
    assert.equal(read("dispatcher.mjs"), null);
    const nested = join(workspace, "ac-engine-read-nested", "workspace");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "README.md"), "generated");
    assert.equal(validateNativeFile(nested, "Read", { file_path: "README.md" }), null);
  } finally {
    assert.equal(realpathSync.native(root), root);
    assert.equal(dirname(root), temp);
    rmSync(root, { recursive: true, force: true });
  }
});
