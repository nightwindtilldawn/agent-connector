// Team: the files whose change always needs the owner (docs/adr/0007-team-coordination-loop.md, "Assignment and
// completion"; docs/team.md). One small list, in one place, read by the change assessment (src/team-work.ts): a turn
// that changed a file matching any line here, or deleted any file, marks its task as needing the owner, and no
// review completes it.
//
// The list is about a path, never a file's contents: Agent Connector doesn't read what a turn wrote. It matches whole
// words of a path's parts, so `src/auth/keys.ts` and `src/agentAccess.ts` match and `src/author.ts` and
// `docs/accessibility.md` don't. It errs toward the owner, who confirms with one click. It is not a security
// boundary: a repository's own review and branch rules decide what merges.

/** What a sensitive path concerns. */
export const SENSITIVE_CONCERNS = ["migrations", "billing", "authorization", "release"] as const;
export type SensitiveConcern = (typeof SENSITIVE_CONCERNS)[number];

/** A path that has one of these whole words: between slashes, dots, or the joins of camelCase, kebab-case and snake_case. */
const words = (...any: string[]) => new RegExp(`(^|[/.-])(${any.join("|")})(?=$|[/.-])`);

/** Each concern's patterns, matched against a path as `normalized` writes it. */
export const SENSITIVE_PATHS: ReadonlyArray<{ concern: SensitiveConcern; pattern: RegExp }> = [
  // Schema and data migrations.
  { concern: "migrations", pattern: words("migrations?", "migrate", "schemas?") },
  { concern: "migrations", pattern: /\.sql$/ },
  // Money: billing, payment, prices, quotas and subscriptions.
  { concern: "billing", pattern: words("billing", "payments?", "invoices?", "pricing", "prices?", "subscriptions?", "quotas?") },
  // Who may do what: sign-in, identity, access, permissions, keys and secrets. A stylesheet's tokens are colours.
  {
    concern: "authorization",
    pattern: words(
      "o?auth[nz]?",
      "authenticat(e|ion|or)",
      "authoriz(e|ation|er)",
      "permissions?",
      "access",
      "grants?",
      "credentials?",
      "secrets?",
      "passwords?",
    ),
  },
  { concern: "authorization", pattern: words("signers?", "polic(y|ies)", "principals?", "trust", "consent", "login", "sign-in", "codeowners", "npmrc", "env") },
  { concern: "authorization", pattern: /(^|[/.-])tokens?(?=[/.-])(?!.*\.css$)/ },
  // Key files, by their usual names.
  { concern: "authorization", pattern: /\.(pem|key|pfx|p12)$/ },
  { concern: "authorization", pattern: /(^|\/)id-(rsa|dsa|ecdsa|ed25519)[^/]*$/ },
  // Releases: packaging, dependencies and their locks, installers, and the pipelines that build and publish.
  { concern: "release", pattern: words("releases?", "deploy(ment|ments)?", "publish(er|ing)?", "install(er|ers|ation)?", "dockerfile") },
  { concern: "release", pattern: /(^|\/)(package|package-lock|npm-shrinkwrap)\.json$/ },
  { concern: "release", pattern: /(^|\/)(pnpm-lock\.yaml|yarn\.lock)$/ },
  { concern: "release", pattern: /(^|\/)\.github\// },
];

/** Forward slashes, camelCase split, and lower case, so one list reads every way a name is written. */
const normalized = (path: string) =>
  path
    .replaceAll("\\", "/")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .replace(/[_\s]+/g, "-")
    .toLowerCase();

/** The concern a changed path touches, or null. A deleted file needs the owner whatever its path: that is the caller's rule. */
export function sensitiveConcern(path: string): SensitiveConcern | null {
  const normal = normalized(path);
  return SENSITIVE_PATHS.find((p) => p.pattern.test(normal))?.concern ?? null;
}

/**
 * A file that changed, named from the repository's root, with why it needs the owner, if it does: its path, the one it
 * had before, or that it is gone. One that left with its branch (`branch`, src/branch-files.ts) didn't change.
 */
export function changedFile(file: { path: string; old?: string; status: string; branch?: boolean }, place: string) {
  const from = (path: string) => (place ? `${place}/${path}` : path);
  if (file.status === "D" && file.branch) return { path: from(file.path), status: file.status, concern: null };
  const concern = file.status === "D" ? "deleted" : (sensitiveConcern(from(file.path)) ?? (file.old ? sensitiveConcern(from(file.old)) : null));
  return { path: from(file.path), status: file.status, concern };
}
