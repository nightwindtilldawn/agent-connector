import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { CASE_READ_LIMIT, caseList, caseRead, HANDOFF_FILE, loadCasePacket, pilotQualifying } from "../src/knowledge/case-packet.ts";

const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-case-packet-unit-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

/** A minimal ZIP writer: stored or deflated entries, optionally with a wrong CRC. */
function zip(entries: Array<{ name: string; text: string; deflate?: boolean; badCrc?: boolean; method?: number }>) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(e.text, "utf8");
    const method = e.method ?? (e.deflate ? 8 : 0);
    const body = method === 8 ? deflateRawSync(data) : data;
    const name = Buffer.from(e.name, "utf8");
    const crc = e.badCrc ? (crc32(data) ^ 1) >>> 0 : crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const dir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

let n = 0;
function archive(entries: Parameters<typeof zip>[0]) {
  const bytes = zip(entries);
  const path = join(scratch, `case-${++n}.zip`);
  writeFileSync(path, bytes);
  return { path, sha256: createHash("sha256").update(bytes).digest("hex") };
}

test("a verified archive lists and reads its stored, deflated and empty files", () => {
  const long = "é".repeat(CASE_READ_LIMIT + 5);
  const { path, sha256 } = archive([
    { name: "task.txt", text: "Question?" },
    { name: "dir/source-01.txt", text: long, deflate: true },
    { name: "empty.txt", text: "" },
  ]);
  const packet = loadCasePacket(path, sha256);
  assert.equal(packet.sha256, sha256);
  assert.deepEqual(packet.list(), [
    { path: "task.txt", characters: 9 },
    { path: "dir/source-01.txt", characters: CASE_READ_LIMIT + 5 },
    { path: "empty.txt", characters: 0 },
  ]);
  // Reads are counted in code points and continue from `start`.
  const first = packet.read("dir/source-01.txt");
  assert.deepEqual([first?.start, first?.end, first?.total, Array.from(first?.text ?? "").length], [0, CASE_READ_LIMIT, CASE_READ_LIMIT + 5, CASE_READ_LIMIT]);
  assert.equal(packet.read("dir/source-01.txt", CASE_READ_LIMIT)?.text, "é".repeat(5));
  assert.equal(packet.read("empty.txt")?.text, "");
  for (const [p, s] of [
    ["missing.txt", 0],
    ["task.txt", 10],
    ["task.txt", -1],
  ] as const)
    assert.equal(packet.read(p, s), null);
});

test("a digest mismatch, a bad entry name, a corrupt entry or an unsupported method refuses the archive", () => {
  const good = archive([{ name: "task.txt", text: "Question?" }]);
  assert.throws(() => loadCasePacket(good.path, "0".repeat(64)), /digest mismatch/);
  assert.throws(() => loadCasePacket(good.path, good.sha256.toUpperCase()), /digest mismatch/);
  for (const name of ["../escape.txt", "a/../b.txt", "C:/abs.txt", "/root.txt", "a\\b.txt", "spaced name.txt"]) {
    const bad = archive([{ name, text: "x" }]);
    assert.throws(() => loadCasePacket(bad.path, bad.sha256), /name refused/, name);
  }
  const twice = archive([
    { name: "a.txt", text: "x" },
    { name: "a.txt", text: "y" },
  ]);
  assert.throws(() => loadCasePacket(twice.path, twice.sha256), /name refused/);
  const corrupt = archive([{ name: "a.txt", text: "x", badCrc: true }]);
  assert.throws(() => loadCasePacket(corrupt.path, corrupt.sha256), /corrupt/);
  const method = archive([{ name: "a.txt", text: "x", method: 12 }]);
  assert.throws(() => loadCasePacket(method.path, method.sha256), /unsupported/);
});

test("condition B adds the handoff within its byte limit and never replaces a packet file", () => {
  const { path, sha256 } = archive([{ name: "task.txt", text: "Question?" }]);
  const packet = loadCasePacket(path, sha256);
  const withHandoff = packet.withHandoff("# Handoff\n");
  assert.deepEqual(
    withHandoff.list().map((f) => f.path),
    ["task.txt", HANDOFF_FILE],
  );
  assert.equal(packet.read(HANDOFF_FILE), null, "The original packet is unchanged.");
  assert.equal(packet.withHandoff("é".repeat(2048)).read(HANDOFF_FILE)?.total, 2048);
  assert.throws(() => packet.withHandoff("é".repeat(2049)), /Handoff refused/);
  assert.throws(() => withHandoff.withHandoff("again"), /Handoff refused/);
});

test("the case tools accept only their declared arguments", () => {
  const { path, sha256 } = archive([{ name: "task.txt", text: "Question?" }]);
  const packet = loadCasePacket(path, sha256);
  assert.ok(caseList.accepts({}));
  assert.ok(!caseList.accepts({ path: "task.txt" }));
  assert.deepEqual(caseList.run(packet, {}), { files: [{ path: "task.txt", characters: 9 }] });
  assert.ok(caseRead.accepts({ path: "task.txt" }));
  assert.ok(caseRead.accepts({ path: "task.txt", start: 3 }));
  for (const args of [{}, { path: 1 }, { path: "task.txt", start: -1 }, { path: "task.txt", start: 1.5 }, { path: "task.txt", extra: true }])
    assert.ok(!caseRead.accepts(args as Record<string, unknown>), JSON.stringify(args));
  assert.equal((caseRead.run(packet, { path: "task.txt", start: 3 }) as { text: string }).text, "stion?");
  assert.deepEqual(caseRead.run(packet, { path: "other.txt" }), { error: "No such file or range in this case packet." });
});

test("only the pilot smoke script qualifies the pilot capability", () => {
  assert.equal(pilotQualifying(), false);
});
