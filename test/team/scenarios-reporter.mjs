// A reporter for node:test that writes one line of JSON for each test that ran, for `npm run team:scenarios`
// (test/team/scenarios-run.ts). Plain JavaScript, and it loads nothing: Node's own test process imports it.
export default async function* reporter(source) {
  for await (const { type, data } of source) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    const { name, file, nesting, skip, todo, details } = data;
    const error = details?.error?.cause ?? details?.error;
    yield `${JSON.stringify({
      name,
      file,
      nesting,
      passed: type === "test:pass",
      // A test that was skipped or is still to do is reported as passed: what it says of itself is kept.
      skipped: skip !== undefined || todo !== undefined,
      ms: details?.duration_ms ?? null,
      ...(error && { error: String(error.message ?? error).slice(0, 600) }),
    })}\n`;
  }
}
