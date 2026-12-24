// Links inside the repository lead somewhere: relative links and heading anchors
// in every Markdown file, and the docs/*.md paths that comments in the code name.
// Links to other sites aren't checked, so the test needs no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

/** Tracked files, and new ones not ignored: what a commit would carry. */
function repositoryFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: 1 << 26 });
  return out.split("\0").filter((f) => f && existsSync(f)); // not those deleted in the working tree
}

/** The lines of a Markdown file that are text: a fenced code block's lines come back empty. */
function textLines(markdown: string): string[] {
  let fenced = false;
  return markdown.split("\n").map((line) => {
    const fence = /^\s*(```|~~~)/.test(line);
    if (fence) fenced = !fenced;
    return fence || fenced ? "" : line;
  });
}

/** The anchors GitHub gives a file's headings, a repeated heading numbered from 1. */
function anchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const line of textLines(markdown)) {
    const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    const repeats = seen.get(slug) ?? 0;
    seen.set(slug, repeats + 1);
    out.add(repeats ? `${slug}-${repeats}` : slug);
  }
  return out;
}

const LINK = /\]\(<?([^)>\s]+)>?(?:\s+"[^"]*")?\)|(?:src|href)="([^"]+)"/g;
/** A line without its `code`: what stands there is an example, not a link. */
const prose = (line: string) => line.replace(/`[^`]*`/g, "");
const CODE = /^(src|web\/src|app|hooks)\/.*\.(ts|tsx|mjs|cjs|css)$/;

/** Every link in `files` that leads nowhere, as "file:line: target". */
function deadLinks(files: string[], read: (file: string) => string): string[] {
  const known = new Set(files);
  for (const file of files) for (let dir = posix.dirname(file); dir !== "."; dir = posix.dirname(dir)) known.add(dir);
  const headings = new Map<string, Set<string>>();
  const headingsOf = (file: string) => {
    let found = headings.get(file);
    if (!found) {
      found = anchors(read(file));
      headings.set(file, found);
    }
    return found;
  };
  const dead: string[] = [];
  for (const file of files) {
    if (file.endsWith(".md")) {
      textLines(read(file)).forEach((line, i) => {
        for (const match of prose(line).matchAll(LINK)) {
          const link = match[1] ?? match[2];
          if (/^[a-z][a-z+.-]*:/i.test(link)) continue; // another site
          const [path, anchor] = link.split("#").map(decodeURIComponent);
          const target = path ? posix.join(posix.dirname(file), path).replace(/\/$/, "") : file;
          if (target !== "." && !known.has(target)) dead.push(`${file}:${i + 1}: ${link} (no such file)`);
          else if (anchor && target.endsWith(".md") && !headingsOf(target).has(anchor.toLowerCase())) dead.push(`${file}:${i + 1}: ${link} (no such heading)`);
        }
      });
    } else if (CODE.test(file)) {
      read(file)
        .split("\n")
        .forEach((line, i) => {
          for (const [path] of prose(line).matchAll(/\bdocs\/[\w./-]+\.md\b/g)) if (!known.has(path)) dead.push(`${file}:${i + 1}: ${path} (no such file)`);
        });
    }
  }
  return dead;
}

test("a dead link, a dead anchor and a dead path in a comment are each found", () => {
  const files: Record<string, string> = {
    "README.md": "[a](docs/a.md) [b](docs/a.md#two-words) [c](docs/a.md#same-1) [d](docs/) [e](https://example.com/x.md)\n[gone](docs/b.md)",
    "docs/a.md": "# Two `words`\n## Same\n## Same\n[up](../README.md) [here](#same)\n`[code](x.md)`\n```\n[code](y.md)\n```\n[gone](#three)",
    "src/a.ts": "// docs/a.md §1\n// docs/c.md §2\n// such as `docs/d.md`",
  };
  assert.deepEqual(
    deadLinks(Object.keys(files), (f) => files[f]),
    ["README.md:2: docs/b.md (no such file)", "docs/a.md:9: #three (no such heading)", "src/a.ts:2: docs/c.md (no such file)"],
  );
});

test("every link inside the repository leads somewhere", () => {
  const dead = deadLinks(repositoryFiles(), (f) => readFileSync(f, "utf8"));
  assert.deepEqual(dead, [], `Links that lead nowhere:\n${dead.join("\n")}`);
});
