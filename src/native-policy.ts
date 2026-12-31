// What one installed native client contributes to the shared release list, review recorder and
// launcher. The shared parts name no provider.
import { createHash } from "node:crypto";
import { z } from "zod";
import { profileQuery, type ExecutionProfileDescriptor } from "./execution-profile.ts";
import { coreCapabilities } from "./execution-profile-types.ts";
import type { NativeConversation, NativeIdentity } from "./native-session.ts";
import type { Registry } from "./registry/registry.ts";

export const operations = [...coreCapabilities, "billing"] as const;
// A conversation is not a single attempt and keeps no attempt record, so its review is not bound to
// the audit purge. It still expires, and every start still checks the installation, sign-in and billing.
export const conversationMaxAge = 30 * 86_400_000;
export const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const localPath = z
  .string()
  .max(512)
  .regex(/^[A-Za-z]:\\[^:*?"<>|\r\n]+$/);

export interface NativeRelease {
  installation: string;
  home: string;
  workspace: string;
  version: string;
  build: string;
  model: string;
  account: string;
  tenant: string;
  expires: number;
  file: string;
  signIn: string;
  directories: string;
}

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export interface NativePolicy {
  /** The client as the owner knows it. */
  name: string;
  /** The billing provider and the integration its sessions register. */
  provider: string;
  integration: string;
  /** The release list in the data folder, and its format. */
  catalog: string;
  catalogSchema: string;
  /** Changes when a review must be repeated for every installation. */
  protocol: string;
  /** Session types that may be reviewed and selected. */
  conversations: readonly NativeConversation[];
  /** The exact prompt of a single supervised attempt, for a client that offers one. */
  trialPrompt?: string;
  externalLoad?: boolean;
  release: z.ZodType<NativeRelease>;
  id(release: NativeRelease): string;
  /** The same installation, account and workspace across renewed reviews. */
  subject(release: NativeRelease): string;
  profile(
    release: NativeRelease,
    conversation?: NativeConversation,
  ): { identity: Readonly<NativeIdentity>; base: ExecutionProfileDescriptor; descriptor: ExecutionProfileDescriptor };
  maxAge(conversation?: NativeConversation): number;
  /** Explicit desktop query. A returned name never qualifies a release. */
  listModels?(release: NativeRelease, dataDir: string, mode: NativeConversation, current: () => boolean): Promise<string[]>;
  /** Identifies an installation. It starts nothing, reads no credential and writes no evidence. */
  measure(input: unknown, dataDir: string | undefined, maxAge: number): Promise<{ selection: NativeRelease; valid(): boolean }>;
}

export function selectionFor(policy: Pick<NativePolicy, "id" | "protocol">, release: NativeRelease, mode?: NativeConversation) {
  const id = policy.id(release);
  return mode ? fingerprint([policy.protocol, id, mode]) : id;
}

/** Whether a current reviewed record covers every operation this session type needs. */
export function qualified(policy: Pick<NativePolicy, "profile" | "maxAge">, registry: Registry, r: NativeRelease, conversation?: NativeConversation) {
  return !!reviewStamp(policy, registry, r, conversation);
}

// A load cannot substitute for fresh-start capability, or vice versa.
export function externalQuery(d: ExecutionProfileDescriptor) {
  return profileQuery({ ...d, configuration: d.configuration + " · external-load/1" }, "gracefulRecovery");
}

/** An owner opt-in must not follow a later requalification, even for an identical installation. */
export function reviewStamp(
  policy: Pick<NativePolicy, "profile" | "maxAge">,
  registry: Registry,
  r: NativeRelease,
  conversation?: NativeConversation,
  external = false,
) {
  if (r.expires <= Date.now()) return false;
  const { descriptor } = policy.profile(r, conversation);
  try {
    const required = conversation === "collaboration" || conversation === "team" ? [...operations, "collaboration" as const] : operations;
    const records: number[] = [];
    let reviewedAt: number | undefined;
    const queries = required.map((op) => profileQuery(descriptor, op));
    if (external) queries.push(externalQuery(descriptor));
    const valid = queries.every((query) => {
      const e = registry.resolve(query);
      if (e.status === "resolved") {
        if (external && reviewedAt !== undefined && reviewedAt !== e.at) return false;
        reviewedAt = e.at;
        records.push(...e.seqs);
      }
      return (
        e.status === "resolved" &&
        e.value === true &&
        e.basis === "authoritative" &&
        !e.stale &&
        !!e.at &&
        e.at <= Date.now() &&
        r.expires - e.at < policy.maxAge(conversation) &&
        registry
          .history(query)
          .some((row) => e.seqs.includes(row.seq) && row.source.kind === "qualification" && row.source.id === "native-review/1" && row.validUntil === r.expires)
      );
    });
    return valid ? records.join(",") : false;
  } catch {
    return false;
  }
}
