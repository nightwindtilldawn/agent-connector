// The refusal every Shared Working State decision gives (src/working-claims.ts and the modules it decides with).

/** A refusal: nothing it names was changed. `code` is the reason recorded with its event. */
export class ClaimError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
