// The refusal every Shared Working State decision gives (src/working-claims.ts and the modules it decides with).

/** A refusal: nothing it names was changed. `code` is the reason recorded with its event. */
export class ClaimError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * For a role the owner gave while nobody held it, as they were shown it (`WorkClaims.designate`, `also`). Asked inside
 * that transaction with who the new designation would end: whoever got the role meanwhile keeps it, with everything
 * that stands on it.
 */
export function onlyVacant(replaced: readonly string[]): void {
  if (replaced.length) throw new ClaimError("stale", "Another session got this role after you opened this. Nothing changed. Review it again.");
}
