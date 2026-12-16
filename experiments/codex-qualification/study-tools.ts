// Synthetic projection only. No grant, registry, store, session credential or live data access.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { CODEX_DISABLED_BUILTINS, CODEX_LOOPBACK_MODEL } from "../../src/knowledge/codex-task-launcher.ts";
import type { EvidenceManifest } from "../shared-memory-p0/evidence.ts";
import { trialDigest } from "../shared-memory-p0/trial.ts";
import { checkCodexBuiltin, codexBuiltinDigest } from "./model-tools.ts";

const keyFields = ["source", "revision", "digest"];
const text = { type: "string" };
const definitions = [
  {
    name: "study_catalogue",
    description: "List all visible generated source, revision and digest keys, with the visible annotations. Include historical revisions.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "study_lookup",
    description: "Read one complete generated revision using its exact source, revision and digest from the catalogue.",
    inputSchema: { type: "object", properties: { source: text, revision: text, digest: text }, required: keyFields, additionalProperties: false },
  },
];
const inventory = definitions.map(({ name, description, inputSchema }) => ({ type: "function", name, description, parameters: inputSchema, strict: false }));
export const studySurface = "message_user";
export const studyToolsDigest = trialDigest({ builtin: codexBuiltinDigest(studySurface), inventory });
export const studyThreadSettings = () => ({
  ephemeral: true,
  sandbox: "read-only",
  approvalPolicy: "never",
  environments: [],
  model: CODEX_LOOPBACK_MODEL,
});
// The native startup contract is independent of the tool schemas. Pin the two static
// instructions and skill-list template without retaining their text or local paths.
const startup = {
  developer: "b6c55b8b775f7d9bc4dec4c69d7fe3df66c401b19a1d6b3dc10b30dabe21e5ff",
  skills: "74fb210a971b3a1b8f8fcec4cb3907bbe7f64d9dc0801102f83dddec1d0db8ad",
  settings: "473779a9d2545b377f8fd4084ae87d97ebc01a6137591261bcce8ee3626728a5",
};
const environment =
  /^<environment_context>\s*<current_date>\d{4}-\d{2}-\d{2}<\/current_date>\s*<timezone>[A-Za-z0-9_+./-]+<\/timezone>\s*<\/environment_context>$/;

export function checkStudyStartup(prefix: { content?: { text?: string }[] }[], home: string, profile: string) {
  const developer = prefix[0]?.content?.[0]?.text;
  const skills = prefix[1]?.content?.[0]?.text;
  const settings = prefix[1]?.content?.[1]?.text;
  const context = prefix[2]?.content?.[0]?.text;
  if (
    !home ||
    !profile ||
    !developer ||
    !settings ||
    !skills ||
    !context ||
    !environment.test(context) ||
    trialDigest(developer) !== startup.developer ||
    trialDigest(settings) !== startup.settings
  )
    throw Error("Unexpected generated study startup");
  const normalized = skills.replaceAll(home.replaceAll("\\", "/"), "<home>").replaceAll(profile.replaceAll("\\", "/"), "<user>");
  if (trialDigest(normalized) !== startup.skills) throw Error("Unexpected generated study template");
}

// The local script has a stricter dispatch deadline than the P0 scoring cap.
export const studyDeadlineMs = 60_000;
export const studySettingsDigest = trialDigest({
  deadlineMs: studyDeadlineMs,
  startup,
  contract: "generated-study/1",
  surface: studySurface,
  provider: "probe",
  wire: "responses",
  thread: studyThreadSettings(),
  disabled: CODEX_DISABLED_BUILTINS,
  tokenFixture: 15,
  script: "catalogue-first-denied",
});

export const studyTools = () => structuredClone(definitions);

export function checkStudyTools(actual: unknown) {
  if (!Array.isArray(actual) || !isDeepStrictEqual(actual.slice(1), inventory)) throw Error("Unexpected generated study tools");
  checkCodexBuiltin(actual[0], studySurface);
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const rowFields = new Set(["source", "revision", "digest", "body", "observedAt", "visible", "predecessor", "claims"]);
const nonblank = (v: unknown): v is string => typeof v === "string" && !!v.trim() && v.isWellFormed();

export function createStudyLookup(sources: EvidenceManifest) {
  const snapshot = structuredClone(sources);
  const { rows, ...annotations } = snapshot;
  const lookupDigest = trialDigest(snapshot);
  if (
    !Array.isArray(rows) ||
    rows.length > 4096 ||
    Buffer.byteLength(JSON.stringify(snapshot)) > 8 * 1024 * 1024 ||
    Object.keys(annotations).some((k) => !["links", "checks", "resolutions"].includes(k)) ||
    Object.values(annotations).some((group) => !Array.isArray(group) || group.some((item) => item.visible !== true)) ||
    rows.some(
      (r) =>
        r.visible !== true ||
        !nonblank(r.source) ||
        !nonblank(r.revision) ||
        !nonblank(r.body) ||
        digest(r.body) !== r.digest ||
        Object.keys(r).some((k) => !rowFields.has(k)),
    )
  )
    throw Error("Invalid generated projection");
  const byRevision = new Map(rows.map((r) => [r.revision, r]));
  if (byRevision.size !== rows.length || rows.some((r) => r.predecessor !== undefined && byRevision.get(r.predecessor)?.source !== r.source))
    throw Error("Invalid generated revision history");
  const catalogue = rows.map(({ source, revision, digest }) => ({ source, revision, digest }));
  return {
    catalogue,
    annotations,
    lookupDigest,
    lookup(key: unknown) {
      const denied = { found: false } as const;
      if (
        !key ||
        typeof key !== "object" ||
        Array.isArray(key) ||
        Object.keys(key).length !== keyFields.length ||
        !keyFields.every((field) => Object.hasOwn(key, field))
      )
        return denied;
      const { source, revision, digest } = key as Record<string, unknown>;
      if (!nonblank(revision)) return denied;
      const row = byRevision.get(revision);
      if (!row || source !== row.source || digest !== row.digest) return denied;
      return { found: true, row: structuredClone(row) } as const;
    },
  };
}

export function studyExpectedAnswer(sources: EvidenceManifest) {
  const { rows, ...annotations } = sources;
  const catalogue = rows.map(({ source, revision, digest }) => ({ source, revision, digest }));
  return "Synthetic receipt " + trialDigest({ catalogue, annotations, first: rows[0] ?? null });
}
