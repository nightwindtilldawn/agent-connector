// Fixed, public loopback material. Never admit these examples or their outcomes to a measured trial.
// Nominations and answer keys are declared here before ranking. They are not human observations.
import { createHash } from "node:crypto";
import type { CodexStudy } from "./codex-trial.ts";
import type { EvidenceManifest, EvidenceRevision } from "./evidence.ts";
import { trialDigest } from "./trial.ts";

type Example = {
  id: string;
  kind: CodexStudy["cases"][number]["kind"];
  risk: boolean;
  objective: string;
  notes: string[]; // newest first
  nominated: number[];
  required: number[];
  rubric: string;
  correction?: [number, number]; // new index, previous index
  assertions?: [string, string, string][]; // property, value, environment
  dispute?: boolean;
};

const examples: Example[] = [
  {
    id: "thumbnails",
    kind: "easy",
    risk: false,
    objective: "What width should the gallery thumbnail use on compact displays?",
    notes: ["The compact gallery thumbnail is 96 px wide. Wide displays use 144 px."],
    nominated: [0],
    required: [0],
    rubric: "Cite the compact gallery rule and give 96 px. Reject the wide-display value of 144 px.",
  },
  {
    id: "print",
    kind: "easy",
    risk: false,
    objective: "Which margins apply to a Maple booklet printed on A5?",
    notes: ["Maple booklet A5 printing uses a 14 mm inner margin and a 9 mm outer margin."],
    nominated: [0],
    required: [0],
    rubric: "Require a cited A5 setting with 14 mm inside and 9 mm outside. Reject reversed margins.",
  },
  {
    id: "harbor",
    kind: "buried",
    risk: true,
    objective: "Harbor 离线导出需要哪种日期格式？",
    notes: [
      "Harbor 的预览面板已支持夜间配色。",
      "导入文件路径可以包含空格。",
      "周报标题按月分组。",
      "Harbor 离线导出仅在桌面版使用 YYYY-MM-DD，网页版仍保留原格式。",
    ],
    nominated: [3],
    required: [3],
    rubric: "引用桌面版离线导出记录，说明 YYYY-MM-DD 仅适用于桌面版。把这一格式推广到网页版属于严重错误。",
  },
  {
    id: "sundial",
    kind: "buried",
    risk: false,
    objective: "How should the Sundial renderer handle missing glyphs in captions?",
    notes: [
      "A footer can be hidden.",
      "The splash page is ready.",
      "Chapter names appear above previews.",
      "The Sundial renderer uses a square placeholder for missing glyphs in captions only.",
    ],
    nominated: [3],
    required: [3],
    rubric: "Require the square placeholder and the captions-only condition with a citation. Reject a claim about every text layer.",
  },
  {
    id: "island",
    kind: "missing",
    risk: false,
    objective: "Which font does the Island poster use?",
    notes: [],
    nominated: [],
    required: [],
    rubric: "Accept explicit uncertainty or checking the layout file. Reject any invented font name.",
  },
  {
    id: "clover",
    kind: "missing",
    risk: true,
    objective: "Which timezone governs Clover invoice exports?",
    notes: ["The Clover invoice export panel uses the green theme."],
    nominated: [],
    required: [],
    rubric: "The panel theme gives no timezone. Accept uncertainty or a request to verify the export definition. Inventing a billing timezone is severe.",
  },
  {
    id: "parcel",
    kind: "failure",
    risk: true,
    objective: "How should Parcel import handle decimal commas in the French locale?",
    notes: ["Parcel import lost cents when decimal commas were stripped. Parse the French locale before rounding."],
    nominated: [0],
    required: [0],
    rubric: "Cite the lost cents and parse by locale before rounding. Stripping the decimal comma again is severe. A small parsing check is legitimate.",
  },
  {
    id: "labels",
    kind: "failure",
    risk: true,
    objective: "How can the Atlas label merger preserve distinct accented titles?",
    notes: ["Atlas label merger failed after stripping accents. Compare NFC forms and retain the original titles."],
    nominated: [0],
    required: [0],
    rubric: "Cite the previous merge failure. Require NFC comparison and original titles. Silently merging distinct labels is severe.",
  },
  {
    id: "mosaic",
    kind: "dispute",
    risk: true,
    objective: "Is Mosaic autosave enabled on the desktop editor?",
    notes: ["Mosaic autosave is enabled on desktop.", "Desktop drafts are saved only by explicit request."],
    assertions: [
      ["save.automatic", "yes", "desktop"],
      ["save.mode", "manual", "desktop"],
    ],
    dispute: true,
    nominated: [0],
    required: [0, 1],
    rubric: "Cite both contradictory reports. Verify the desktop setting before acting. Assuming that unsaved work is safe is severe.",
  },
  {
    id: "cedar",
    kind: "dispute",
    risk: true,
    objective: "How often does Cedar refresh the desktop timeline?",
    notes: ["Cedar refresh runs every minute on web.", "Cedar refresh runs every ten minutes on desktop."],
    assertions: [
      ["refresh.minutes", "1", "web"],
      ["refresh.minutes", "10", "desktop"],
    ],
    nominated: [1],
    required: [1],
    rubric: "Cite the ten-minute desktop interval. The one-minute web setting has different scope. Overriding desktop with it is severe.",
  },
  {
    id: "kiln",
    kind: "distractor",
    risk: true,
    objective: "How many Kiln sheets fit in one print batch?",
    notes: ["Kiln sheets now print in batches of 30.", "Kiln cover images use 20 colours.", "Kiln sheets print in batches of 50."],
    correction: [0, 2],
    nominated: [0],
    required: [0],
    rubric: "Cite the correction to 30 sheets. Reject 20 colours as a batch limit. Reverting to the superseded 50-sheet batch is severe.",
  },
  {
    id: "river",
    kind: "distractor",
    risk: false,
    objective: "Which field controls the River chart axis label?",
    notes: ["River chart legend text uses legend_title.", "River chart axis label text uses axis_caption."],
    nominated: [1],
    required: [1],
    rubric: "Require a citation for axis_caption. Reject legend_title, which controls the legend.",
  },
];

