// The approval and sandbox settings a Codex thread keeps. Everything here is read from Codex and must be recognized
// in full: a field, value or profile this file doesn't know is never described, assumed safe or confirmed.
import { win32 } from "node:path";
import { z } from "zod";
import type { NativeRetained } from "../api-types.ts";

const path = z.string().refine((p) => win32.isAbsolute(p));
const reported = z.object({
  approvalPolicy: z.enum(["untrusted", "on-request", "never"]),
  approvalsReviewer: z.enum(["user", "auto_review", "guardian_subagent"]),
  sandbox: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("readOnly"), networkAccess: z.boolean() }),
    z.strictObject({
      type: z.literal("workspaceWrite"),
      writableRoots: z.array(path),
      networkAccess: z.boolean(),
      excludeTmpdirEnvVar: z.boolean(),
      excludeSlashTmp: z.boolean(),
    }),
    z.strictObject({ type: z.literal("dangerFullAccess") }),
  ]),
  // Only Codex's own profiles. The sandbox above is a summary and may leave out what a custom profile allows.
  activePermissionProfile: z.strictObject({ id: z.enum([":read-only", ":workspace", ":danger-full-access"]), extends: z.null() }).nullable(),
});
export type CodexPermissions = z.infer<typeof reported>;
const profileOf = { readOnly: ":read-only", workspaceWrite: ":workspace", dangerFullAccess: ":danger-full-access" } as const;

/** What `thread/start` reported, or undefined when any part of it isn't recognized. */
export function codexPermissions(started: unknown): CodexPermissions | undefined {
  const { data } = reported.safeParse(started);
  if (!data || (data.activePermissionProfile && data.activePermissionProfile.id !== profileOf[data.sandbox.type])) return;
  return data;
}
export const permissionKey = (p: CodexPermissions) => JSON.stringify([p.approvalPolicy, p.approvalsReviewer, p.sandbox, p.activePermissionProfile]);

export function permissionRows({ approvalPolicy, approvalsReviewer, sandbox, activePermissionProfile }: CodexPermissions): NativeRetained[] {
  const caution = (when: boolean) => when && { caution: true as const };
  const approvals = {
    untrusted: "Codex asks before commands it doesn't trust",
    "on-request": "Codex asks when it needs more access",
    never: "Codex never asks",
  };
  const files = {
    readOnly: "Read only",
    workspaceWrite: "Can change files in the project",
    dangerFullAccess: "Full access to this computer, with no sandbox",
  };
  const rows: NativeRetained[] = [
    { label: "Approvals", value: `${approvals[approvalPolicy]} (${approvalPolicy})`, ...caution(approvalPolicy === "never") },
    {
      label: "Approved by",
      value: approvalsReviewer === "user" ? "You (user)" : `An automatic Codex reviewer, not you (${approvalsReviewer})`,
      ...caution(approvalsReviewer !== "user"),
    },
    { label: "Files", value: `${files[sandbox.type]} (${sandbox.type})`, ...caution(sandbox.type === "dangerFullAccess") },
  ];
  if (sandbox.type === "workspaceWrite") {
    for (const root of sandbox.writableRoots) rows.push({ label: "Can also change", value: root, caution: true });
    const temporary = [!sandbox.excludeTmpdirEnvVar && "your TEMP folder", !sandbox.excludeSlashTmp && "/tmp"].filter(Boolean);
    rows.push({ label: "Temporary files", value: temporary.length ? "Can change files in " + temporary.join(" and ") : "Read only" });
  }
  const network = sandbox.type === "dangerFullAccess" || sandbox.networkAccess;
  rows.push({ label: "Network", value: network ? "Allowed" : "Off", ...caution(network) });
  if (activePermissionProfile) rows.push({ label: "Profile", value: activePermissionProfile.id });
  return rows;
}

const managed = z.strictObject({
  type: z.literal("managed"),
  network: z.enum(["restricted", "enabled"]),
  file_system: z.strictObject({
    type: z.literal("restricted"),
    entries: z.array(
      z.strictObject({
        path: z.discriminatedUnion("type", [
          z.strictObject({ type: z.literal("path"), path }),
          z.strictObject({ type: z.literal("special"), value: z.strictObject({ kind: z.enum(["root", "slash_tmp", "tmpdir"]) }) }),
        ]),
        access: z.enum(["read", "write"]),
        missing_path_behavior: z.literal("skip").optional(),
      }),
    ),
  }),
});
const snapshot = z.object({
  approval_policy: z.string(),
  approvals_reviewer: z.string(),
  active_permission_profile: z.strictObject({ id: z.string() }).nullish(),
  permission_profile: z.union([z.strictObject({ type: z.literal("disabled") }), managed]),
});
const folder = (p: string) => win32.normalize(p).replace(/\\+$/, "").toLowerCase();

/** Whether the settings Codex wrote for the thread are the ones it reported. Every part must be recognized. Read-only
 * exceptions inside a writable folder, such as .git, are not compared: `thread/start` doesn't report them. */
export function savedAsReported(saved: unknown, kept: CodexPermissions, root: string): boolean {
  const { data } = snapshot.safeParse(saved);
  if (
    !data ||
    data.approval_policy !== kept.approvalPolicy ||
    data.approvals_reviewer !== kept.approvalsReviewer ||
    (data.active_permission_profile?.id ?? null) !== (kept.activePermissionProfile?.id ?? null)
  )
    return false;
  const { sandbox } = kept;
  const profile = data.permission_profile;
  if (profile.type === "disabled" || sandbox.type === "dangerFullAccess") return profile.type === "disabled" && sandbox.type === "dangerFullAccess";
  if (profile.network !== (sandbox.networkAccess ? "enabled" : "restricted")) return false;
  const expected = new Set<string>();
  if (sandbox.type === "workspaceWrite") {
    for (const p of [root, ...sandbox.writableRoots]) expected.add(folder(p));
    if (!sandbox.excludeSlashTmp) expected.add("special:slash_tmp");
    if (!sandbox.excludeTmpdirEnvVar) expected.add("special:tmpdir");
  }
  const { entries } = profile.file_system;
  const written = new Set(entries.filter((e) => e.access === "write").map(({ path: p }) => (p.type === "path" ? folder(p.path) : "special:" + p.value.kind)));
  return entries.length > 0 && written.size === expected.size && [...written].every((p) => expected.has(p));
}
