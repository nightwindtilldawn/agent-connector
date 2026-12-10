// What the Plan panel would show for the owner's own recent sessions (docs/run-plan.md). Reads Claude Code
// transcripts and Codex rollouts read-only, with the engine's plan readers, and prints counts only: never a
// prompt, step or heading. Re-run it after a harness update to see whether its planning records changed.
//
//   node experiments/run-plan-survey/survey.ts [days=10]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { claude, claudePrompt } from "../../src/agents/claude.ts";
import { codex, codexSpawn } from "../../src/agents/codex.ts";
import type { Agent } from "../../src/agents/types.ts";

const days = Number(process.argv[2] ?? 10);
const since = Date.now() - days * 24 * 60 * 60 * 1000;

function files(dir: string, match: (name: string) => boolean, depth: number): string[] {
  const found: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    // Claude's subagent transcripts sit below each session folder; they are not sessions of their own.
    if (e.isDirectory() && depth > 0 && e.name !== "subagents") found.push(...files(path, match, depth - 1));
    else if (e.isFile() && match(e.name) && statSync(path).mtimeMs >= since) found.push(path);
  }
  return found;
}

interface Tally {
  sessions: number;
  current: number;
  earlier: number;
  none: number;
  checklists: number;
  headings: number;
  runs: number;
  runsWithPlan: number;
  versions: Map<string, number>;
  tools: Map<string, number>;
}
const tally = (): Tally => ({ sessions: 0, current: 0, earlier: 0, none: 0, checklists: 0, headings: 0, runs: 0, runsWithPlan: 0, versions: new Map(), tools: new Map() });
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

function survey(agent: Agent, path: string, t: Tally) {
  const lines = readFileSync(path, "utf8").split("\n");
  let sessionId: string | undefined;
  let subordinate = false;
  let version = "unknown";
  for (const line of lines.slice(0, 20)) {
    try {
      const v = JSON.parse(line);
      if (agent === codex && v.type === "session_meta") {
        sessionId = v.payload?.id;
        subordinate = codexSpawn(v.payload) !== undefined || !!v.payload?.source?.subagent;
        version = `${v.payload?.originator} ${v.payload?.cli_version}`;
        break;
      }
      if (agent === claude && v.sessionId) {
        sessionId ??= v.sessionId;
        if (v.version) {
          version = `${v.entrypoint ?? "?"} ${v.version}`;
          break;
        }
      }
    } catch {}
  }
  if (!sessionId || subordinate) return;
  bump(t.versions, version);
  const reader = agent.planReader!(sessionId);
  let offset = 0;
  let lastRun: string | undefined;
  const runsWithPlan = new Set<string>();
  for (const line of lines) {
    const at = offset;
    offset += Buffer.byteLength(line, "utf8") + 1;
    if (!line.trim()) continue;
    let v;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (agent === claude && v.type === "user" && claudePrompt(v) && !v.isSidechain) bump(t.tools, "prompt origin: " + (v.origin?.kind ?? "none"));
    reader.read(v, at);
    const run = reader.plan.run;
    if (run && run.id !== lastRun) {
      t.runs++;
      lastRun = run.id;
    }
    if (run && (run.revisions.length || run.headings.length)) runsWithPlan.add(run.id);
  }
  t.runsWithPlan += runsWithPlan.size;
  const view = reader.plan.view();
  t.sessions++;
  const shown = view.plan ?? view.previous;
  if (view.plan) t.current++;
  else if (view.previous) t.earlier++;
  else t.none++;
  if (shown?.revisions.length) {
    t.checklists++;
    bump(t.tools, "checklist via " + shown.revisions.at(-1)!.via);
  }
  if (shown?.headings.length) t.headings++;
}

const report = (name: string, t: Tally) => {
  console.log(`\n${name}: ${t.sessions} top-level sessions changed in the last ${days} days`);
  console.log(`  latest run shows its own plan: ${t.current}; shows an earlier run's plan, marked: ${t.earlier}; nothing to show: ${t.none}`);
  console.log(`  plans shown with a checklist: ${t.checklists}; with running-summary headings: ${t.headings}`);
  console.log(`  runs: ${t.runs}, of which reported any plan: ${t.runsWithPlan}`);
  console.log("  harness versions (sessions):", Object.fromEntries(t.versions));
  if (t.tools.size) console.log("  details:", Object.fromEntries(t.tools));
};

const claudeTally = tally();
for (const f of files(join(config.claudeHome, "projects"), (n) => n.endsWith(".jsonl"), 1)) survey(claude, f, claudeTally);
report("Claude Code", claudeTally);
const codexTally = tally();
for (const f of files(join(config.codexHome, "sessions"), (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"), 4)) survey(codex, f, codexTally);
report("Codex", codexTally);
