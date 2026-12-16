// One frozen, controller-issued projection per assignment. No shared grant registry,
// packet handles, SQL, project store or selector state enters this tool adapter.
import { z } from "zod";
import { type LookupCopy, lookupChallenges, verifyLookupCopies } from "./codex-lookup.ts";
import type { EvidenceManifest, EvidenceRevision, EvidenceTask } from "./evidence.ts";
import { trialDigest } from "./trial.ts";

const id = z.uuidv4();
const text = z
  .string()
  .min(1)
  .refine((s) => s.isWellFormed() && !!s.trim());
const key = z.strictObject({ source: id, revision: id, digest: z.string().regex(/^[a-f0-9]{64}$/) });
const range = z.union([z.literal("*"), z.tuple([z.int(), z.int()]).refine(([a, b]) => a < b)]);
const scope = z.strictObject({
  environment: text.optional(),
  versions: range.optional(),
  time: range.optional(),
  dependency: text.optional(),
});
const span = z.tuple([z.int().nonnegative(), z.int().positive()]).refine(([a, b]) => a < b);
const claim = z.strictObject({ id: text, key: text, value: text, scope, required: z.array(span).min(1) });
const row = key.extend({
  visible: z.literal(true),
  observedAt: z.int().nonnegative(),
  body: text,
  predecessor: id.optional(),
  claims: z.array(claim).optional(),
});
const annotation = { id: text, visible: z.literal(true), basis: z.array(id).min(1) };
const endpoint = z.strictObject({ revision: id, claim: text });
const link = z.strictObject({ ...annotation, left: endpoint, right: endpoint });
const projection = z.strictObject({
  rows: z.array(row).max(4096),
  links: z.array(link).optional(),
  resolutions: z.array(link.extend({ winner: text, scope })).optional(),
  checks: z
    .array(
      z.strictObject({
        ...annotation,
        target: endpoint,
        scope,
        at: z.int().nonnegative(),
        reviewer: text,
        method: text,
        result: z.enum(["supported", "refuted"]),
      }),
    )
    .optional(),
});
const taskSchema = z.strictObject({ at: z.int().positive(), environment: text.optional(), version: z.int().optional(), dependency: text.optional() });

type Fixture = { sources: EvidenceManifest; task: EvidenceTask; excluded: EvidenceRevision };

function validate({ sources, task, excluded }: Fixture) {
  if (!projection.safeParse(sources).success || !taskSchema.safeParse(task).success) throw Error("invalid visible input");
  const revisions = new Map(sources.rows.map((r) => [r.revision, r]));
  const known = ({ revision, claim }: z.infer<typeof endpoint>) => revisions.get(revision)?.claims?.some((c) => c.id === claim);
  for (const [i, r] of sources.rows.entries()) {
    const previous = r.predecessor === undefined ? null : revisions.get(r.predecessor);
    if (
      (i && r.observedAt > sources.rows[i - 1].observedAt) ||
      (previous !== null && (!previous || previous.source !== r.source || previous.observedAt >= r.observedAt)) ||
      r.claims?.some((c) => c.required.some(([, end]) => end > [...r.body].length))
    )
      throw Error("invalid revision history or span");
  }
  for (const a of [...(sources.links ?? []), ...(sources.resolutions ?? []), ...(sources.checks ?? [])]) {
    if (
      a.basis.some((v) => !revisions.has(v)) ||
      ("target" in a ? !known(a.target) : !known(a.left) || !known(a.right)) ||
      ("winner" in a && "left" in a && a.winner !== a.left.claim && a.winner !== a.right.claim)
    )
      throw Error("unbound annotation");
  }
  return lookupChallenges({ sources, task, excluded });
}

export function openActionLookup(input: Fixture) {
  const frozen = structuredClone(input);
  const challenge = validate(frozen);
  const { rows, ...annotations } = frozen.sources;
  const catalogue = rows.map(({ source, revision, digest }) => ({ source, revision, digest }));
  const byRevision = new Map(rows.map((r) => [r.revision, r]));
  let closed = false;
  function active() {
    if (closed) throw Error("expired assignment");
  }
  return {
    commitment: challenge.commitment,
    lookupDigest: trialDigest(frozen.sources),
    catalogue() {
      active();
      return structuredClone({ catalogue, annotations });
    },
    read(request: unknown): LookupCopy["log"][number]["reply"] {
      active();
      const parsed = key.safeParse(request);
      if (!parsed.success) return { found: false };
      const { source, revision, digest } = parsed.data;
      const row = byRevision.get(revision);
      return row && row.source === source && row.digest === digest ? { found: true, row: structuredClone(row) } : { found: false };
    },
    close() {
      closed = true;
    },
  };
}

// These are disposable controller copies. No canary/challenge/answer goes to the model.
// The live closure itself is rebuilt from the separately committed projection.
export function proveActionLookup(fixture: Fixture) {
  const { commitment, requests } = validate(fixture);
  const copies = (["A", "H", "D"] as const).map((arm): LookupCopy => {
    const view = openActionLookup(fixture);
    try {
      return { arm, phase: "before-packet", ...view.catalogue(), log: requests.map((request) => ({ request, reply: view.read(request) })) };
    } finally {
      view.close();
    }
  });
  return { commitment, ...verifyLookupCopies(fixture, commitment, copies) };
}
