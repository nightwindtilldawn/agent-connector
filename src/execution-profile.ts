// An engine-local owner decision for an exact installation. Registry
// facts can block an operation. They can never supply the owner's decision.
import { createHash, randomUUID } from "node:crypto";
import type { AuditLog } from "./messaging/audit.ts";
import type { Principal } from "./messaging/principal.ts";
import type { OwnedSession } from "./session-launcher.ts";
import type { DimensionState, Query, Registry } from "./registry/registry.ts";
import {
  coreCapabilities as core,
  optionalCapabilities as optional,
  executionCapabilities as operations,
  type ExecutionCapability,
  type ExecutionOptions,
  type ExecutionProfileChange,
  type ExecutionProfileView,
} from "./execution-profile-types.ts";
export type { ExecutionCapability, ExecutionOptions, ExecutionProfileView } from "./execution-profile-types.ts";

const bindings = [
  "id",
  "provider",
  "executionEnvironment",
  "installation",
  "installationIdentity",
  "configuration",
  "harness",
  "harnessVersion",
  "build",
  "destination",
  "disclosure",
] as const;
export type ExecutionProfileDescriptor = Readonly<Record<(typeof bindings)[number], string>>;

// Evidence keys are independent of owner-selectable execution capabilities.
export type ProfileOperation =
  | ExecutionCapability
  | "image-x64"
  | "stage-integrity"
  | "isolated-version"
  | "account-status"
  | "quota-read"
  | "automated-review"
  | "memory-read"
  | "memory-contribute"
  | "hosted-execution";
function subject(d: ExecutionProfileDescriptor, operation?: ProfileOperation) {
  const tuple = ["execution-profile/1", ...bindings.map((key) => d[key]), operation];
  return createHash("sha256").update(JSON.stringify(tuple)).digest("hex");
}

/** Same key for the qualification producer and the launcher. Installation paths
 * and disclosure text never appear in the Registry subject or the audit log. */
export function profileQuery(d: ExecutionProfileDescriptor, operation: ProfileOperation): Query {
  return {
    kind: "route-capability",
    subject: subject(d, operation),
    field: "qualification",
    scope: { harness: d.harness, harnessVersion: d.harnessVersion },
  };
}

function exact(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return (
    !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k))
  );
}

function valid(value: unknown): value is ExecutionProfileChange {
  if (exact(value, "revision", "accept")) return value.accept === false && typeof value.revision === "string";
  if (!exact(value, "revision", "accept", "options") || value.accept !== true || typeof value.revision !== "string") return false;
  const options = value.options;
  return exact(options, ...optional) && optional.every((key) => typeof options[key] === "boolean");
}

export class ExecutionProfile {
  private readonly descriptor: ExecutionProfileDescriptor;
  private readonly registry: Registry;
  private readonly audit: AuditLog;
  private revision = randomUUID();
  private options?: ExecutionOptions;
  private readonly supervised: boolean;
  private readonly collaborationRequired: boolean;
  private readonly team: boolean;
  private readonly check?: (authorized: () => boolean) => OwnedSession;

  constructor(
    descriptor: ExecutionProfileDescriptor,
    registry: Registry,
    audit: AuditLog,
    check?: (authorized: () => boolean) => OwnedSession,
    mode?: "supervised" | "supervised-collaboration" | "supervised-team",
  ) {
    this.team = mode === "supervised-team";
    this.collaborationRequired = this.team || mode === "supervised-collaboration";
    this.supervised = mode === "supervised" || this.collaborationRequired;
    if (this.supervised && check) throw Error("A local check cannot qualify native billing.");
    this.check = check;
    this.descriptor = Object.freeze({ ...descriptor });
    if (bindings.some((key) => typeof this.descriptor[key] !== "string" || !this.descriptor[key].trim())) throw Error("Incomplete execution profile.");
    this.registry = registry;
    this.audit = audit;
  }

  private qualification(operation: ExecutionCapability): DimensionState {
    const { kind, subject, scope } = profileQuery(this.descriptor, operation);
    try {
      const result = this.registry.verify({ kind, subject, scope, dimension: "qualification" });
      if (this.supervised && result === "confirmed") {
        const evidence = this.registry.resolve({ kind, subject, scope, field: "qualification" });
        if (
          evidence.status !== "resolved" ||
          evidence.value !== true ||
          evidence.stale ||
          evidence.basis !== "authoritative" ||
          !evidence.seqs.length ||
          !evidence.at ||
          evidence.at > Date.now()
        )
          return "unknown";
      }
      return result;
    } catch {
      return "unknown";
    }
  }

  private selected(operation: ExecutionCapability) {
    if (!this.options) return false;
    if (operation === "billing") return this.supervised;
    const choice = optional.find((key) => key === operation);
    return choice ? this.options[choice] : core.some((key) => key === operation);
  }

  private required() {
    return this.supervised ? [...core, "billing" as const, ...(this.collaborationRequired ? ["collaboration" as const] : [])] : core;
  }

  /** Return whether this launch still held the decision. Never withdraw a newer owner choice. */
  endSupervised(revision: string) {
    if (!this.supervised || this.revision !== revision || !this.options) return false;
    this.options = undefined;
    this.revision = randomUUID();
    try {
      this.audit.record({ kind: "system", component: "launcher" }, "execution-profile", subject(this.descriptor), "expired");
    } catch {
      // A failed audit must never preserve consent or prevent shutdown.
    }
    return true;
  }

