// Installed native clients the release list and the review recorder know.
import { grokPolicy } from "./grok-policy.ts";
import type { NativePolicy } from "./native-policy.ts";

export const nativePolicies: readonly NativePolicy[] = Object.freeze([grokPolicy]);
