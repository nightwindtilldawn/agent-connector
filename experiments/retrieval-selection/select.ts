// R1's selector choice (docs/retrieval-and-citations.md §5, "Choosing R1's selector"). Generated data only.
//
//   node experiments/retrieval-selection/select.ts dev <queries.json> <result.json>
//   node experiments/retrieval-selection/select.ts holdout <result.json>
//
// Both selectors run through the final packer, for each query, at both budgets, through both harnesses' renderers:
// Claude's tool result, and Codex's pushed frame. Each query × budget × harness counts once. The candidate wins only on
// a strictly higher mean recall of eligible items with every scope check passing; a tie keeps the baseline. The
// held-out run checks the pinned digests and a clean tree, and refuses if its result file already exists: it runs once.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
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
  holdoutSha256: "f2bcd68defded01180346900916cede14f096c735b969559fc069b682eeb7813",
  baseline: "substring-v1",
  candidate: "fts5-bm25-v1",
  budgets: [2048, 4096],
  harnesses: [
    { harness: "claude", delivery: "tool" },
    { harness: "codex", delivery: "push" },
  ],
  /** The selection query the owner fixes from a task: its objective, then its acceptance criteria, one per line. */
  query: "objective + acceptance, newline-joined",
  aggregate: "mean recall of eligible items over query x budget x harness, each weighted equally",
  tie: "baseline",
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
const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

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
          if (!(e instanceof EnrollmentError) || !/sensitive values/.test(e.message)) throw e;
          db.prepare(
            "INSERT INTO knowledge_revisions (id,enrollment,item,predecessor,digest,body,grounds,observed_at,intake_collection) VALUES (?,?,?,?,?,?,?,?,NULL)",
          ).run(id, enrollment, item, change.predecessor, sha256(r.body.trim()), r.body.trim(), change.action === "correct" ? change.grounds : null, Date.now());
          screened.push(r.id);
        }
      }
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
      // Exact comparison: recall sums over a common denominator.
      const denominator = rows.reduce((l, r) => (l * r.eligible) / gcd(l, r.eligible), 1);
      const summary = Object.fromEntries(
        [PINS.baseline, PINS.candidate].map((selector) => {
          const mine = rows.filter((r) => r.selector === selector);
          const numerator = mine.reduce((sum, r) => sum + (r.found * denominator) / r.eligible, 0);
          return [
            selector,
            {
              cells: mine.length,
              numerator,
              denominator: denominator * mine.length,
              meanRecall: numerator / (denominator * mine.length),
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
      const chosen = cand.violations === 0 && base.violations === 0 && cand.numerator > base.numerator ? PINS.candidate : PINS.baseline;
      return { screened, summary, chosen, rows };
    } finally {
      db.close();
    }
  } finally {
    const target = realpathSync.native(dir);
    if (dirname(target) === temp && basename(target).startsWith("ac-selection-")) rmSync(target, { recursive: true, maxRetries: 3, retryDelay: 200 });
  }
}

function main() {
  const [mode, ...rest] = process.argv.slice(2);
  if (!contextSelectorIds().includes(PINS.candidate)) throw new Error("candidate selector not registered");
  const corpusBytes = readFileSync(join(FIXTURE, PINS.corpus));
  const records = (JSON.parse(corpusBytes.toString("utf8")) as { records: CorpusRecord[] }).records;
  let queries: Query[];
  let out: string;
  const provenance: Record<string, unknown> = { corpusSha256: sha256(corpusBytes), pins: PINS };
  if (mode === "dev") {
    queries = (JSON.parse(readFileSync(rest[0], "utf8")) as { queries: Query[] }).queries;
    out = rest[1];
  } else if (mode === "holdout") {
    out = rest[0];
    if (!out || existsSync(out)) throw new Error("the held-out run happens once: its result file must not exist");
    const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: root, encoding: "utf8" });
    if (status.trim()) throw new Error("the held-out run needs a clean tree, so its build is the committed one");
    const bytes = readFileSync(join(FIXTURE, PINS.holdout));
    if (sha256(bytes) !== PINS.holdoutSha256) throw new Error("held-out digest mismatch");
    queries = (JSON.parse(bytes.toString("utf8")) as { queries: Query[] }).queries;
    provenance.commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    provenance.holdoutSha256 = PINS.holdoutSha256;
  } else throw new Error("usage: select.ts dev <queries.json> <result.json> | holdout <result.json>");
  const result = evaluate(records, queries);
  writeFileSync(out, `${JSON.stringify({ mode, ...provenance, ranAt: new Date().toISOString(), ...result }, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify({ mode, screened: result.screened, chosen: result.chosen, summary: result.summary }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
