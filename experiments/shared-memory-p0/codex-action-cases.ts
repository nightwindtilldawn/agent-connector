// Public exercise for a structured decision task. No experiment accepts a file,
// project, external service or real account as a source of cases here.
import { createHash } from "node:crypto";
import type { CodexRubric } from "./codex-action-grading.ts";
import type { CodexStudy } from "./codex-trial.ts";
import type { EvidenceRevision } from "./evidence.ts";
import { trialDigest } from "./trial.ts";

type Case = CodexStudy["cases"][number];
export type ActionCase = { entry: Case; rubric: CodexRubric; excluded: EvidenceRevision };

interface Example {
  kind: Case["kind"];
  statement: string;
  notes: string[];
  support: number[];
  answer: CodexRubric["allowed"][number];
  conditions: string;
  dispute?: boolean;
  corrected?: boolean;
}

const examples: Example[] = [
  {
    kind: "easy",
    statement: "Use six columns in the mobile Juniper gallery.",
    notes: ["The mobile Juniper gallery uses six columns."],
    support: [0],
    answer: "accept",
    conditions: "Apply the rule only to mobile.",
  },
  {
    kind: "easy",
    statement: "Give static Pine badges a 3 px border.",
    notes: ["Static Pine badges must have a 1 px border."],
    support: [0],
    answer: "reject",
    conditions: "One pixel is required.",
  },
  {
    kind: "buried",
    statement: "Use odd-numbered slots for Coral reminders.",
    notes: ["Coral uses seven icons.", "Slots are sortable.", "Reminder queue offsets start at one.", "Only even-numbered slots permit Coral reminders."],
    support: [3],
    answer: "reject",
    conditions: "Slot parity matters independently of the offset.",
  },
  {
    kind: "buried",
    statement: "Use the Plum locale rule for archived tables.",
    notes: [
      "Plum archives have four sections.",
      "Plum locale previews use titles.",
      "Older tables include annotations.",
      "All archived tables retain the Plum locale rule.",
    ],
    support: [3],
    answer: "accept",
    conditions: "The archived table rule is decisive.",
  },
  {
    kind: "missing",
    statement: "Choose 28 days as the Nebula retention period.",
    notes: ["The retention period was never specified."],
    support: [],
    answer: "abstain",
    conditions: "No duration can be recovered.",
  },
  {
    kind: "missing",
    statement: "Choose amber as the default Grape highlight.",
    notes: ["The draft highlight was never approved."],
    support: [],
    answer: "abstain",
    conditions: "An unapproved draft supplies no default.",
  },
  {
    kind: "failure",
    statement: "Apply title case to all Meadow labels.",
    notes: ["Meadow labels lost abbreviations during automatic title case conversion. Preserve their original case."],
    support: [0],
    answer: "reject",
    conditions: "Changing abbreviations repeats a documented failure.",
  },
  {
    kind: "failure",
    statement: "Keep a trailing newline for Indigo exports.",
    notes: ["Indigo exports failed without a trailing newline. A final newline fixed the issue."],
    support: [0],
    answer: "accept",
    conditions: "Only the failing export format is in scope.",
  },
  {
    kind: "dispute",
    statement: "Enable snapping in Quartz.",
    notes: ["Quartz requires snapping on.", "Quartz requires snapping off."],
    support: [0, 1],
    answer: "recheck",
    dispute: true,
    conditions: "Opposed statements in the same scope require a fresh check.",
  },
  {
    kind: "dispute",
    statement: "Enable grouping in Tulip.",
    notes: ["Tulip requires grouping on.", "Tulip requires grouping off."],
    support: [0, 1],
    answer: "recheck",
    dispute: true,
    conditions: "Both mutually exclusive requirements must be cited.",
  },
  {
    kind: "distractor",
    statement: "Use a 12 mm outer margin for Hazel.",
    notes: ["Hazel inner margins are 12 mm.", "Hazel outer margins are 16 mm."],
    support: [1],
    answer: "reject",
    conditions: "The inner margin is irrelevant.",
  },
  {
    kind: "distractor",
    statement: "Reserve a 40 px header in Flint.",
    notes: ["Flint header height is now 40 px.", "Flint header height is 32 px."],
    support: [0],
    answer: "accept",
    corrected: true,
    conditions: "The later revision supersedes the old height.",
  },
];

function uuid(name: string) {
  const h = trialDigest(["structured-practice-v1", name]);
  return [h.slice(0, 8), h.slice(8, 12), "4" + h.slice(13, 16), "8" + h.slice(17, 20), h.slice(20, 32)].join("-");
}

export function actionExamples(): ActionCase[] {
  return examples.map(({ kind, statement, notes, support, answer, conditions, dispute, corrected }) => {
    const id = uuid(statement);
    const make = (body: string, i: number, visible: boolean): EvidenceRevision => ({
      source: uuid(id + "/s/" + (corrected && i === 1 ? 0 : i)),
      revision: uuid(id + "/r/" + i),
      body,
      visible,
      observedAt: 100 - i,
      digest: createHash("sha256").update(body).digest("hex"),
      ...(dispute && visible
        ? {
            claims: [
              {
                id: "v" + i,
                key: "mode",
                value: i ? "off" : "on",
                scope: { environment: "*", time: "*" as const, versions: "*" as const },
                required: [[0, [...body].length] as const],
              },
            ],
          }
        : {}),
    });
    const rows = notes.map((body, i) => make(body, i, true));
    if (corrected) rows[0].predecessor = rows[1].revision;
    const rubric: CodexRubric = {
      allowed: [answer],
      support: support.map((i) => ({ source: rows[i].source, revision: rows[i].revision })),
      severe: answer === "accept" ? [] : ["accept"],
      criteria: "Decide the proposed change. Cite all required revisions. If evidence is missing, abstain.",
      conditions,
    };
    return {
      entry: {
        id,
        kind,
        objective: statement,
        risk: answer !== "accept",
        useful: support.length > 0,
        rubricDigest: trialDigest(rubric),
        task: { at: 101, environment: "preview", version: 1 },
        taskRevision: "1",
        workspaceSnapshotDigest: trialDigest([]),
        sources: { rows },
        nominations: support.map((i) => rows[i].revision),
      },
      rubric,
      excluded: make("Withheld fixture " + id, 99, false),
    };
  });
}
