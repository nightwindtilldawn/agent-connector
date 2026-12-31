// Local qualification operator only. Not registered on an HTTP or agent route.
// Only a reviewed result for the measured identity writes Registry observations.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { config } from "./config.ts";
import type { Db } from "./db.ts";
import { profileQuery } from "./execution-profile.ts";
import { grokPolicy } from "./grok-policy.ts";
import { writeJsonFile } from "./json-file.ts";
import { supportedVersion } from "./migrations.ts";
import { externalQuery, operations, selectionFor, type NativePolicy } from "./native-policy.ts";
import { nativePolicies } from "./native-policies.ts";
import { catalogAt, catalogFormat, catalogPath } from "./native-releases.ts";
import { Registry } from "./registry/registry.ts";

const reference = z.string().trim().min(1).max(200);
const modeSchema = z.enum(["owner", "collaboration", "coding", "team"]);
const collaborationOps = [...operations, "collaboration"] as const;
const decision = z.strictObject({ passed: z.boolean(), evidence: reference });
function reportFor(policy: NativePolicy) {
  const trial = z.strictObject({
    protocol: z.literal(policy.protocol),
    release: policy.release,
    id: z.string().regex(/^[0-9a-f]{64}$/),
    reviewedAt: z.number().int().positive(),
    reviewer: reference,
    results: z.record(z.enum(operations), decision),
  });
  const conversations = [
    trial.extend({ mode: z.enum(["owner", "coding"]), firstExchange: reference, external: decision.optional() }),
    trial.extend({
      mode: z.enum(["collaboration", "team"]),
      firstExchange: reference,
      external: decision.optional(),
      results: z.record(z.enum(collaborationOps), decision),
    }),
  ] as const;
  return z.union(policy.trialPrompt ? [trial, ...conversations] : conversations);
}

export async function prepareRelease(input: unknown, requested?: unknown, policy = grokPolicy) {
  const mode = modeSchema.optional().parse(requested);
  if (!mode && !policy.trialPrompt) throw Error("Choose a session type.");
  if (mode === "team" && !policy.conversations.includes(mode)) throw Error("Team is not supported for this client.");
  const { selection } = await policy.measure(input, undefined, policy.maxAge(mode));
  return {
    protocol: policy.protocol,
    release: selection,
    id: selectionFor(policy, selection, mode),
    ...(mode && { mode, firstExchange: "" }),
    reviewedAt: null,
    reviewer: "",
    results: Object.fromEntries((mode === "collaboration" || mode === "team" ? collaborationOps : operations).map((k) => [k, { passed: null, evidence: "" }])),
  };
}

export async function recordRelease(db: Db, dataDir: string, raw: unknown, enabled?: readonly z.infer<typeof modeSchema>[], policy = grokPolicy) {
  // The operator's command opens the ledger itself, with no migration. Before anything is read from it or written to
  // it: one newer than this Agent Connector, or made by another line of development, is left as it is.
  supportedVersion(db);
  const parsed = reportFor(policy).parse(raw);
  const { release, id, results, reviewedAt, reviewer } = parsed;
  const mode = "mode" in parsed ? parsed.mode : undefined;
  const external = "external" in parsed ? parsed.external : undefined;
  if (external && (!policy.externalLoad || (mode !== "owner" && mode !== "collaboration"))) throw Error("This profile cannot connect saved conversations.");
  if (mode && (!policy.conversations.includes(mode) || !(enabled ?? policy.conversations).includes(mode)))
    throw Error("Recording this session type is disabled.");
  if (
    selectionFor(policy, release, mode) !== id ||
    reviewedAt > Date.now() ||
    release.expires <= Date.now() ||
    release.expires - reviewedAt >= policy.maxAge(mode)
  )
    throw Error("Stale or mismatched evidence.");
  const { file, signIn, directories, ...input } = release;
  const { selection, valid } = await policy.measure(input, dataDir, policy.maxAge(mode));
  if (!valid() || selectionFor(policy, selection, mode) !== id) throw Error("Re-measure the changed installation.");
  const path = catalogPath(dataDir, policy);
  const subject = policy.subject(release);
  const existing = catalogAt(path, policy).filter((r) => r.expires > Date.now());
  // A follow-up review must not swap the expiry on an existing trial or
  // revive stale evidence for another mode in the same catalog.
  const keepCatalog = mode && existing.some((r) => policy.subject(r) === subject && r.expires !== release.expires);
  if (keepCatalog && Object.values(results).every((result) => result.passed)) throw Error("Use the existing release expiration while the review is current.");
  const entries = existing.filter((r) => policy.subject(r) !== subject);
  const catalog = catalogFormat(policy).parse({ schema: policy.catalogSchema, releases: [...entries, release] });
  const registry = new Registry(db);
  const { descriptor } = policy.profile(release, mode);
  db.exec("BEGIN IMMEDIATE");
  try {
    const checks = Object.entries(results).map(([op, result]) => ({ query: profileQuery(descriptor, op as (typeof collaborationOps)[number]), result }));
    if (external) checks.push({ query: externalQuery(descriptor), result: external });
    for (const { query, result } of checks) {
      if (registry.history(query).some((row) => row.confirmedAt >= reviewedAt)) throw Error("A newer or identical review already exists.");
      registry.observe({
        ...query,
        value: result.passed,
        source: { kind: "qualification", id: "native-review/1", locator: reviewer },
        fetchedAt: reviewedAt,
        validUntil: release.expires,
        evidence: "firstExchange" in parsed ? JSON.stringify([parsed.firstExchange, result.evidence]) : result.evidence,
      });
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  // A missing file never activates an entry. Selection is still required.
  if (!keepCatalog) writeJsonFile(path, catalog);
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    // Grok Build unless named. A reviewed report names its own client through its protocol.
    const named = args.indexOf("--provider");
    const provider = named < 0 ? grokPolicy.provider : args.splice(named, 2)[1];
    const [action, file, mode, ...extra] = args;
    if (!file || extra.length || !["prepare", "record"].includes(action) || (action === "record" && mode !== undefined)) throw Error();
    const input = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    const policy = nativePolicies.find((p) => (action === "record" && named < 0 ? p.protocol === input?.protocol : p.provider === provider));
    if (!policy) throw Error();
    if (action === "prepare") console.log(JSON.stringify(await prepareRelease(input, mode, policy), null, 2));
    else {
      const ledger = join(config.dataDir, "ledger.db");
      if (!existsSync(ledger)) throw Error();
      const lock = new DatabaseSync(join(config.dataDir, "engine-lock.sqlite"));
      try {
        lock.exec("BEGIN EXCLUSIVE");
        const db = new DatabaseSync(ledger);
        try {
          await recordRelease(db, config.dataDir, input, undefined, policy);
        } finally {
          db.close();
        }
      } finally {
        lock.close();
      }
      console.log("Recorded reviewed capabilities. No release selected.");
    }
  } catch {
    console.error("Qualification refused. Check the input, exact installation, review dates and stopped engine. No trust granted.");
    process.exitCode = 1;
  }
}
