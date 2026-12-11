// R1's pre-run checks (docs/delivery-experiment-protocol-v3.md, "Before it runs"). Pure: every input is passed in, so
// the checks are tested on synthetic data and run for real only by the execution runner, immediately before execution.
// Nothing in this module opens the case file; the runner hands it the bytes it read.
import { createHash } from "node:crypto";
import { assignmentDifferences, CASE_FILE, HARNESSES, type Harness, LIMITS, normalizedText, PROTOCOL } from "../protocol.ts";
import { manifestDifferences } from "../probes.ts";

export interface Check {
  check: string;
  ok: boolean;
  detail: string;
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** The frozen protocol's text: frozen status, and the digest recorded at the freeze. */
export function checkProtocol(text: string): Check[] {
  const normal = normalizedText(text);
  const digest = sha256(normal);
  return [
    { check: "protocol-frozen", ok: normal.includes(`\n${PROTOCOL.statusLine}`), detail: "The status line says version 3, frozen." },
    { check: "protocol-digest", ok: digest === PROTOCOL.sha256, detail: `SHA-256 ${digest}; frozen ${PROTOCOL.sha256}.` },
    ...assignmentDifferences(normal).map((d) => ({ check: "assignment", ok: false, detail: d })),
    ...manifestDifferences(normal).map((d) => ({ check: "probe-manifest", ok: false, detail: d })),
  ];
}

/** The approved case file, checked against its recorded size and digest. */
export function checkCaseFile(bytes: Buffer): Check {
  const digest = sha256(bytes);
  return {
    check: "case-file",
    ok: bytes.length === CASE_FILE.bytes && digest === CASE_FILE.sha256,
    detail: `${bytes.length} bytes, SHA-256 ${digest}; approved ${CASE_FILE.bytes} bytes, ${CASE_FILE.sha256}.`,
  };
}

export interface Build {
  version: string;
  sha256: string;
}
export interface RegistryEntry extends Build {
  profiles: string[];
}

/**
 * The pinned builds: each harness's pin is a registered build qualified for the profile R1 needs, and the installed
 * build is the pinned one. Each case pins its builds, checked before and after every task; this is the check.
 */
export function checkBuilds(
  pinned: Record<Harness, Build>,
  installed: Partial<Record<Harness, Build | null>>,
  registries: Record<Harness, readonly RegistryEntry[]>,
  profile = "pilot",
): Check[] {
  return HARNESSES.map((h) => {
    const pin = pinned[h];
    const entry = registries[h].find((e) => e.version === pin?.version && e.sha256 === pin?.sha256);
    const have = installed[h];
    const ok = !!entry && entry.profiles.includes(profile) && !!have && have.version === pin.version && have.sha256 === pin.sha256;
    return {
      check: `build-${h}`,
      ok,
      detail: !entry
        ? `The pinned ${h} build isn't registered.`
        : !entry.profiles.includes(profile)
          ? `The pinned ${h} build isn't qualified for ${profile}.`
          : have?.version === pin.version && have?.sha256 === pin.sha256
            ? `${h} ${pin.version} is installed as pinned.`
            : `The installed ${h} build isn't the pinned one.`,
    };
  });
}

/** Every case's packet, built from the approved proposals, matches the digest recorded for it. */
export function checkCasePackets(recorded: Partial<Record<number, string>>, built: Partial<Record<number, Buffer>>): Check[] {
  return Array.from({ length: LIMITS.cases }, (_, i) => i + 1).map((c) => {
    const digest = recorded[c];
    const b = built[c];
    const ok = typeof digest === "string" && !!b && sha256(b) === digest;
    return { check: `case-packet-${c}`, ok, detail: ok ? "Matches its recorded digest." : "No recorded digest, no packet, or they don't match." };
  });
}

/** All checks pass, or execution doesn't start. */
export const allPass = (checks: readonly Check[]) => checks.length > 0 && checks.every((c) => c.ok);
