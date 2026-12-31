// Grok Build's entry for the shared release list and review recorder.
import { listGrokModels } from "./grok-models.ts";
import { measureGrokRelease } from "./grok-installed.ts";
import { releaseId, releaseProfile, releaseSchema, releaseSubject, reviewMaxAge, trialPrompt, trialProtocol } from "./grok-native-policy.ts";
import type { NativePolicy } from "./native-policy.ts";

export const grokPolicy: NativePolicy = Object.freeze({
  name: "Grok Build",
  provider: "grok",
  integration: "grok-acp",
  catalog: "native-releases.json",
  catalogSchema: "native-releases/1",
  protocol: trialProtocol,
  // The supervised exchange succeeded on 22 December 2026, and on 23 December the owner directed that
  // owner conversations, coding and collaboration be completed. Being listed here grants nothing by
  // itself: each release still needs its own reviewed record for that session type, a desktop selection
  // and fresh consent.
  conversations: Object.freeze(["owner", "coding", "collaboration", "team"] as const),
  trialPrompt,
  externalLoad: true,
  release: releaseSchema,
  id: releaseId,
  subject: releaseSubject,
  profile: releaseProfile,
  maxAge: reviewMaxAge,
  listModels: listGrokModels,
  measure: measureGrokRelease,
});
