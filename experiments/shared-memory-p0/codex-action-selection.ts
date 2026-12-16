// Independent H selection takes place before the seed draw. No scoring or
// transport here. Only the return value of selectorView may leave the controller.
import { z } from "zod";
import type { ActionCase } from "./codex-action-cases.ts";
import { openActionLookup } from "./codex-action-lookup.ts";
import { prepareEvidence } from "./evidence.ts";
import { trialDigest } from "./trial.ts";

type Unselected = Omit<ActionCase, "entry"> & { entry: Omit<ActionCase["entry"], "nominations"> };

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid Codex selector handoff");
}
function project({ entry, excluded }: Unselected) {
  const { objective, task, taskRevision, workspaceSnapshotDigest, sources } = entry;
  const probe = openActionLookup({ task, sources, excluded });
  probe.close();
  check(
    typeof objective === "string" &&
      objective.trim() &&
      objective.isWellFormed() &&
      typeof taskRevision === "string" &&
      taskRevision.trim() &&
      workspaceSnapshotDigest === trialDigest([]),
  );
  const item = { objective, task, taskRevision, workspaceSnapshotDigest, sources };
  return { key: trialDigest(item), ...item };
}

export function selectorView(cases: readonly Unselected[]) {
  const rows = structuredClone(cases).map(project);
  check(rows.length === 12 && new Set(rows.map((r) => r.key)).size === 12);
  return rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const choice = z.strictObject({
  key: z.string().regex(/^[0-9a-f]{64}$/),
  nominations: z.array(z.uuidv4()),
  selectionMs: z.int().nonnegative(),
});
const sheet = z.strictObject({
  selector: z.string().trim().min(1),
  choices: z.array(choice).length(12),
});
export type SelectionSheet = z.infer<typeof sheet>;

// The original case and response commitments are retained outside this function.
// Digest comparison cannot verify who made a selection or how long they took.
export function acceptSelection(
  cases: readonly Unselected[],
  submitted: SelectionSheet,
  retained: { cases: string; view: string; sheet: string; selector: string },
) {
  const frozen = structuredClone(cases);
  const view = selectorView(frozen);
  const result = sheet.safeParse(submitted);
  check(result.success && trialDigest(submitted) === trialDigest(result.data) && result.data.selector === retained.selector);
  check(trialDigest(frozen) === retained.cases && trialDigest(view) === retained.view && trialDigest(result.data) === retained.sheet);
  const choices = new Map(result.data.choices.map((r) => [r.key, r]));
  check(choices.size === view.length);
  return frozen.map(({ entry, rubric, excluded }) => {
    const key = trialDigest({
      objective: entry.objective,
      task: entry.task,
      taskRevision: entry.taskRevision,
      workspaceSnapshotDigest: entry.workspaceSnapshotDigest,
      sources: entry.sources,
    });
    const selection = choices.get(key);
    check(selection && entry.rubricDigest === trialDigest(rubric));
    const current = new Set(prepareEvidence(entry.sources, entry.task).visible.map((r) => r.revision));
    const { nominations, selectionMs } = selection;
    check(new Set(nominations).size === nominations.length && nominations.every((revision) => current.has(revision)));
    return { entry: { ...entry, nominations }, rubric, excluded, selectionMs };
  });
}

export function practiceSelection(input: readonly ActionCase[]) {
  const cases = input.map(({ entry: { nominations: _, ...entry }, rubric, excluded }) => ({ entry, rubric, excluded }));
  const view = selectorView(cases);
  const selector = "practice-selector";
  const choices = cases.map((c, i) => ({ key: project(c).key, nominations: [...input[i].entry.nominations], selectionMs: 0 }));
  const response = { selector, choices };
  const retained = { cases: trialDigest(cases), view: trialDigest(view), sheet: trialDigest(response), selector };
  return { selected: acceptSelection(cases, response, retained), retained };
}
