// R1's selector choice (docs/retrieval-and-citations.md §5, "Choosing R1's selector"). Generated data only.
//
//   node experiments/retrieval-selection/select.ts dev <result.json>
//   node experiments/retrieval-selection/select.ts holdout --verdict <the reviewer's verdict file>
//
// Both selectors run through the final packer, for each query, at both budgets, through both harnesses' renderers:
// Claude's tool result, and Codex's pushed frame. Each query × budget × harness counts once. The candidate wins only on
// a strictly higher mean recall of eligible items; a tie keeps the baseline; any scope violation leaves no winner.
// The held-out run happens once: on the reviewed commit, from a clean tree, with the pinned corpus, after atomically
// claiming the fixture's single run record, which stays even if the run fails.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/db.ts";
import { contextSelectorIds } from "../../src/knowledge/context-selectors.ts";
import { OwnerCuration } from "../../src/knowledge/curation.ts";
import { EnrollmentError, KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { ClaudeTaskReads, type ReadUnitGrant, TASK_LIFETIME_MS } from "../../src/knowledge/task-reads.ts";
import { Projects } from "../../src/messaging/projects.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
// The fixture lives in the main checkout's reports folder, outside the repository's tracked files.
const checkout = dirname(resolve(root, execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim()));
const FIXTURE = join(checkout, "reports/retrieval-fixture-2026-12-11");
/** Pinned before the held-out run. */
export const PINS = Object.freeze({
  corpus: "corpus.json",
  holdout: "sealed/holdout.json",
  corpusSha256: "86cc26a13518e8ae2f648dbe3d1d1f13afa88ce22a26b13afebe7a0fb95ea77f",
  holdoutSha256: "f2bcd68defded01180346900916cede14f096c735b969559fc069b682eeb7813",
  /** The one record the owner's intake screen flags, by id and body digest; stored as curation would store it. */
  screened: { r079: "c51f24b9d9247008e02b345b9b6cd64430df2fba0dd78412071e7869f3ddb90b" } as Record<string, string>,
  claim: "holdout-claim.json",
  result: "holdout-result.json",
  baseline: "substring-v1",
  candidate: "fts5-bm25-v1",
  budgets: [2048, 4096],
  harnesses: [
    { harness: "claude", delivery: "tool" },
    { harness: "codex", delivery: "push" },
  ],
  /** The selection query the owner fixes from a task: its objective, then its acceptance criteria, one per line. */
  query: "objective + acceptance, newline-joined",
  aggregate: "mean recall of eligible items over query x budget x harness, each weighted equally, in exact integers",
  tie: "baseline",
  scope: "any packet entry that isn't a current shared revision leaves no winner",
} as const);

interface CorpusRecord {
  id: string;
  item: string;
  predecessor: string | null;
  observedAt: number;
  shared: boolean;
  body: string;
}
interface Query {
  id: string;
  task: { objective: string; acceptance: string[] };
  eligible: string[];
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
/** A stable UUID for a fixture name, so items and revisions map back. */
const uuidOf = (name: string) => {
  const h = sha256(`wickmere:${name}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));

export function evaluate(records: CorpusRecord[], queries: Query[]) {
  const temp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(temp, "ac-selection-"));
  try {
    const workspace = join(dir, "workspace");
    mkdirSync(workspace);
    const db = openDb(join(dir, "selection.db"));
    try {
      const project = new Projects(db).register(workspace);
      if (!project.ok) throw new Error("project");
      const enrollment = randomUUID(),
        audience = randomUUID(),
        profile = sha256("generated selection profile");
      const owner = new KnowledgeEnrollment(db);
      owner.change({ action: "enroll", id: enrollment, root: project.root });
      const curation = new OwnerCuration(db, owner);
      const now = Date.now();
      // Generous meter limits: this measures selection, not the meter.
      const roomy = { callsPerMinute: 1e6, items: 1e9, bytes: 1e12 };
      const store = new ClaudeTaskReads(db, { unit: roomy, project: roomy }, () => now);
      store.configure(enrollment, { name: "Wickmere", audience, includeNew: false }, null);
      store.setTrust(profile, null);
      // The collection's id changes with each change to its membership: read it when it's used.
      const collection = () => store.view(enrollment).collection!.id;

      // Load in record order (observation order), following each revision's predecessor.
      const itemOf = new Map<string, string>();
      // A first revision's id is its item's; a later one gets its own.
      const revisionOf = new Map<string, string>();
      const screened: string[] = [];
      const superseded = new Set(records.filter((r) => r.predecessor).map((r) => r.predecessor!));
      for (const r of records) {
        const item = uuidOf(`item:${r.item}`);
        const id = r.predecessor === null ? item : uuidOf(`revision:${r.id}`);
        revisionOf.set(r.id, id);
        itemOf.set(item, r.item);
        const change =
          r.predecessor === null
            ? ({ action: "submit", enrollment, id, item, predecessor: null, body: r.body } as const)
            : ({ action: "correct", enrollment, id, item, predecessor: revisionOf.get(r.predecessor)!, body: r.body, grounds: "Fixture revision." } as const);
        try {
          curation.change(change);
        } catch (e) {
          // The owner's intake screen is a best-effort warning about text that looks like a secret or an absolute path,
          // not part of selection. A fixture record it flags is stored as curation would store it, byte for byte, and
          // listed in the result.
          if (!(e instanceof EnrollmentError) || !/sensitive values/.test(e.message) || PINS.screened[r.id] !== sha256(r.body.trim())) throw e;
          db.prepare(
            "INSERT INTO knowledge_revisions (id,enrollment,item,predecessor,digest,body,grounds,observed_at,intake_collection) VALUES (?,?,?,?,?,?,?,?,NULL)",
          ).run(id, enrollment, item, change.predecessor, sha256(r.body.trim()), r.body.trim(), change.action === "correct" ? change.grounds : null, Date.now());
          screened.push(r.id);
        }
      }
      // Each revision keeps the fixture's own observation time, never the loading clock: ties in ranking depend on it.
      const observe = db.prepare("UPDATE knowledge_revisions SET observed_at=? WHERE id=? AND enrollment=?");
      for (const r of records) observe.run(r.observedAt, revisionOf.get(r.id)!, enrollment);
      const sharedItems = [...new Set(records.filter((r) => r.shared).map((r) => uuidOf(`item:${r.item}`)))];
      // In the owner's selection-sized batches.
      for (let i = 0; i < sharedItems.length; i += 20) store.classify(enrollment, collection(), sharedItems.slice(i, i + 20), true);
      // What a packet may name: current revisions of shared items.
      const allowed = new Set(records.filter((r) => r.shared && !superseded.has(r.id)).map((r) => revisionOf.get(r.id)!));
      const itemNames = new Set(records.map((r) => r.item));
      const recordItem = new Map(records.map((r) => [r.id, r.item]));

      const rows: Array<{
        query: string;
        selector: string;
        budget: number;
        harness: string;
        eligible: number;
        found: number;
        entries: number;
        items: string[];
        violations: number;
      }> = [];
      for (const q of queries) {
        const eligible = new Set(q.eligible.map((e) => (itemNames.has(e) ? e : recordItem.get(e))));
        if (eligible.size === 0 || eligible.has(undefined)) throw new Error(`query ${q.id}: unknown eligible item`);
        const text = [q.task.objective, ...q.task.acceptance].join("\n");
        for (const selector of [PINS.baseline, PINS.candidate])
          for (const budget of PINS.budgets)
            for (const { harness, delivery } of PINS.harnesses) {
              const g: ReadUnitGrant = {
                unit: randomUUID(),
                enrollment,
                audience,
                profile,
                epoch: store.view(enrollment).epoch!,
                collection: collection(),
                launchedAt: now,
                expiresAt: now + TASK_LIFETIME_MS,
                operations: ["context"],
                context: { query: text, budget, delivery, selector },
              };
              store.grant(g);
              const packet = store.context(g, randomUUID(), () => true, delivery === "push" ? "adapter" : "agent");
              if (!packet) throw new Error(`query ${q.id}: no packet`);
              const items = packet.entries.map((e) => itemOf.get(e.source)!);
              rows.push({
                query: q.id,
                selector,
                budget,
                harness,
                eligible: eligible.size,
                found: [...eligible].filter((e) => items.includes(e!)).length,
                entries: packet.entries.length,
                items,
                violations: packet.entries.filter((e) => !allowed.has(e.revision)).length,
              });
            }
      }
      // Exact comparison: recall sums over a common denominator, in integers that can't overflow.
      const denominator = rows.reduce((l, r) => (l * BigInt(r.eligible)) / gcd(l, BigInt(r.eligible)), 1n);
      const summary = Object.fromEntries(
        [PINS.baseline, PINS.candidate].map((selector) => {
          const mine = rows.filter((r) => r.selector === selector);
          const numerator = mine.reduce((sum, r) => sum + (BigInt(r.found) * denominator) / BigInt(r.eligible), 0n);
          const total = denominator * BigInt(mine.length);
          return [
            selector,
            {
              cells: mine.length,
              numerator,
              denominator: total,
              meanRecall: Number((numerator * 1_000_000n) / total) / 1_000_000,
              violations: mine.reduce((n, r) => n + r.violations, 0),
              byCell: Object.fromEntries(
                PINS.budgets.flatMap((budget) =>
                  PINS.harnesses.map(({ harness }) => {
                    const cell = mine.filter((r) => r.budget === budget && r.harness === harness);
                    return [`${budget}/${harness}`, cell.reduce((s, r) => s + r.found / r.eligible, 0) / cell.length];
                  }),
                ),
              ),
            },
          ];
        }),
      );
      const base = summary[PINS.baseline],
        cand = summary[PINS.candidate];
      const violations = base.violations + cand.violations;
      const chosen = violations > 0 ? null : cand.numerator > base.numerator ? PINS.candidate : PINS.baseline;
      return { screened, summary, chosen, ...(chosen === null && { invalid: "scope violation" }), rows };
    } finally {
      db.close();
    }
  } finally {
    const target = realpathSync.native(dir);
    if (dirname(target) === temp && basename(target).startsWith("ac-selection-")) rmSync(target, { recursive: true, maxRetries: 3, retryDelay: 200 });
  }
}

const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const json = (value: unknown) => `${JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`;

function main() {
  const [mode, ...rest] = process.argv.slice(2);
  if (!contextSelectorIds().includes(PINS.candidate)) throw new Error("candidate selector not registered");
  const corpusBytes = readFileSync(join(FIXTURE, PINS.corpus));
  if (sha256(corpusBytes) !== PINS.corpusSha256) throw new Error("corpus digest mismatch");
  const records = (JSON.parse(corpusBytes.toString("utf8")) as { records: CorpusRecord[] }).records;
  const provenance: Record<string, unknown> = { corpusSha256: PINS.corpusSha256, pins: PINS };
  let queries: Query[];
  let out: string;
  // Paths compared as the filesystem resolves them: on Windows, case doesn't distinguish them.
  const canonical = (path: string) => {
    const real = realpathSync.native(existsSync(path) ? path : dirname(path));
    const full = existsSync(path) ? real : join(real, basename(path));
    return process.platform === "win32" ? full.toLowerCase() : full;
  };
  const fixture = canonical(FIXTURE);
  if (mode === "dev" && rest.length === 1) {
    // Development inputs only: Claude's own queries, never the held-out set.
    queries = (JSON.parse(readFileSync(join(here, "dev-queries.json"), "utf8")) as { queries: Query[] }).queries;
    out = resolve(rest[0]);
    const target = canonical(out);
    if (target === fixture || target.startsWith(fixture + sep)) throw new Error("development results stay outside the fixture");
  } else if (mode === "holdout" && rest.length === 2 && rest[0] === "--verdict") {
    // Everything that could disqualify the run is checked before the held-out set is opened. The commit is the one the
    // independent reviewer's verdict approves, read from the verdict itself and kept with the claim.
    // The verdict's location is checked before anything is read: never inside the checkout or the fixture, so a
    // mistaken argument can't open the held-out set without a claim.
    const verdictPath = canonical(resolve(rest[1]));
    const inside = (dir: string) => verdictPath === dir || verdictPath.startsWith(dir + sep);
    if (inside(canonical(root)) || inside(fixture)) throw new Error("the verdict comes from outside the checkout and the fixture");
    const verdictBytes = readFileSync(rest[1]);
    const line = verdictBytes.toString("utf8").replace(/\0/g, "").trimStart().split(/\r?\n/, 1)[0].trim();
    const approved = /^APPROVE ([0-9a-f]{40})$/.exec(line)?.[1];
    if (!approved) throw new Error('the verdict must begin "APPROVE <full commit id>"');
    if (git("rev-parse", "HEAD") !== approved) throw new Error("the held-out run uses the approved commit only");
    if (git("status", "--porcelain", "--untracked-files=all")) throw new Error("the held-out run needs a clean tree");
    out = join(FIXTURE, PINS.result);
    if (existsSync(out)) throw new Error("the held-out result already exists");
    // The single run record, claimed atomically: a second attempt, from any checkout, finds it and stops. It stays if the
    // run fails, as the record that the set was opened.
    writeFileSync(join(FIXTURE, PINS.claim), json({ approved, verdict: line, verdictSha256: sha256(verdictBytes), claimedAt: new Date().toISOString() }), {
      flag: "wx",
    });
    const bytes = readFileSync(join(FIXTURE, PINS.holdout));
    if (sha256(bytes) !== PINS.holdoutSha256) throw new Error("held-out digest mismatch");
    queries = (JSON.parse(bytes.toString("utf8")) as { queries: Query[] }).queries;
    provenance.commit = approved;
    provenance.verdict = line;
    provenance.holdoutSha256 = PINS.holdoutSha256;
  } else throw new Error("usage: select.ts dev <result.json> | holdout --verdict <the reviewer's verdict file>");
  const result = evaluate(records, queries);
  writeFileSync(out, json({ mode, ...provenance, ranAt: new Date().toISOString(), ...result }), { flag: "wx" });
  console.log(json({ mode, screened: result.screened, chosen: result.chosen, summary: result.summary }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
