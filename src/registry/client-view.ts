// A historical report, never an authority check. An installation fingerprint and
// a profile subject are independent one-way hashes. Even identical version
// strings do not permit a join across installations, contracts or generations.
import { createHash } from "node:crypto";
import type { InstallationRecord, ClientCheckRecord } from "../api-types.ts";
import type { Registry } from "./registry.ts";

const hash = /^[a-f0-9]{64}$/;
// Bounded display text only. The adapter owns version validation and ordering.
// Preserve prerelease and build identifiers from an isolated version report.
const version = /^(?:unreported|[0-9][0-9A-Za-z.+-]{0,95})$/;
const channel = /^[a-zA-Z0-9._-]{1,80}(?:\/(?:image|version))?$/;
const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export function clientView(registry: Registry, now = Date.now()) {
  const installations: InstallationRecord[] = [];
  const checks: ClientCheckRecord[] = [];
  for (const q of registry.recentLocalKeys("installation")) {
    const harness = q.scope?.harness;
    if (!harness || !channel.test(harness) || q.scope?.harnessVersion !== undefined || !hash.test(q.subject)) continue;
    const row = registry.history(q).at(-1);
    if (row?.source.id !== "installation/1" || row.source.kind !== "reader") continue;
    const item: InstallationRecord = { slot: q.subject, harness, at: row.confirmedAt, state: "unknown" };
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
        if (data.lease && Number.isSafeInteger(data.until) && data.until > now) item.state = "pending";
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
    const row = rows.at(-1);
    if (!row) continue;
    const op = /^isolated\/([a-z0-9-]{1,48})\/1$/.exec(row.source.id)?.[1];
    if (!op?.includes("-") || row.source.kind !== "qualification") continue;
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
    const state = !consistent
      ? "unknown"
      : expires <= now
        ? "expired"
        : r.status === "resolved" &&
            r.basis === "authoritative" &&
            !r.stale &&
            !r.expired &&
            !r.others.length &&
            r.seqs.length === 1 &&
            r.seqs[0] === row.seq &&
            r.value === row.value
          ? row.value
            ? "passed"
            : "failed"
          : "unknown";
    checks.push({ subject: q.subject, harness, version: v, operation: op, at: row.confirmedAt, expires, state });
  }
  return { installations, checks };
}
