import { WORKSTREAM_NAME_LIMIT } from "./api-types.ts";
// Frozen schema-32 key and reservation rules. Future normalization changes
// require a new migration and versioned functions. Keep the initial engine
// path and historical seed identical, including the W1 limit at this version.
const NAME_LIMIT_V1: 80 = WORKSTREAM_NAME_LIMIT;
export function initiativeKey(value: unknown): string | null {
  if (typeof value !== "string" || value.length > NAME_LIMIT_V1 || /[\p{Cs}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return null;
  // Compatibility normalization followed by case expansion also compares
  // German sharp s with SS. Retain the exact approved spelling for display.
  const key = value.normalize("NFKC").trim().replace(/\s+/gu, " ").toUpperCase().toLowerCase().normalize("NFC");
  return key || null;
}
