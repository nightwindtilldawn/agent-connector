import { test } from "node:test";
import assert from "node:assert/strict";
import { codexPermissions, permissionKey, permissionRows, savedAsReported } from "../src/agents/codex-permissions.ts";

const root = "C:\\work\\project";
const extra = "D:\\a long folder name\\" + "nested\\".repeat(20) + "last";
const base = { approvalPolicy: "on-request", approvalsReviewer: "user", activePermissionProfile: null };
const workspace = { type: "workspaceWrite", writableRoots: [] as string[], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
const kept = (sandbox: object, more: object = {}) => {
  const p = codexPermissions({ ...base, sandbox, ...more, model: "x", thread: {} });
  assert.ok(p);
  return p;
};
const special = (kind: string, access: string) => ({ path: { type: "special", value: { kind } }, access });
const at = (path: string, access: string) => ({ path: { type: "path", path }, access, ...(access === "read" && { missing_path_behavior: "skip" }) });
const saved = (entries: object[], network = "restricted", more: object = {}) => ({
  approval_policy: "on-request",
  approvals_reviewer: "user",
  permission_profile: { type: "managed", file_system: { type: "restricted", entries }, network },
  ...more,
});

test("Codex settings that aren't fully recognized are never described", () => {
  const readOnly = { type: "readOnly", networkAccess: false };
  for (const [sandbox, more] of [
    [undefined],
    [{ type: "unknown", networkAccess: "unspecified" }],
    [{ type: "externalSandbox", networkAccess: "restricted" }],
    [{ type: "readOnly" }],
    [{ type: "readOnly", networkAccess: "enabled" }],
    [{ ...readOnly, somethingNew: true }],
    [{ ...workspace, excludeSlashTmp: undefined }],
    [{ ...workspace, writableRoots: ["relative"] }],
    [readOnly, { approvalPolicy: { granular: { rules: true } } }],
    [readOnly, { approvalPolicy: "on-failure" }],
    [readOnly, { approvalsReviewer: undefined }],
    [readOnly, { approvalsReviewer: "someone" }],
    [readOnly, { activePermissionProfile: { id: "mine", extends: null } }],
    [readOnly, { activePermissionProfile: { id: ":workspace", extends: null } }],
    [readOnly, { activePermissionProfile: undefined }],
  ] as [object?, object?][])
    assert.equal(codexPermissions({ ...base, sandbox, ...more }), undefined, JSON.stringify([sandbox, more]));
});

test("every difference in access is shown, with each extra folder in full", () => {
  const variants = [
    workspace,
    { ...workspace, excludeSlashTmp: true },
    { ...workspace, excludeTmpdirEnvVar: true },
    { ...workspace, excludeSlashTmp: true, excludeTmpdirEnvVar: true },
    { ...workspace, networkAccess: true },
    { ...workspace, writableRoots: [extra] },
    { type: "readOnly", networkAccess: false },
    { type: "readOnly", networkAccess: true },
    { type: "dangerFullAccess" },
  ].map((s) => kept(s));
  assert.equal(new Set(variants.map((p) => JSON.stringify(permissionRows(p)))).size, variants.length);
  assert.equal(new Set(variants.map(permissionKey)).size, variants.length);
  const rows = permissionRows(kept({ ...workspace, writableRoots: [extra, "E:\\other"] }, { approvalsReviewer: "auto_review" }));
  assert.deepEqual(
    rows.filter((r) => r.label === "Can also change"),
    [extra, "E:\\other"].map((value) => ({ label: "Can also change", value, caution: true })),
  );
  assert.match(rows.find((r) => r.label === "Approved by")!.value, /not you/);
});

test("a saved thread is confirmed only when Codex wrote exactly what it reported", () => {
  const usual = [special("root", "read"), at(root, "write"), special("slash_tmp", "write"), special("tmpdir", "write"), at(root + "\\.git", "read")];
  const plain = kept(workspace);
  assert.ok(savedAsReported(saved(usual), plain, root));
  // Keep the profile ID identical on both sides, so the refusal depends on the inherited profile.
  const named = kept(workspace, { activePermissionProfile: { id: ":workspace", extends: null } });
  assert.ok(savedAsReported(saved(usual, "restricted", { active_permission_profile: { id: ":workspace" } }), named, root));
  assert.equal(savedAsReported(saved(usual, "restricted", { active_permission_profile: { id: ":workspace", extends: "other" } }), named, root), false);
  assert.ok(savedAsReported(saved([...usual, at(extra, "write"), at(extra, "write")]), kept({ ...workspace, writableRoots: [extra] }), root));
  assert.ok(savedAsReported(saved(usual, "enabled"), kept({ ...workspace, networkAccess: true }), root));
  const full = kept({ type: "dangerFullAccess" }, { activePermissionProfile: { id: ":danger-full-access", extends: null } });
  const off = { permission_profile: { type: "disabled" }, active_permission_profile: { id: ":danger-full-access" } };
  assert.ok(savedAsReported(saved([], "", off), full, root));
  for (const [what, settings] of Object.entries({
    "network on": saved(usual, "enabled"),
    "another writable folder": saved([...usual, at(extra, "write")]),
    "a missing writable folder": saved(usual.filter((e) => e.access === "read")),
    "whole disk writable": saved([...usual, special("root", "write")]),
    "unknown place": saved([...usual, special("somewhere", "write")]),
    "unknown access": saved([...usual, at(extra, "all")]),
    "unknown handling of a missing path": saved([...usual, { ...at(root + "\\.codex", "read"), missing_path_behavior: "unknown" }]),
    "a profile based on another": saved(usual, "restricted", { active_permission_profile: { id: ":workspace", extends: "other" } }),
    "no entries": saved([]),
    "unknown network": saved(usual, "some"),
    "no profile": saved([], "", { permission_profile: undefined }),
    "unknown profile": saved([], "", { permission_profile: { type: "unknown" } }),
    "no sandbox": saved([], "", { permission_profile: { type: "disabled" } }),
    "other reviewer": saved(usual, "restricted", { approvals_reviewer: "auto_review" }),
    "no reviewer": saved(usual, "restricted", { approvals_reviewer: undefined }),
    "other approvals": saved(usual, "restricted", { approval_policy: "never" }),
    "a named profile": saved(usual, "restricted", { active_permission_profile: { id: ":workspace" } }),
  }))
    assert.equal(savedAsReported(settings, plain, root), false, what);
  assert.equal(savedAsReported(saved(usual, "restricted", { active_permission_profile: { id: ":danger-full-access" } }), full, root), false);
});
