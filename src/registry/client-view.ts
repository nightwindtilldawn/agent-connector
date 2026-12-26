// A historical report, never an authority check. An installation fingerprint and
// a profile subject are independent one-way hashes. Even identical version
// strings do not permit a join across installations, contracts or generations.
import { createHash } from "node:crypto";
import type { InstallationRecord, ClientCheckRecord } from "../api-types.ts";
import { clientAdapters } from "../agents/client-adapters.ts";
import type { DiagnosticOperation } from "../diagnostics.ts";
import type { Registry } from "./registry.ts";

const hash = /^[a-f0-9]{64}$/;
// Bounded display text only. The adapter owns version validation and ordering.
// Preserve prerelease and build identifiers from an isolated version report.
const version = /^(?:unreported|[0-9][0-9A-Za-z.+-]{0,95})$/;
const channel = /^[a-zA-Z0-9._-]{1,80}(?:\/(?:image|version))?$/;
const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

// Exhaustive against the shared lifecycle. A new operation needs an explicit
// presentation scope before it can be shown in Settings.
const operations = {
  "image-x64": "image",
  "stage-integrity": "image",
  "isolated-version": "version",
  "quota-read": "enrolled",
  "account-status": "enrolled",
} satisfies Record<DiagnosticOperation, "image" | "version" | "enrolled">;
type Channel = { channel: string; ledgerChannel?: string };

export function clientView(registry: Registry, now = Date.now(), channels: readonly Channel[] = clientAdapters) {
  // Keep the historical key intact when an adapter renames its public channel.
  function displayHarness(harness: string) {
    const [key] = harness.split("/");
    const matches = channels.filter((a) => (a.ledgerChannel ?? a.channel) === key);
    return matches.length === 1 && matches[0].channel !== key ? matches[0].channel + harness.slice(key.length) : undefined;
  }
  const installations: InstallationRecord[] = [];
  const checks: ClientCheckRecord[] = [];
  for (const q of registry.recentLocalKeys("installation")) {
    const harness = q.scope?.harness;
    if (!harness || !channel.test(harness) || q.scope?.harnessVersion !== undefined || !hash.test(q.subject)) continue;
    const row = registry.history(q).at(-1);
    if (row?.source.id !== "installation/1" || row.source.kind !== "reader") continue;
    const item: InstallationRecord = { slot: q.subject, harness, displayHarness: displayHarness(harness), at: row.confirmedAt, state: "unknown" };
    installations.push(item);
    const r = registry.resolve(q);
    if (
      r.status !== "resolved" ||
      r.basis !== "authoritative" ||
      r.seqs.length !== 1 ||
      r.seqs[0] !== row.seq ||
      r.others.length ||
      row.validUntil !== null ||
      row.confirmedAt > now
    )
      continue;
    try {
      const data = JSON.parse(String(r.value));
      if (typeof data?.build !== "string" || !hash.test(data.build) || typeof data.version !== "string" || !version.test(data.version)) continue;
      if (data.lease || data.until) {
        if (typeof data.lease === "string" && data.lease && Number.isSafeInteger(data.until) && data.until > now) {
          item.state = "pending";
          item.pendingUntil = data.until;
        }
        continue;
      }
      if (data.fingerprint === "") {
        item.state = "retired";
        continue;
      }
      if (typeof data.fingerprint !== "string" || !hash.test(data.fingerprint)) continue;
      Object.assign(item, { state: "recorded", version: data.version, build: data.build, fingerprint: data.fingerprint });
    } catch {
      /* Keep invalid data out of the response. */
    }
  }
  for (const q of registry.recentLocalKeys("route-capability")) {
    const harness = q.scope?.harness,
      v = q.scope?.harnessVersion;
    if (!harness || !channel.test(harness) || !v || !version.test(v) || !hash.test(q.subject)) continue;
    const rows = registry.history(q);
    const row = rows.findLast((o) => o.source.kind === "qualification" && /^isolated\/[a-z0-9-]+\/1$/.test(o.source.id));
    if (!row) continue;
    const op = row.source.id.split("/")[1];
    if (!Object.hasOwn(operations, op)) continue;
    const expected = operations[op as DiagnosticOperation];
    if ((harness.split("/")[1] ?? "enrolled") !== expected || (v === "unreported" && expected !== "image")) continue;
    const r = registry.resolve(q);
    const expires = row.validUntil;
    const consistent =
      rows.every((o) => o.source.id === row.source.id && o.source.kind === "qualification") &&
      /^isolated\/[a-f0-9]{64}$/.test(row.source.locator ?? "") &&
      row.confirmedAt === row.fetchedAt &&
      row.confirmedAt <= now &&
      typeof row.value === "boolean" &&
      row.evidence === digest(q.subject, op, row.fetchedAt, row.value) &&
      expires !== null &&
      expires === row.fetchedAt + 7 * 86_400_000; // diagnostic producer revision 1
    // Expiry retires a pass only. A failed probe stays blocked for this
    // generation, and age cannot repair contradictory evidence.
    let state: ClientCheckRecord["state"] = "unknown";
    if (consistent) {
      if (expires <= now) state = row.value ? "expired" : "failed";
      else if (
        r.status === "resolved" &&
        r.basis === "authoritative" &&
        !r.stale &&
        !r.expired &&
        !r.others.length &&
        r.seqs.length === 1 &&
        r.seqs[0] === row.seq &&
        r.value === row.value
      )
        state = row.value ? "passed" : "failed";
    }
    checks.push({ subject: q.subject, harness, displayHarness: displayHarness(harness), version: v, operation: op, at: row.confirmedAt, expires, state });
  }
  return { installations, checks };
}
