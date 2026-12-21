// Trusted execution adapters only. A review is an already authorized single
// operation. Neither a profile, quota report nor the Registry grants permission.
import type { Billing, BillingProof } from "./billing.ts";
import { profileQuery, type ExecutionProfileDescriptor } from "./execution-profile.ts";
import type { Registry } from "./registry/registry.ts";
import { randomUUID } from "node:crypto";

export interface ReviewTarget {
  readonly operation: string;
  readonly revision: string;
  readonly generation: string;
  readonly account: string;
  readonly session: string;
  readonly model: string;
  readonly profile: ExecutionProfileDescriptor;
}

export interface ReviewObservation {
  // An opaque generation identifies the actual process and login, not its display name.
  generation: string;
  target: ReviewTarget;
  challenge: string;
  observedAt: number;
  expires: number;
  activeSubscription: boolean;
  firstParty: boolean;
  extraUsage: boolean;
  apiKey: boolean;
  alternateProvider: boolean;
  gateway: boolean;
  // Must cover the requested work, including the selected model.
  sufficient: boolean;
  // Supplied by the actual execution adapter, never synthesized from quota windows.
  proof: BillingProof;
}

export interface ReviewRoute {
  // A queue without an execution-time callback cannot implement this interface.
  inspect(challenge: string): Promise<ReviewObservation | undefined>;
  current(): string | undefined;
  // Synchronous handoff on that very generation. No second queue or retries.
  submitNow(generation: string): true;
}

const freshFor = 60_000;
function sameTarget(a: ReviewTarget, b: ReviewTarget) {
  return (
    a.operation === b.operation &&
    a.revision === b.revision &&
    a.generation === b.generation &&
    a.account === b.account &&
    a.session === b.session &&
    a.model === b.model &&
    profileQuery(a.profile, "billing").subject === profileQuery(b.profile, "billing").subject
  );
}

// The diagnostic can report partial evidence. Only dispatchAtExecution may
// act, and it additionally requires a live binding and authorization.
export function subscriptionGaps(fact: Partial<ReviewObservation>) {
  const missing: string[] = [];
  if (fact.activeSubscription !== true || fact.firstParty !== true) missing.push("subscription-unverified");
  if (fact.extraUsage !== false) missing.push("extra-usage-unverified");
  if (fact.apiKey !== false) missing.push("api-key-unverified");
  if (fact.gateway !== false || fact.alternateProvider !== false) missing.push("alternate-route-unverified");
  if (fact.sufficient !== true) missing.push("allowance-unverified");
  if (fact.proof?.source !== "subscription" || fact.proof.paidFallback !== false || Object.keys(fact.proof).length !== 2)
    missing.push("paid-fallback-unverified");
  return missing;
}

function reviewRefusal(target: ReviewTarget, fact: ReviewObservation | undefined, challenge: string, since: number, now: number) {
  if (!fact?.generation?.trim() || fact.generation !== target.generation || fact.challenge !== challenge || !sameTarget(target, fact.target))
    return "unbound-review";
  if (
    !Number.isSafeInteger(fact.observedAt) ||
    !Number.isSafeInteger(fact.expires) ||
    fact.observedAt < since ||
    fact.observedAt > now ||
    now - since >= freshFor ||
    fact.expires <= now
  )
    return "stale-review";
  return subscriptionGaps(fact)[0];
}

// Queue only the returned function. No reusable pass or admission ticket leaves
// this boundary. A failed attempt also consumes this dispatch opportunity.
export function subscriptionReview(input: ReviewTarget, route: ReviewRoute, authorized: () => boolean, registry: Registry, billing: Billing) {
  const target = Object.freeze({ ...input, profile: Object.freeze({ ...input.profile }) });
  let spent = false;
  return async function dispatchAtExecution() {
    if (spent) return "review-consumed";
    spent = true;
    const challenge = randomUUID();
    const start = Date.now();
    const { profile } = target;
    function qualified() {
      return (["create", "message", "cancel", "cleanup", "billing", "automated-review"] as const).every((op) => {
        const query = profileQuery(profile, op);
        const result = registry.resolve(query);
        return (
          result.status === "resolved" &&
          result.value === true &&
          result.basis === "authoritative" &&
          !result.stale &&
          !result.expired &&
          result.seqs.length > 0 &&
          (op !== "automated-review" ||
            registry
              .history(query)
              .some((row) => result.seqs.includes(row.seq) && row.source.kind === "qualification" && row.source.id === "strict-review/1")) &&
          result.others.length === 0 &&
          !!result.at &&
          result.at <= Date.now()
        );
      });
    }
    let generation: string | undefined;
    try {
      if (
        ![
          target.operation,
          target.revision,
          target.session,
          target.account,
          target.model,
          profile.id,
          profile.provider,
          profile.build,
          profile.configuration,
          profile.destination,
          profile.installationIdentity,
          profile.installation,
          profile.executionEnvironment,
          profile.disclosure,
          profile.harness,
          profile.harnessVersion,
        ].every((x) => typeof x === "string" && x.trim())
      )
        return "unbound-review";
      if (authorized() !== true) return "review-unauthorized";
      generation = route.current();
      if (!generation?.trim() || generation !== target.generation) return "unbound-review";
      if (!qualified()) return "unqualified-review";
      const observation = await route.inspect(challenge);
      const check = () => {
        if (authorized() !== true) return "review-unauthorized";
        if (!qualified()) return "unqualified-review";
        if (route.current() !== generation || observation?.generation !== generation) return "review-identity-changed";
        return reviewRefusal(target, observation, challenge, start, Date.now());
      };
      const refusal = check();
      if (refusal || !observation || observation.proof.source !== "subscription") return refusal ?? "paid-fallback-unverified";
      if (billing.refuse(profile.provider, "task", observation.proof) !== undefined) return "billing-refused";
      const final = check();
      if (final) return final;
    } catch {
      return "review-unverifiable";
    }
    // A transport exception here has an unknown outcome. Never retry it.
    try {
      if (route.submitNow(generation) !== true) return "submission-unknown";
    } catch {
      return "submission-unknown";
    }
    return "submitted";
  };
}
