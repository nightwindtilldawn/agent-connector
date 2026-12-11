import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  type AuthorizationLog,
  authorize,
  type ExecutionAuthorization,
  fileLog,
  type LogEntry,
  MAX_AUTHORIZATION_MS,
} from "../experiments/delivery-experiment/preparation/authorization.ts";
import { allPass, checkBuilds, checkCaseFile, checkCasePackets, checkProtocol } from "../experiments/delivery-experiment/preparation/prerun.ts";
import { measureHandoff, PROTOCOL } from "../experiments/delivery-experiment/protocol.ts";

const frozen = readFileSync(new URL("../docs/delivery-experiment-protocol-v3.md", import.meta.url), "utf8");
const NOW = 1_800_000_000_000;

// A synthetic authorization for tests only. No real authorization exists in the repository.
const auth = (over: Partial<ExecutionAuthorization> = {}): ExecutionAuthorization => ({
  schema: "r1-execution-authorization/1",
  id: "00000000-0000-4000-8000-000000000001",
  protocol: { id: PROTOCOL.id, version: PROTOCOL.version, sha256: PROTOCOL.sha256 },
  issuedBy: "owner",
  issuedAt: NOW - 1_000,
  expiresAt: NOW + 60_000,
  scope: { cases: [1, 2], harnesses: ["claude", "codex"], probes: true, maxAttemptsPerCase: 2 },
  statement: "Synthetic test authorization.",
  ...over,
});
const memoryLog = (): AuthorizationLog & { entries: LogEntry[] } => {
  const entries: LogEntry[] = [];
  return { entries, read: () => [...entries], append: (e) => void entries.push(e) };
};

test("R1 pre-run: the frozen protocol's status, digest and tables", () => {
  const checks = checkProtocol(frozen);
  assert.ok(allPass(checks), JSON.stringify(checks.filter((c) => !c.ok)));
  assert.equal(allPass(checkProtocol(frozen.replace(/\r?\n/g, "\r\n"))), true, "line endings don't change the digest");
  assert.equal(allPass(checkProtocol(frozen.replace("Six cases.", "Seven cases."))), false, "any edit changes the digest");
  assert.equal(allPass(checkProtocol(frozen.replace(PROTOCOL.statusLine, "**Status: version 3, draft.**"))), false);
});

test("R1 pre-run: case file, packets and builds, on synthetic data", () => {
  assert.equal(checkCaseFile(Buffer.from("not the case file")).ok, false);
  assert.equal(allPass(checkCasePackets({}, {})), false);
  const b = Buffer.from("packet");
  const digest = "1b2f7a9e3a1a2ba02a3abd1e3e4a0ef2f1c3c8f28ea2bfd8a4c1b1c0c0a1e0f0";
  assert.equal(allPass(checkCasePackets({ 1: digest }, { 1: b })), false);
  const pin = { version: "1.0.0", sha256: "b".repeat(64) };
  const reg = [{ ...pin, profiles: ["read", "pilot"] }];
  assert.ok(allPass(checkBuilds({ claude: pin, codex: pin }, { claude: pin, codex: pin }, { claude: reg, codex: reg })));
  assert.equal(allPass(checkBuilds({ claude: pin, codex: pin }, { claude: pin, codex: { ...pin, version: "1.0.1" } }, { claude: reg, codex: reg })), false);
  assert.equal(allPass(checkBuilds({ claude: pin, codex: pin }, { claude: pin, codex: pin }, { claude: reg, codex: [{ ...pin, profiles: ["read"] }] })), false);
  assert.equal(allPass([]), false, "no checks is not a pass");
});

test("R1 handoffs: an oversized handoff is refused, never truncated; D's packet gets the rest of 4 KiB", () => {
  assert.deepEqual(measureHandoff("D", "é".repeat(1024)), { accepted: true, bytes: 2048, packetBudget: 2048 });
  assert.deepEqual(measureHandoff("D", "x".repeat(2049)), { accepted: false, bytes: 2049, limit: 2048 });
  assert.deepEqual(measureHandoff("B", "x".repeat(4096)), { accepted: true, bytes: 4096, packetBudget: 0 });
  assert.equal(measureHandoff("B", "x".repeat(4097)).accepted, false);
  assert.deepEqual(measureHandoff("D", "x".repeat(100)), { accepted: true, bytes: 100, packetBudget: 3996 });
});

