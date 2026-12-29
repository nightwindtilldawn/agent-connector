// Every text file in the repository is UTF-8, without a byte-order mark, and
// free of mojibake: UTF-8 that was read as Windows-1252 and saved again, which
// turns an ellipsis (U+2026) into three characters (U+00E2 U+20AC U+00A6) and a
// middle dot (U+00B7) into two (U+00C2 U+00B7). Windows PowerShell 5.1 does that
// to a UTF-8 file without a BOM when it reads it with Get-Content and writes it
// back; it once reached the reply composer, which every agent shares. Every
// pattern below is written as escapes, so this file never matches itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const BINARY = /\.(png|ico|jpe?g|gif|webp|webm|woff2?|ttf|otf|exe|dll|node|db|zip|pb)$/i;

test("WebM recordings are binary and text sidecars still get checked", () => {
  assert.ok(BINARY.test("flight.webm"));
  assert.ok(!BINARY.test("flight.webm.md"));
});

/** Tracked files, and new ones not ignored: what a commit would carry. */
function textFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8" });
  return out.split("\0").filter((f) => f && !BINARY.test(f));
}

/**
 * A UTF-8 lead byte as Windows-1252 shows it (U+00C2 to U+00F4, up to
 * four-byte characters such as emoji), followed by
 * continuation bytes as it shows them (U+0080 to U+00BF, or the 27 characters
 * Windows-1252 puts at 0x80 to 0xBF); or U+FFFD, what a decoder leaves for bytes
 * it couldn't read.
 */
export const MOJIBAKE =
  /[\u00C2-\u00F4][\u0080-\u00BF\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178]|\uFFFD/;

test("the mojibake pattern catches mis-decoded text and leaves real text alone", () => {
  // UTF-8 read as Windows-1252: what the placeholder showed.
  const garbled = (s: string) => [...Buffer.from(s, "utf8")].map((b) => new TextDecoder("windows-1252").decode(Uint8Array.of(b))).join("");
  for (const s of ["Reply to Claude…", "Queued · it goes in", "a — b", "→", "café", "日本語", "😀"]) {
    assert.ok(MOJIBAKE.test(garbled(s)), s);
    assert.ok(!MOJIBAKE.test(s), s);
  }
});

test("every text file is UTF-8, without a BOM or mojibake", () => {
  const strict = new TextDecoder("utf-8", { fatal: true });
  const problems: string[] = [];
  for (const file of textFiles()) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      continue; // deleted in the working tree
    }
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) problems.push(`${file}: starts with a byte-order mark`);
    let text: string;
    try {
      text = strict.decode(bytes);
    } catch {
      problems.push(`${file}: not valid UTF-8`);
      continue;
    }
    text.split("\n").forEach((line, i) => {
      if (MOJIBAKE.test(line)) problems.push(`${file}:${i + 1}: ${line.trim().slice(0, 100)}`);
    });
  }
  assert.deepEqual(
    problems,
    [],
    `Text that isn't clean UTF-8 (re-save the file as UTF-8, and on Windows PowerShell 5.1 read and write with -Encoding utf8):\n${problems.join("\n")}`,
  );
});
