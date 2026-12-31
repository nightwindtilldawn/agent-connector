// Inspect source only. Never import an experiment to decide whether it is a test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parseSync } from "vite";

// Standalone offline contracts, including three with embedded node:test cases. A change here needs a
// side-effect review. This list is for comparison only, never a set of commands to run.
const standalone = [
  "experiments/api-route-offline/requests.test.mjs",
  "experiments/billing-ledger-requests/architectures.test.mjs",
  "experiments/billing-ledger-requests/close-budget.test.mjs",
  "experiments/billing-ledger-requests/processes.test.mjs",
  "experiments/claude-qualification/native-file-guard.test.mjs",
  "experiments/claude-qualification/roots-relay.test.mjs",
  "experiments/claude-qualification/subscription-preflight.test.mjs",
  "experiments/claude-qualification/worker-workspace.test.mjs",
  "experiments/claude-qualification/working-session-memory.test.mjs",
  "experiments/claude-qualification/working-session-task.test.mjs",
  "experiments/claude-qualification/workspace-script.test.mjs",
  "experiments/compatibility-cost/measure.mjs",
  "experiments/grok-acp/trial-environment.test.mjs",
  "experiments/provider-qualification/api-settlement.mjs",
  "experiments/provider-qualification/route-evidence.mjs",
  // Pure parser fixtures. Run once with the gallery in the source job (npm run test:design).
  "experiments/ui-components/audit.test.mjs",
];

/** Compare the two file selections and require the CI matrix to run every part exactly once. */
export function selection(files: string[], local: string, workflow: string) {
  const localGlob = /^node test\/run\.ts --test "([^"]+)"$/.exec(local);
  const ci = /^\s*run: node test\/run\.ts --test --test-shard=\$\{\{ matrix\.part \}\}\/(\d+) "([^"]+)"\s*$/m.exec(workflow);
  const matrix = /^\s*part:\s*\[([\d, ]+)\]\s*$/m.exec(workflow);
  assert.ok(localGlob && ci && matrix, "Update test/inventory.ts to read both test commands and the shard matrix.");
  const parts = matrix[1]
    .split(",")
    .map(Number)
    .sort((a, b) => a - b);
  assert.ok(parts.length === Number(ci[1]) && parts.every((part, i) => part === i + 1), "CI must run each test shard once");
  const matching = (glob: string) => files.filter((file) => posix.matchesGlob(file, glob)).sort();
  const selected = matching(localGlob[1]);
  assert.ok(selected.length > 0, "The local test selection is empty");
  assert.deepEqual(matching(ci[2]), selected, "Local and CI test selections differ");
  return selected;
}

/** Literal module imports, excluding type-only declarations. Test helpers can also be scripts run by path. */
function imports(file: string, source: string) {
  const parsed = parseSync(file, source);
  assert.equal(parsed.errors.length, 0, `Cannot inventory ${file}`);
  const { staticImports, dynamicImports } = parsed.module;
  const paths = staticImports.filter((i) => !i.entries.length || i.entries.some((e) => !e.isType)).map((i) => i.moduleRequest.value);
  for (const { moduleRequest: request } of dynamicImports) {
    const literal = /^["']([^"']+)["'](?: as string)?$/.exec(source.slice(request.start, request.end));
    if (literal) paths.push(literal[1]);
  }
  return paths;
}

export function inventory(files: string[], read: (path: string) => string, expected = standalone) {
  const selected = new Set(selection(files, JSON.parse(read("package.json")).scripts.test, read(".github/workflows/ci.yml")));
  const fixtures = new Set<string>();
  const shell = new Set<string>();
  const contracts = new Set(files.filter((path) => /(^|\/)(?:(?:test|spec)(?:-[^/]+)?|[^/]+\.(?:test|spec))\.[^/]+$/.test(path)));
  for (const file of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const source = read(file);
    if (!selected.has(file) && !source.includes("node:test")) continue;
    const paths = imports(file, source);
    if (paths.includes("node:test") || /\brequire\(\s*["']node:test["']\s*\)/.test(source)) contracts.add(file);
    if (!selected.has(file)) continue;
    const relative = (path: string) => posix.join(posix.dirname(file), path);
    for (const path of paths) if (path.startsWith(".")) fixtures.add(relative(path));
    for (const [, script] of source.matchAll(/new URL\(["'](\.[^"']+\.test\.ps1)["'], import\.meta\.url\)/g)) shell.add(relative(script));
  }
  const omitted = [...contracts].filter((file) => !selected.has(file) && !fixtures.has(file) && !shell.has(file)).sort();
  assert.deepEqual(omitted, expected, "Classify omitted tests in test/inventory.ts after reviewing their side effects");
  const experiments = (path: string) => path.startsWith("experiments/");
  const manual = files.filter((path) => experiments(path) && /\.(?:[cm]?[jt]sx?|ps1)$/.test(path) && !contracts.has(path) && !fixtures.has(path));
  return { selected: [...selected], imported: [...fixtures].filter(experiments).sort(), shell: [...shell].sort(), standalone: omitted, manual: manual.sort() };
}

export function checkoutInventory() {
  const root = join(import.meta.dirname, "..");
  const paths = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", windowsHide: true });
  const files = paths.split("\0").filter((path) => path && lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile());
  return inventory(files, (path) => readFileSync(join(root, path), "utf8"));
}

if (import.meta.main) {
  const result = checkoutInventory();
  console.log(JSON.stringify(process.argv.includes("--check") ? Object.fromEntries(Object.entries(result).map(([k, v]) => [k, v.length])) : result, null, 2));
}