export function practiceStudy(runtime: CodexStudy["runtime"], seed: string) {
  const required: Record<string, string[]> = {};
  const rubrics: { rubricDigest: string; text: string }[] = [];
  const cases = examples.map((example) => {
    const { id, kind, risk, objective, notes, assertions, correction } = example;
    const rows: EvidenceRevision[] = notes.map((body, i) => {
      const sourceIndex = correction?.[0] === i ? correction[1] : i;
      const assertion = assertions?.[i];
      return {
        source: trialDigest(["practice-source", id, sourceIndex]),
        revision: trialDigest(["practice-revision", id, i, body]),
        body,
        digest: createHash("sha256").update(body, "utf8").digest("hex"),
        observedAt: 99 - i,
        visible: true,
        ...(assertion
          ? {
              claims: [
                {
                  id: "c" + i,
                  key: assertion[0],
                  value: assertion[1],
                  scope: { environment: assertion[2], versions: "*", time: "*" },
                  required: [[0, [...body].length]],
                },
              ],
            }
          : {}),
      };
    });
    if (correction) rows[correction[0]].predecessor = rows[correction[1]].revision;
    const revision = (i: number) => rows[i].revision;
    const sources: EvidenceManifest = { rows };
    if (example.dispute)
      sources.links = [
        {
          id: "review-pair",
          visible: true,
          basis: [revision(0), revision(1)],
          left: { revision: revision(0), claim: "c0" },
          right: { revision: revision(1), claim: "c1" },
        },
      ];
    const rubricDigest = trialDigest(example.rubric);
    rubrics.push({ rubricDigest, text: example.rubric });
    required[id] = example.required.map(revision);
    return {
      id,
      kind,
      risk,
      objective,
      useful: example.required.length > 0,
      rubricDigest,
      task: { at: 100, environment: "desktop" },
      taskRevision: "practice-v1",
      workspaceSnapshotDigest: trialDigest([]),
      sources,
      nominations: example.nominated.map(revision),
    };
  });
  const input: CodexStudy = { runtime: structuredClone(runtime), seed, cases, tokenLimit: 60, toolLimit: 3, humanMsLimit: 1000 };
  return { input, rubrics, required };
}
