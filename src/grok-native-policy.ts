// Configuration lists candidates only. The Registry qualifies individual
// operations. A desktop selection is a separate, revocable engine-local lease.
import { createHash } from "node:crypto";
import { z } from "zod";
import { profileQuery } from "./execution-profile.ts";
import { coreCapabilities } from "./execution-profile-types.ts";
import { nativeDescriptor } from "./native-session.ts";
import type { Registry } from "./registry/registry.ts";

export const installedDestination = "Grok Build · native account";
export const operations = [...coreCapabilities, "billing"] as const;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const localPath = z
  .string()
  .max(512)
  .regex(/^[A-Za-z]:\\[^:*?"<>|\r\n]+$/);
const principal = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const releaseInput = z.strictObject({
  installation: localPath,
  home: localPath,
  workspace: localPath,
  version: z
    .string()
    .regex(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/)
    .max(64),
  build: hash,
  model: z
    .string()
    .regex(/^grok-[a-z0-9]+(?:[.-][a-z0-9]+)*$/)
    .max(100)
    .refine((m) => m !== "grok-auto"),
  account: principal,
  tenant: principal,
  expires: z.number().int().positive(),
});
export const releaseSchema = releaseInput.extend({ file: hash, signIn: hash, directories: hash });
export type InstalledGrokSelection = Readonly<z.infer<typeof releaseSchema>>;
export const releaseCatalog = z.strictObject({ schema: z.literal("native-releases/1"), releases: z.array(releaseSchema).max(50) });
export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function releaseId(release: InstalledGrokSelection) {
  return fingerprint(["unified-grok-acp/1", releaseSchema.parse(release)]);
}
// A renewed or failed review replaces the evidence for the same subject.
// Its expiration belongs to the observation and the desktop selection.
export function releaseSubject(release: InstalledGrokSelection) {
  const { expires, ...binding } = releaseSchema.parse(release);
  return fingerprint(["unified-grok-acp/1", binding]);
}
export function releaseProfile(r: InstalledGrokSelection) {
  const identity = Object.freeze({
    account: r.account,
    tenant: r.tenant,
    signIn: r.signIn,
    workspace: r.workspace,
    model: r.model,
    build: r.build,
    installationIdentity: releaseSubject(r),
    configuration: "Windows x64 · private ACP · dedicated native login · owner text only",
    destination: installedDestination,
  });
  const base = Object.freeze({
    id: "grok-native",
    provider: "Grok Build",
    executionEnvironment: "Trusted Local",
    installation: r.installation,
    installationIdentity: identity.installationIdentity,
    configuration: identity.configuration,
    build: r.build,
    harness: "Unified Grok Build",
    harnessVersion: r.version,
    destination: installedDestination,
    disclosure:
      "This Grok Build installation runs as your Windows user. It can read files outside the workspace without asking, including credentials and Connector data. Hooks and helpers can write files. Owner messages go to the signed-in Grok account. This grants one session only.",
  });
  return { identity, base, descriptor: nativeDescriptor(base, identity, "grok", "grok-acp", "installed", true) };
}

export function releaseQualified(registry: Registry, r: InstalledGrokSelection) {
  if (r.expires <= Date.now()) return false;
  const { descriptor } = releaseProfile(r);
  try {
    return operations.every((op) => {
      const query = profileQuery(descriptor, op);
      const e = registry.resolve(query);
      return (
        e.status === "resolved" &&
        e.value === true &&
        e.basis === "authoritative" &&
        !e.stale &&
        !!e.at &&
        e.at <= Date.now() &&
        registry
          .history(query)
          .some((row) => e.seqs.includes(row.seq) && row.source.kind === "qualification" && row.source.id === "native-review/1" && row.validUntil === r.expires)
      );
    });
  } catch {
    return false;
  }
}
