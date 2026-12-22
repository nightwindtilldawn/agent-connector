// Local qualification operator only. Not registered on an HTTP or agent route.
// Only a reviewed result for the measured identity writes Registry observations.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { config } from "./config.ts";
import type { Db } from "./db.ts";
import { profileQuery } from "./execution-profile.ts";
import { measureGrokRelease } from "./grok-installed.ts";
import { operations, releaseCatalog, releaseId, releaseSubject, releaseProfile, releaseSchema, trialMaxAge, trialProtocol } from "./grok-native-policy.ts";
import { writeJsonFile } from "./json-file.ts";
import { catalogAt, catalogPath } from "./native-releases.ts";
import { Registry } from "./registry/registry.ts";

const reference = z.string().trim().min(1).max(200);
const report = z.strictObject({
  protocol: z.literal(trialProtocol),
  release: releaseSchema,
  id: z.string().regex(/^[0-9a-f]{64}$/),
  reviewedAt: z.number().int().positive(),
  reviewer: reference,
  results: z.record(z.enum(operations), z.strictObject({ passed: z.boolean(), evidence: reference })),
});

export async function prepareRelease(input: unknown) {
  const { selection } = await measureGrokRelease(input);
  return {
    protocol: trialProtocol,
    release: selection,
    id: releaseId(selection),
    reviewedAt: null,
    reviewer: "",
    results: Object.fromEntries(operations.map((k) => [k, { passed: null, evidence: "" }])),
  };
}

export async function recordRelease(db: Db, dataDir: string, raw: unknown) {
  const { release, id, results, reviewedAt, reviewer } = report.parse(raw);
  if (releaseId(release) !== id || reviewedAt > Date.now() || release.expires <= Date.now() || release.expires - reviewedAt >= trialMaxAge)
    throw Error("Stale or mismatched evidence.");
  const { file, signIn, directories, ...input } = release;
  const { selection, valid } = await measureGrokRelease(input, dataDir);
  if (!valid() || releaseId(selection) !== id) throw Error("Re-measure the changed installation.");
  const path = catalogPath(dataDir);
  const subject = releaseSubject(release);
  const entries = catalogAt(path).filter((r) => r.expires > Date.now() && releaseSubject(r) !== subject);
  const catalog = releaseCatalog.parse({ schema: "native-releases/1", releases: [...entries, release] });
  const registry = new Registry(db);
  const { descriptor } = releaseProfile(release);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const op of operations) {
      const query = profileQuery(descriptor, op);
      if (registry.history(query).some((row) => row.confirmedAt >= reviewedAt)) throw Error("A newer or identical review already exists.");
      registry.observe({
        ...query,
        value: results[op].passed,
        source: { kind: "qualification", id: "native-review/1", locator: reviewer },
        fetchedAt: reviewedAt,
        validUntil: release.expires,
        evidence: results[op].evidence,
      });
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  // A missing file never activates an entry. Selection is still required.
  writeJsonFile(path, catalog);
}

if (import.meta.main) {
  try {
    const [action, file, ...extra] = process.argv.slice(2);
    if (!file || extra.length || !["prepare", "record"].includes(action)) throw Error();
    const input = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (action === "prepare") console.log(JSON.stringify(await prepareRelease(input), null, 2));
    else {
      const ledger = join(config.dataDir, "ledger.db");
      if (!existsSync(ledger)) throw Error();
      const lock = new DatabaseSync(join(config.dataDir, "engine-lock.sqlite"));
      try {
        lock.exec("BEGIN EXCLUSIVE");
        const db = new DatabaseSync(ledger);
        try {
          await recordRelease(db, config.dataDir, input);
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
