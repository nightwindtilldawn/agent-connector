import { createHash } from "node:crypto";
import { Billing } from "./billing.ts";
import type { Db } from "./db.ts";
import { profileQuery } from "./execution-profile.ts";
import { coreCapabilities } from "./execution-profile-types.ts";
import { POLICY_BOUNDS } from "./messaging/policy.ts";
import { Registry } from "./registry/registry.ts";
import type { ReviewTarget } from "./review-preflight.ts";

// Internal adapter protocol only. Never accept these observations from an owner,
// a prompt, the plugin queue or a different process.
export interface PracticalTarget extends ReviewTarget {
  readonly expires: number;
  readonly contentDigest: string;
}
export interface CurrentSubscription {
  account: string;
  session: string;
  model: string;
  generation: string;
  firstParty: boolean;
  active: boolean;
  extraUsage: boolean;
  fast: boolean;
  alternateRoute: boolean;
  quota: "available" | "exhausted" | "unknown";
  until: number;
}
export type ReviewOutcome = { state: "complete"; text: string } | { state: "paused" | "incomplete" | "blocked"; reason: string };

export interface DedicatedReviewer {
  inspect(): Promise<CurrentSubscription | undefined>;
  current(): boolean;
  // Must submit synchronously. No deferred queue, automatic retry or fallback.
  sendOnce(content: string, current: () => boolean): Promise<ReviewOutcome>;
  close(): Promise<boolean>;
}

export const reviewDigest = (text: string) => createHash("sha256").update(text).digest("hex");
const blocked = (reason: string): ReviewOutcome => ({ state: "blocked", reason });
export function practicalDecision(target: PracticalTarget, info?: CurrentSubscription) {
  if (!info || info.session !== target.session || info.account !== target.account || info.generation !== target.generation || info.model !== target.model)
    return blocked("identity");
  if (info.firstParty !== true || info.active !== true || info.extraUsage !== false || info.fast !== false || info.alternateRoute !== false)
    return blocked("funding");
  if (!Number.isSafeInteger(info.until) || info.until <= Date.now()) return blocked("stale");
  if (info.quota === "exhausted") return { state: "paused", reason: "quota" } as const;
  if (info.quota !== "available") return blocked("quota-unknown");
}

// The trusted caller supplies an immutable grant, pinned to this review and
// content. Run at the execution boundary, never when adding work to a queue.
export async function executePracticalReview(
  db: Db,
  input: PracticalTarget,
  content: string,
  authorized: (request: PracticalTarget) => boolean,
  open: (request: PracticalTarget, valid: () => boolean) => Promise<DedicatedReviewer>,
): Promise<ReviewOutcome> {
  const target = Object.freeze({ ...input, profile: Object.freeze({ ...input.profile }) });
  const { profile } = target;
  const registry = new Registry(db);
  const valid = () => {
    try {
      return (
        Date.now() < target.expires &&
        authorized(target) === true &&
        ([...coreCapabilities, "billing", "automated-review"] as const).every((op) => {
          const query = profileQuery(profile, op);
          const e = registry.resolve(query);
          return (
            e.status === "resolved" &&
            e.value === true &&
            !e.stale &&
            !e.expired &&
            e.basis === "authoritative" &&
            e.others.length === 0 &&
            !!e.at &&
            e.at <= Date.now() &&
            registry
              .history(query)
              .some(
                (row) =>
                  e.seqs.includes(row.seq) &&
                  row.source.kind === "qualification" &&
                  row.source.id === "practical-review/1" &&
                  row.validUntil !== null &&
                  row.validUntil >= target.expires,
              )
          );
        })
      );
    } catch {
      return false;
    }
  };
  let reviewer: DedicatedReviewer | undefined;
  let outcome: ReviewOutcome = { state: "incomplete", reason: "interrupted" };
  try {
    if (
      ![
        target.operation,
        target.session,
        target.generation,
        target.revision,
        target.model,
        target.account,
        profile.provider,
        profile.build,
        profile.configuration,
      ].every((v) => typeof v === "string" && v.trim()) ||
      !content.trim() ||
      reviewDigest(content) !== target.contentDigest ||
      !Number.isSafeInteger(target.expires) ||
      target.expires - Date.now() >= POLICY_BOUNDS.metadataRetentionDays.min * 86400000 ||
      !valid()
    )
      return blocked("authorization-or-qualification");
    const retained = new Billing(db).reviewAttempt(profile.provider, reviewDigest(JSON.stringify([profile.provider, target.operation])));
    if (!retained) return blocked("billing-or-replay");
    const live = () => {
      try {
        return valid() && retained();
      } catch {
        return false;
      }
    };
    if (!live()) return blocked("withdrawn");
    reviewer = await open(target, live);
    const since = Date.now();
    const evidence = await reviewer.inspect();
    const current = () => live() && reviewer?.current() === true;
    const denied = practicalDecision(target, evidence);
    if (!current() || Date.now() < since || Date.now() - since >= 60000) outcome = blocked("changed");
    else if (denied) outcome = denied;
    else if (evidence && evidence.until > Date.now()) outcome = await reviewer.sendOnce(content, current);
    if (outcome.state === "complete" && (!live() || !outcome.text.trim())) outcome = { state: "incomplete", reason: "unverified-result" };
  } catch {
    outcome = { state: "incomplete", reason: "interrupted" };
  } finally {
    if (reviewer && !(await reviewer.close().catch(() => false))) outcome = { state: "incomplete", reason: "cleanup" };
  }
  return outcome;
}