  /** Admission for new effects only. Never gate Stop or teardown on consent. */
  allows(operation: ExecutionCapability): boolean {
    if (!this.selected(operation) || !this.required().every((key) => this.qualification(key) === "confirmed")) return false;
    return core.some((key) => key === operation) || this.qualification(operation) === "confirmed";
  }

  /** A queued effect or running process stays bound to its original decision.
   * Once denied, this launch can never regain permission. */
  lease(): () => boolean {
    const revision = this.revision;
    let current = this.allows("create");
    return () => {
      current = current && this.revision === revision && this.allows("create");
      return current;
    };
  }

  view(desktopOwner: boolean): ExecutionProfileView {
    const { id, provider, executionEnvironment, installation, configuration, harness, harnessVersion, build, destination, disclosure } = this.descriptor;
    const capabilities = {} as ExecutionProfileView["capabilities"];
    for (const key of operations) capabilities[key] = { qualification: this.qualification(key), enabled: false };
    if (this.required().every((key) => capabilities[key].qualification === "confirmed")) {
      for (const key of operations) capabilities[key].enabled = this.selected(key) && capabilities[key].qualification === "confirmed";
    }
    return {
      id,
      provider,
      executionEnvironment,
      harness,
      harnessVersion,
      destination,
      disclosure,
      installation: desktopOwner ? installation : null,
      configuration: desktopOwner ? configuration : null,
      build: desktopOwner ? build : null,
      consented: !!this.options,
      ...(this.supervised && { supervised: true as const }),
      canCheck:
        desktopOwner &&
        !!this.check &&
        !this.options &&
        core.some((key) => capabilities[key].qualification !== "confirmed") &&
        core.every((key) => ["confirmed", "unknown", "stale"].includes(capabilities[key].qualification)),
      editable: desktopOwner,
      revision: desktopOwner ? this.revision : null,
      capabilities,
    };
  }

  /** A one-shot diagnostic decision can never open an owner session. Only
   * publish observations after the launcher confirms teardown. */
  beginCheck(actor: Principal, raw: unknown) {
    if (
      actor.kind !== "user" ||
      !this.check ||
      !exact(raw, "revision", "check") ||
      raw.check !== true ||
      raw.revision !== this.revision ||
      !this.view(true).canCheck
    )
      throw Error("Review the offline check again in Settings.");
    const record = (outcome: string) => this.audit.record(actor, "execution-profile", subject(this.descriptor), outcome);
    record("check-requested");
    const revision = randomUUID();
    this.revision = revision;
    const current = () => this.revision === revision && this.view(true).canCheck;
    const session = this.check(current);
    return {
      session,
      confirm: () => {
        if (!current()) throw Error("The check was superseded.");
        this.revision = randomUUID();
        record("check-passed");
        for (const operation of core)
          this.registry.observe({
            ...profileQuery(this.descriptor, operation),
            value: true,
            source: { kind: "qualification", id: "offline-installation-v1" },
            evidence: "Local creation, scripted exchange, interruption and confirmed shutdown",
          });
      },
    };
  }

  /** Only the launch controller calls this, after matching a saved desktop decision.
   * Grant a fresh lease, never a recovery or a reused session identity. */
  startFromOwnerDecision() {
    if (!this.team || this.options || !this.required().every((key) => this.qualification(key) === "confirmed"))
      throw Error("This profile cannot start automatically.");
    this.audit.record({ kind: "system", component: "launcher" }, "execution-profile", subject(this.descriptor), "startup");
    this.options = { collaboration: true, gracefulRecovery: false, crashRecovery: false };
    this.revision = randomUUID();
    return this.revision;
  }

  /** The server authenticates the desktop app separately from paired browsers.
   * The revision is unique per profile instance, even across engine restarts. */
  change(actor: Principal, raw: unknown): string | undefined {
    const record = (outcome: string, reason: string | null = null) => this.audit.record(actor, "execution-profile", subject(this.descriptor), outcome, reason);
    const deny = (reason: string) => {
      record("denied", reason);
      return reason;
    };
    try {
      if (actor.kind !== "user") return deny("Desktop owner required.");
      if (!valid(raw)) return deny("Invalid execution profile decision.");
      if (raw.revision !== this.revision) return deny("The execution profile changed. Refresh Settings and try again.");
      if (!raw.accept) {
        // Withdrawal takes effect even if the audit ledger becomes unavailable.
        this.options = undefined;
        this.revision = randomUUID();
        record("withdrawn");
        return undefined;
      }
      const options = { ...raw.options };
      if (!this.required().every((key) => this.qualification(key) === "confirmed"))
        return deny("Required capabilities have not qualified for this installation.");
      if (this.collaborationRequired) {
        if (!options.collaboration || options.gracefulRecovery || options.crashRecovery)
          return deny("Confirm collaboration for this session only. Recovery is unavailable.");
      } else if (this.supervised && optional.some((key) => options[key])) return deny("This supervised profile accepts owner text only.");
      if (optional.some((key) => options[key] && this.qualification(key) !== "confirmed")) return deny("A selected capability has not qualified.");
      record("accepted", JSON.stringify(options));
      this.options = options;
      this.revision = randomUUID();
      return undefined;
    } catch {
      return "Execution profile audit unavailable. Refresh Settings to check the current decision.";
    }
  }
}
