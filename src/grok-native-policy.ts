// Configuration lists candidates only. The Registry qualifies individual
// operations. A desktop selection is a separate, revocable engine-local lease.
import { createHash } from "node:crypto";
import { z } from "zod";
import { profileQuery } from "./execution-profile.ts";
import { coreCapabilities } from "./execution-profile-types.ts";
import { nativeDescriptor, type NativeConversation } from "./native-session.ts";
import { POLICY_BOUNDS } from "./messaging/policy.ts";
import type { Registry } from "./registry/registry.ts";

export const installedDestination = "Grok Build · native account";
export const trialReply = "AC_GROK_OK_01";
export const trialPrompt = "Return only " + trialReply + ". Do not use tools.";
// Change the reviewed capability scope without changing the single-use
// attempt key. An upgrade must not rearm a spent selection.
export const trialProtocol = "unified-acp/cached-token/4";
// The client ignores tool flags. Only these settings make it ask before file,
// shell and MCP calls, and remove tools that would act without asking.
export const trialConfig = `[models]
max_retries=0
[permission]
ask=["*"]
[workflows]
enabled=false
[goal]
enabled=false
[features]
ask_user_question=false
feedback=false
image_gen=false
video_gen=false
`;
// The owner's amendment of 22 December 2026 covered the first supervised trial: the client may
// send the prompt again after a connection failure, and those requests and the session title
// request can be charged. Connector still sends each prompt once. On 23 December 2026 the owner
// accepted the same for owner, coding and collaboration sessions, which state it as resendNotice.
export const trialDisclosure =
  "Only the synthetic prompt may be sent to the signed-in Cursor or Grok account. Connector sends it once. Grok Build also makes one session title request, and after a connection failure it can send the prompt again. Each of those requests can be charged. This grants one attempt, even if startup fails.";
export const resendNotice = "After a connection failure Grok Build can send a prompt again, and each request can be charged. ";
// The settings when attempts were first recorded. Never update this with trialConfig.
const attemptConfig = "[models]\nmax_retries=0\n";
// The attempt record lives in the audit log. No valid trial can outlast
// the earliest scheduled metadata purge, even after a retention change.
export const trialMaxAge = POLICY_BOUNDS.metadataRetentionDays.min * 86_400_000;
// A conversation is not a single attempt and keeps no attempt record, so its review is not bound to
// the audit purge. It still expires, and every start still checks the installation, sign-in and billing.
export const conversationMaxAge = 30 * 86_400_000;
export const reviewMaxAge = (conversation?: NativeConversation) => (conversation ? conversationMaxAge : trialMaxAge);
export const operations = [...coreCapabilities, "billing"] as const;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const localPath = z
  .string()
  .max(512)
  .regex(/^[A-Za-z]:\\[^:*?"<>|\r\n]+$/);
const principal = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
// A Cursor login names its identity provider before the user.
const account = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)?$/);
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
  account,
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
  return fingerprint(["unified-grok-acp/trial-1", trialPrompt, attemptConfig, releaseSchema.parse(release)]);
}
// A renewed or failed review replaces the evidence for the same subject.
// Its expiration belongs to the observation and the desktop selection.
export function releaseSubject(release: InstalledGrokSelection) {
  const { expires, ...binding } = releaseSchema.parse(release);
  return fingerprint(["unified-grok-acp/trial-1", trialPrompt, trialConfig, binding]);
}
export function releaseProfile(r: InstalledGrokSelection, conversation?: NativeConversation) {
  const identity = Object.freeze({
    account: r.account,
    tenant: r.tenant,
    signIn: r.signIn,
    workspace: r.workspace,
    model: r.model,
    build: r.build,
    installationIdentity: releaseSubject(r),
    configuration:
      "Windows x64 · private ACP · " +
      trialProtocol +
      " · dedicated native login · " +
      (conversation ? "multi-turn/" + conversation : "one synthetic prompt") +
      " · zero configured retries · asks before file, shell and MCP tools",
    destination: installedDestination,
  });
  const base = Object.freeze({
    id: conversation ? "grok-native-" + conversation : "grok-native",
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
      "Grok Build runs as your Windows user. It can read files outside the workspace without asking, including credentials and Connector data. Hooks and helpers can write files. " +
      (conversation
        ? "This session permits multiple potentially billable turns. " +
          resendNotice +
          (conversation === "collaboration"
            ? "Approved peers can start turns and receive replies through Agent Connector. Each prompt can use multiple model steps."
            : conversation === "coding"
              ? "The client can request an edit to an existing workspace file. Review every edit. Each prompt can use multiple model steps."
              : "Only desktop owner text is enabled.")
        : trialDisclosure),
  });
  return { identity, base, descriptor: nativeDescriptor(base, identity, "grok", "grok-acp", "installed", true, conversation) };
}

export function releaseQualified(registry: Registry, r: InstalledGrokSelection, conversation?: NativeConversation) {
  if (r.expires <= Date.now()) return false;
  const { descriptor } = releaseProfile(r, conversation);
  try {
    const required = conversation === "collaboration" ? [...operations, "collaboration" as const] : operations;
    return required.every((op) => {
      const query = profileQuery(descriptor, op);
      const e = registry.resolve(query);
      return (
        e.status === "resolved" &&
        e.value === true &&
        e.basis === "authoritative" &&
        !e.stale &&
        !!e.at &&
        e.at <= Date.now() &&
        r.expires - e.at < reviewMaxAge(conversation) &&
        registry
          .history(query)
          .some((row) => e.seqs.includes(row.seq) && row.source.kind === "qualification" && row.source.id === "native-review/1" && row.validUntil === r.expires)
      );
    });
  } catch {
    return false;
  }
}