test("R1 authorization: fails closed when absent, malformed, mismatched, unbounded or expired", () => {
  const use = { kind: "case-attempt" as const, case: 1, attempt: 1 };
  const refused = (text: string | null, now = NOW) => {
    const log = memoryLog();
    const r = authorize(text, use, log, now);
    assert.equal(r.permitted, false);
    assert.equal(log.entries.at(-1)?.outcome, "refused", "the refusal is logged");
  };
  refused(null);
  refused("{not json");
  refused(JSON.stringify({ ...auth(), schema: "other" }));
  refused(JSON.stringify(auth({ id: "not-a-uuid" })));
  refused(JSON.stringify(auth({ issuedBy: "agent" as "owner" })));
  refused(JSON.stringify(auth({ statement: "" })));
  refused(JSON.stringify(auth({ protocol: { id: "R1", version: 2, sha256: PROTOCOL.sha256 } })));
  refused(JSON.stringify(auth({ protocol: { id: "R1", version: 3, sha256: "0".repeat(64) } })));
  refused(JSON.stringify(auth({ expiresAt: NOW - 1_000 + MAX_AUTHORIZATION_MS + 1 })));
  refused(JSON.stringify(auth()), NOW + 60_000);
  refused(JSON.stringify(auth()), NOW - 2_000);
  refused(JSON.stringify(auth({ scope: { cases: [1], harnesses: ["claude", "codex"], probes: true, maxAttemptsPerCase: 3 } })));
  refused(JSON.stringify(auth({ scope: { cases: [3], harnesses: ["claude", "codex"], probes: true, maxAttemptsPerCase: 1 } })));
  refused(JSON.stringify(auth({ scope: { cases: [1], harnesses: ["claude"], probes: true, maxAttemptsPerCase: 1 } })), NOW);
});

test("R1 authorization: bounded, logged before use, never reused, and a rerun needs the earlier attempt", () => {
  const log = memoryLog();
  const text = JSON.stringify(auth());
  const a1 = authorize(text, { kind: "case-attempt", case: 1, attempt: 1 }, log, NOW);
  assert.equal(a1.permitted, true);
  assert.equal(log.entries.length, 1);
  assert.equal(authorize(text, { kind: "case-attempt", case: 1, attempt: 1 }, log, NOW).permitted, false, "a use happens once");
  assert.equal(authorize(text, { kind: "case-attempt", case: 2, attempt: 2 }, log, NOW).permitted, false, "no rerun without the first attempt");
  assert.equal(authorize(text, { kind: "case-attempt", case: 1, attempt: 2 }, log, NOW).permitted, true);
  assert.equal(authorize(text, { kind: "case-attempt", case: 1, attempt: 3 }, log, NOW).permitted, false, "exhausted");
  // A new authorization can't repeat a use another already had.
  const other = JSON.stringify(auth({ id: "00000000-0000-4000-8000-000000000002" }));
  assert.equal(authorize(other, { kind: "case-attempt", case: 1, attempt: 1 }, log, NOW).permitted, false);
  // Probes need probe scope, a harness in scope and a known probe; each runs once.
  assert.equal(authorize(text, { kind: "probe", harness: "codex", probe: "reads.authority.expiry" }, log, NOW).permitted, true);
  assert.equal(authorize(text, { kind: "probe", harness: "codex", probe: "reads.authority.expiry" }, log, NOW).permitted, false);
  assert.equal(authorize(text, { kind: "probe", harness: "codex", probe: "no.such.probe" }, log, NOW).permitted, false);
  // A record changed after its first use is refused, and from then on so is the original under that id.
  const changed = JSON.stringify(auth({ statement: "Changed." }));
  assert.equal(authorize(changed, { kind: "case-attempt", case: 2, attempt: 1 }, log, NOW).permitted, false);
  assert.equal(authorize(text, { kind: "case-attempt", case: 2, attempt: 1 }, log, NOW).permitted, false);
  const noProbes = JSON.stringify(
    auth({ id: "00000000-0000-4000-8000-000000000003", scope: { cases: [], harnesses: ["claude"], probes: false, maxAttemptsPerCase: 1 } }),
  );
  assert.equal(authorize(noProbes, { kind: "probe", harness: "claude", probe: "reads.scope" }, log, NOW).permitted, false);
});

test("R1 authorization: a use that can't be logged doesn't happen; an unreadable log refuses", () => {
  const text = JSON.stringify(auth());
  const failing: AuthorizationLog = {
    read: () => [],
    append: () => {
      throw Error("disk full");
    },
  };
  assert.equal(authorize(text, { kind: "case-attempt", case: 1, attempt: 1 }, failing, NOW).permitted, false);
  const unreadable: AuthorizationLog = {
    read: () => {
      throw Error("corrupt");
    },
    append: () => {},
  };
  assert.equal(authorize(text, { kind: "case-attempt", case: 1, attempt: 1 }, unreadable, NOW).permitted, false);
  // The file log: durable lines, and a malformed line fails closed.
  const dir = mkdtempSync(join(tmpdir(), "r1-auth-"));
  const path = join(dir, "uses.jsonl");
  const log = fileLog(path);
  assert.equal(authorize(text, { kind: "case-attempt", case: 1, attempt: 1 }, log, NOW).permitted, true);
  assert.equal(log.read().length, 1);
  writeFileSync(path, "garbage\n", { flag: "a" });
  assert.equal(authorize(text, { kind: "case-attempt", case: 2, attempt: 1 }, log, NOW).permitted, false);
});
