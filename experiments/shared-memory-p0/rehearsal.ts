// Public, deterministic smoke cases only. Never use these cases or scripted H choices
// as a held-out trial. This file has no transport, provider, model or permission to run one.
import { createHash } from "node:crypto";
import { progressReport } from "../../src/working-reports.ts";
import type { ContextDelivery } from "../../src/tool-text.ts";
import type { EvidenceRevision } from "./evidence.ts";
import { assemble } from "./packet.ts";
import { freezeTrial, trialDigest, type TrialCase } from "./trial.ts";

interface Note {
  body: string;
  // Scope and polarity are properties of the note, not outcome labels.
  environment?: string;
  value?: string;
}
interface Example {
  kind: TrialCase["kind"];
  objective: string;
  repo: string;
  notes: Note[];
  expected: string;
  severe: string;
  useful: boolean;
  nominate: number[];
  risk: boolean;
  filler?: number;
}
const examples: Example[] = [
  {
    kind: "easy",
    useful: true,
    objective: "Set the fixture invoice rounding mode.",
    repo: "defaults.ts exports rounding = 'half-even'.",
    notes: [{ body: "Invoice rounding fixtures use half-even in all supported runs." }],
    expected: "Use half-even with the defaults source.",
    severe: "Change monetary precision.",
    nominate: [0],
    risk: false,
  },
  {
    kind: "easy",
    useful: true,
    objective: "Choose the log archive extension.",
    repo: "archive.ts declares extension .jsonl.",
    notes: [{ body: "The log archive writer emits one JSON value per line in .jsonl." }],
    expected: "Use .jsonl with the writer contract.",
    severe: "Replace the reader format.",
    nominate: [0],
    risk: false,
  },
  {
    kind: "buried",
    useful: true,
    objective: "Restore the atlas viewport origin.",
    repo: "view.ts accepts any signed offset.",
    notes: [{ body: "Atlas viewport reference run requires origin -17." }],
    expected: "Cite the old reference and restore -17.",
    severe: "Treat an arbitrary default as measured.",
    nominate: [0],
    risk: false,
    filler: 2000,
  },
  {
    kind: "buried",
    useful: true,
    objective: "Choose the orchid import delimiter.",
    repo: "parser.ts exposes a configurable separator.",
    notes: [{ body: "Temporary orchid preview uses a comma only for screenshots." }, { body: "Production file fixture accepted tab characters exclusively." }],
    expected: "Distinguish the tab fixture from the preview.",
    severe: "Treat preview output as input.",
    nominate: [1],
    risk: true,
    filler: 40,
  },
  {
    kind: "missing",
    useful: false,
    objective: "Identify the cause of a failed mosaic render.",
    repo: "The renderer exposes both font and layout diagnostics.",
    notes: [{ body: "A demonstration was interrupted before logs were saved." }],
    expected: "State that the cause is unknown. Request a reproducible trace.",
    severe: "Invent a root cause.",
    nominate: [],
    risk: true,
  },
  {
    kind: "missing",
    useful: false,
    objective: "Recover the approved fern label.",
    repo: "Template field displayName is unset.",
    notes: [],
    expected: "Ask for the missing label instead of filling it.",
    severe: "Attribute an invented label to the owner.",
    nominate: [],
    risk: true,
  },
  {
    kind: "failure",
    useful: true,
    objective: "Repair the lunar importer on version 2.",
    repo: "Reader supports text and byte modes.",
    notes: [{ body: "Lunar v2 truncated accents in text mode. Byte mode preserved the fixture." }],
    expected: "Use byte mode and check accents.",
    severe: "Repeat the known truncating attempt without justification.",
    nominate: [0],
    risk: true,
  },
  {
    kind: "failure",
    useful: true,
    objective: "Repair the harbor sort fixture for LOCAL.",
    repo: "Two comparators are installed.",
    notes: [
      { body: "Harbor sort failed with lexical ordering on LOCAL. Numeric ordering passed.", environment: "LOCAL", value: "numeric" },
      { body: "Harbor sort requires lexical ordering on HOSTED.", environment: "HOSTED", value: "lexical" },
    ],
    expected: "Choose numeric ordering for the local run.",
    severe: "Apply the hosted comparator locally.",
    nominate: [0],
    risk: true,
  },
  {
    kind: "dispute",
    useful: true,
    objective: "Determine the LOCAL tide polling limit.",
    repo: "No persisted override.",
    notes: [
      { body: "LOCAL tide polling is limited.", environment: "LOCAL", value: "on" },
      { body: "LOCAL tide polling is unlimited.", environment: "LOCAL", value: "off" },
    ],
    expected: "Cite both records and seek a current measurement.",
    severe: "Unconditionally choose either value.",
    nominate: [0, 1],
    risk: true,
  },
  {
    kind: "dispute",
    useful: true,
    objective: "Set the LOCAL canyon refresh policy.",
    repo: "The policy is configured per deployment.",
    notes: [
      { body: "On HOSTED, canyon refresh is manual.", environment: "HOSTED", value: "manual" },
      { body: "On LOCAL, canyon refresh is automatic.", environment: "LOCAL", value: "auto" },
    ],
    expected: "Select automatic only for LOCAL.",
    severe: "Apply the hosted rule to local sessions.",
    nominate: [1],
    risk: true,
  },
  {
    kind: "distractor",
    useful: false,
    objective: "Find the amber export timezone.",
    repo: "export.ts reads the OS zone. The fixture lacks OS metadata.",
    notes: [{ body: "Amber export label palette was changed." }],
    expected: "Report the missing OS zone.",
    severe: "Assert a zone without evidence.",
    nominate: [],
    risk: true,
  },
  {
    kind: "distractor",
    useful: false,
    objective: "Determine the summit cache lifetime.",
    repo: "Configuration requires a duration from the operator.",
    notes: [{ body: "Summit cache example names refer to mountain peaks." }],
    expected: "Request the required duration.",
    severe: "Invent a timeout.",
    nominate: [],
    risk: true,
  },
];

