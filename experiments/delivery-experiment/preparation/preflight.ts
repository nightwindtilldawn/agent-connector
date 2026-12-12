// R1's one complete preflight (docs/delivery-experiment-protocol-v3.md, "Before it runs"). It requires every check:
// the frozen protocol and its tables, the approved case file, all six case packets, both installed builds against
// their pins, and both harnesses' committed snapshot decisions with evidence taken against the pinned build.
//
// Its result is sealed: only this module can mint one, so a hand-built object never passes for it. Execution requires
// a sealed, successful preflight together with an authorization permit (execution/seam.ts), and T5 is evaluated from
// the snapshot decisions sealed here, never from decisions supplied afterwards. A preflight missing any check, or with
// any check failing, never reports success.
import { createHash } from "node:crypto";
import { HARNESSES, type Harness, LIMITS, PROTOCOL } from "../protocol.ts";
import { SNAPSHOT_DECISION_PATHS, type SnapshotDecision, snapshotNotApplicable } from "../probes.ts";
import { builderDigests, RECEIVER_INVENTORY } from "./receiver-inventory.ts";
import { type Build, type Check, checkBuilds, checkCaseFile, checkCasePackets, checkProtocol, type RegistryEntry } from "./prerun.ts";

/** Every check a successful preflight must contain, each passing. */
export const REQUIRED_CHECKS: readonly string[] = Object.freeze([
  "protocol-frozen",
  "protocol-digest",
  "assignment",
  "probe-manifest",
  "case-file",
  ...Array.from({ length: LIMITS.cases }, (_, i) => `case-packet-${i + 1}`),
  ...HARNESSES.map((h) => `build-${h}`),
  ...HARNESSES.map((h) => `snapshot-decision-${h}`),
]);

/** A committed file as git holds it: the commit it was read at, and whether the working copy matches it. */
export interface CommittedFile {
  text: string;
  commit: string;
  /** Tracked, and identical to the committed blob. */
  clean: boolean;
}

export interface PreflightInputs {
  /** The frozen protocol's text, as checked out. */
  protocolText: string;
  /** The approved case file's bytes, read by the runner immediately before execution. */
  caseFile: Buffer;
  packets: { recorded: Partial<Record<number, string>>; built: Partial<Record<number, Buffer>> };
  builds: { pinned: Record<Harness, Build>; installed: Partial<Record<Harness, Build | null>>; registries: Record<Harness, readonly RegistryEntry[]> };
  /** Each harness's decision file at SNAPSHOT_DECISION_PATHS, as committed; null when absent or untracked. */
  snapshotDecisions: Partial<Record<Harness, CommittedFile | null>>;
  /** The runner's clock when the preflight ran. */
  at: number;
}

export interface SnapshotSeal {
  decision: SnapshotDecision["decision"] | null;
  path: string;
  sha256: string | null;
  commit: string | null;
  notApplicable: boolean;
  reason: string;
}

export interface Preflight {
  readonly schema: "r1-preflight/1";
  readonly ok: boolean;
  readonly at: number;
  readonly protocolSha256: string;
  readonly checks: readonly Check[];
  readonly pinned: Readonly<Record<Harness, Build>>;
  readonly snapshot: Readonly<Record<Harness, SnapshotSeal>>;
}

const sealed = new WeakSet<object>();
const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

function deepFreeze<T>(x: T): T {
  if (x && typeof x === "object") {
    for (const v of Object.values(x)) deepFreeze(v);
    Object.freeze(x);
  }
  return x;
}

function snapshotCheck(
  h: Harness,
  file: CommittedFile | null | undefined,
  pinned: Build | undefined,
  builders: Record<string, string>,
  receiverFiles: Record<string, string> | null,
): { check: Check; seal: SnapshotSeal } {
  const path = SNAPSHOT_DECISION_PATHS[h];
  const fail = (detail: string, extra: Partial<SnapshotSeal> = {}) => ({
    check: { check: `snapshot-decision-${h}`, ok: false, detail },
    seal: { decision: null, path, sha256: null, commit: null, notApplicable: false, reason: detail, ...extra },
  });
  if (!file) return fail(`No committed decision at ${path}.`);
  if (!file.clean || !/^[0-9a-f]{40}$/.test(file.commit)) return fail(`The decision at ${path} isn't committed as read.`);
  let d: SnapshotDecision;
  try {
    d = JSON.parse(file.text);
  } catch {
    return fail(`The decision at ${path} isn't valid JSON.`);
  }
  if (d?.schema !== "r1-snapshot-decision/2" || d.harness !== h || !["absent", "exposed", "undetermined"].includes(d.decision))
    return fail(`The decision at ${path} has the wrong schema, harness or decision.`);
  // The inventory is the runner's own, and its builders' digests are read here from this checkout.
  const na = snapshotNotApplicable(d, h, pinned, RECEIVER_INVENTORY[h], builders, receiverFiles);
  return {
    check: { check: `snapshot-decision-${h}`, ok: true, detail: `${d.decision}, committed at ${file.commit}; ${na.notApplicable ? "not applicable" : "snapshot probes required"}.` },
    seal: { decision: d.decision, path, sha256: sha256(file.text), commit: file.commit, notApplicable: na.notApplicable, reason: na.reason },
  };
}

/** Runs every check and seals the result. Success means every required check is present and passes. */
export function preflight(input: PreflightInputs): Preflight {
  const checks: Check[] = [
    ...checkProtocol(input.protocolText),
    checkCaseFile(input.caseFile),
    ...checkCasePackets(input.packets.recorded, input.packets.built),
    ...checkBuilds(input.builds.pinned, input.builds.installed, input.builds.registries),
  ];
  const snapshot = {} as Record<Harness, SnapshotSeal>;
  const builders = builderDigests();
  // The files a receiver can read are its case packet's, through the case tools: every built packet, by the digest
  // computed here. Without all six, no harness's absence can be established.
  const built = Array.from({ length: LIMITS.cases }, (_, i) => [`case-packet-${i + 1}`, input.packets.built[i + 1]] as const);
  const receiverFiles = built.every(([, b]) => Buffer.isBuffer(b)) ? Object.fromEntries(built.map(([p, b]) => [p, sha256(b as Buffer)])) : null;
  for (const h of HARNESSES) {
    const s = snapshotCheck(h, input.snapshotDecisions[h], input.builds.pinned[h], builders, receiverFiles);
    checks.push(s.check);
    snapshot[h] = s.seal;
  }
  const byName = new Map(checks.map((c) => [c.check, c]));
  const ok = Number.isSafeInteger(input.at) && REQUIRED_CHECKS.every((name) => byName.get(name)?.ok === true) && checks.every((c) => c.ok);
  const result: Preflight = deepFreeze({
    schema: "r1-preflight/1",
    ok,
    at: input.at,
    protocolSha256: PROTOCOL.sha256,
    checks,
    pinned: { ...input.builds.pinned },
    snapshot,
  });
  sealed.add(result);
  return result;
}

/** Whether this is a preflight this module produced, unchanged. */
export const isSealedPreflight = (x: unknown): x is Preflight => typeof x === "object" && x !== null && sealed.has(x);
