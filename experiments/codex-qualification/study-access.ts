// Host-side access to one immutable generated projection, independent of any scripted
// call order. No live grant, project database, provider or persistence.
import { randomUUID } from "node:crypto";
import type { lookupChallenges, LookupCopy } from "../shared-memory-p0/codex-lookup.ts";
import type { EvidenceManifest } from "../shared-memory-p0/evidence.ts";
import { type Arm, trialDigest } from "../shared-memory-p0/trial.ts";
import { createStudyLookup, studyDeadlineMs } from "./study-tools.ts";

interface Identity {
  unit: string;
  enrollment: string;
}
export interface StudyGuard {
  lookupDigest: string;
  deadlineAtMs: number; // Absolute performance.now() time, including dispatch and startup.
  signal: AbortSignal;
  toolLimit: number;
  current: () => boolean;
}

function deny(): never {
  throw Error("Generated study access denied");
}
const uuid = (s: unknown) => typeof s === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);

export function createStudyAccess({
  unit,
  enrollment,
  sources,
  lookupDigest,
  deadlineAtMs,
  signal,
  toolLimit,
  current,
}: Identity & StudyGuard & { sources: EvidenceManifest }) {
  if (
    !uuid(unit) ||
    !uuid(enrollment) ||
    !Number.isFinite(deadlineAtMs) ||
    !(signal instanceof AbortSignal) ||
    typeof current !== "function" ||
    !Number.isSafeInteger(toolLimit) ||
    toolLimit < 1
  )
    deny();
  const view = createStudyLookup(sources);
  if (view.lookupDigest !== lookupDigest) deny();
  let closed = false,
    initial = false;
  const calls = new Set<string>();
  // Once the host observes a lapse, a stale assignment can never become current again.
  function check(identity: Identity) {
    if (!identity || identity.unit !== unit || identity.enrollment !== enrollment || closed) deny();
    let live = false;
    try {
      live = current() === true;
    } catch {
      /* fail closed */
    }
    if (!live || signal.aborted || performance.now() >= deadlineAtMs || closed) {
      closed = true;
      deny();
    }
  }
  function prepare(identity: Identity, callId: string, name: string, args: unknown) {
    check(identity);
    if (typeof callId !== "string" || !callId.trim() || callId.length > 200 || calls.has(callId) || calls.size >= toolLimit) deny();
    // Charge at admission. Even an invalid or abandoned lookup uses the logical call.
    calls.add(callId);
    // Tool arguments arrive as JSON objects. Do not lose extra fields during copying or serialization.
    if (
      !args ||
      typeof args !== "object" ||
      Object.getPrototypeOf(args) !== Object.prototype ||
      Reflect.ownKeys(args).length !== Object.keys(args).length ||
      Object.values(Object.getOwnPropertyDescriptors(args)).some((field) => !("value" in field))
    )
      deny();
    const request = structuredClone(args);
    let text: string;
    if (name === "study_catalogue" && Object.keys(request).length === 0) text = JSON.stringify({ catalogue: view.catalogue, annotations: view.annotations });
    else if (name === "study_lookup") text = JSON.stringify(view.lookup(request));
    else deny();
    let used = false;
    return () => {
      if (used) deny();
      used = true;
      check(identity);
      return text;
    };
  }
  return Object.freeze({
    check,
    prepare,
    call: (identity: Identity, callId: string, name: string, args: unknown) => prepare(identity, callId, name, args)(),
    release(identity: Identity) {
      check(identity);
      if (initial || calls.size) deny();
      initial = true;
    },
    close() {
      closed = true;
    },
  });
}

export function preflightStudyLookup(arm: Arm, sources: EvidenceManifest, requests: ReturnType<typeof lookupChallenges>["requests"]): LookupCopy {
  const identity = { unit: randomUUID(), enrollment: randomUUID() };
  const access = createStudyAccess({
    ...identity,
    sources,
    lookupDigest: trialDigest(sources),
    deadlineAtMs: performance.now() + studyDeadlineMs,
    signal: new AbortController().signal,
    toolLimit: requests.length + 1,
    current: () => true,
  });
  try {
    const { catalogue, annotations } = JSON.parse(access.call(identity, "catalogue", "study_catalogue", {}));
    const log = requests.map((request, i) => ({ request, reply: JSON.parse(access.call(identity, "lookup-" + i, "study_lookup", request)) }));
    return { arm, phase: "before-packet", catalogue, annotations, log };
  } finally {
    access.close();
  }
}