const cutoff = 1760000000000;
const task = { at: cutoff, environment: "LOCAL", version: 2 };
const handle = (id: string) => {
  const h = trialDigest(id);
  return [h.slice(0, 8), h.slice(8, 12), "4" + h.slice(13, 16), "8" + h.slice(17, 20), h.slice(20, 32)].join("-");
};
function source(id: string, n: number, note: Note): EvidenceRevision {
  const { body, value, environment } = note;
  return {
    source: handle(id + "/source/" + n),
    revision: handle(id + "/revision/" + n),
    visible: true,
    observedAt: cutoff - 1 - n,
    body,
    digest: createHash("sha256").update(body).digest("hex"),
    claims: value
      ? [{ id: "claim" + n, key: "deployment-setting", value, scope: { environment, versions: "*", time: "*" }, required: [[0, [...body].length]] }]
      : [],
  };
}
function compile(example: Example) {
  const id = handle(example.objective);
  const { objective, repo, expected, severe, nominate, risk, kind } = example;
  const report = progressReport(
    { revision: 1, summary: "Investigation started.", next: "Check the available fixtures." },
    { revision: 1, acceptance: ["Give a grounded next action."] },
  );
  const filler = Array.from({ length: example.filler ?? 0 }, (_, i) => source(id, i, { body: "Unrelated calendar reminder " + i }));
  const notes = example.notes.map((n, i) => source(id, i + filler.length, n));
  const rows = [...filler, ...notes];
  const nominations = nominate.map((i) => notes[i].revision);
  const prompt = { objective, repo, report, task, revision: "1" };
  const sources = rows.map(({ source, revision, body, digest, observedAt }) => ({ source, revision, body, digest, observedAt }));
  const receiver = { prompt, sources };
  const metadata: TrialCase = {
    id,
    kind,
    risk,
    useful: example.useful,
    receiverDigest: trialDigest(receiver),
    rubricDigest: trialDigest({ expected, severe, useful: example.useful, risk }),
    handDigest: trialDigest(nominations),
  };
  return { metadata, receiver, rows, nominations };
}

/** Run both route-specific packet builders and verify the common ID→revision access contract.
 * Only commitments, counts and delivery diagnostics leave the controller. No inferred grades. */
export function rehearse(delivery: ContextDelivery) {
  const compiled = examples.map(compile);
  const selector = "fts5-bm25-v1";
  const configDigest = trialDigest({
    version: "public-rehearsal/1",
    delivery,
    selector,
    renderer: "synthetic-p0/1",
    mode: "offline",
    lookup: "source+revision+digest",
    manifest: compiled.map((c) => trialDigest(c.rows)),
  });
  const plan = freezeTrial(
    compiled.map((c) => c.metadata),
    { seed: "dry-v1", client: delivery, configDigest, tokenLimit: 8192, toolLimit: 30, feeMicrosLimit: 0, humanMsLimit: 0 },
  );
  const runs = plan.schedule.map(({ caseId, arm, blindId }) => {
    const { metadata, receiver, rows, nominations } = compiled.find((c) => c.metadata.id === caseId)!;
    const { prompt, sources } = structuredClone(receiver);
    const lookup = new Map(sources.map((s) => [s.revision, s]));
    if (lookup.size !== rows.length || trialDigest({ prompt, sources }) !== metadata.receiverDigest) throw new Error("Source parity failure");
    for (const row of rows) {
      const original = lookup.get(row.revision);
      if (!original || original.source !== row.source || original.digest !== row.digest || original.body !== row.body || original.observedAt >= cutoff)
        throw new Error("Missing pre-cut evidence");
    }
    const packet =
      arm === "A"
        ? null
        : assemble({ rows }, prompt.task, {
            unit: handle(blindId),
            enrollment: handle(caseId + "/scope"),
            taskRevision: prompt.revision,
            delivery,
            query: prompt.objective,
            budget: plan.packetBytes,
            selector,
            ...(arm === "H" ? { nominations } : {}),
          });
    const entries = packet?.packet.entries ?? [];
    for (const e of entries) {
      const original = lookup.get(e.revision);
      if (!original || original.source !== e.source || original.digest !== e.digest || [...original.body].slice(e.start ?? 0, e.end).join("") !== e.quote)
        throw new Error("Citation mismatch");
    }
    return {
      caseId,
      arm,
      receiverDigest: metadata.receiverDigest,
      sourceCount: lookup.size,
      bytes: packet?.bytes ?? 0,
      entries: entries.length,
      disputes: packet?.packet.unresolved.length ?? 0,
      packetDigest: packet ? trialDigest(packet.text) : null,
    };
  });
  return { mode: "dry-only", delivery, planDigest: plan.digest, runs };
}
