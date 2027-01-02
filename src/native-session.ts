// Supervised desktop-owner messaging. The adapter owns native authentication.
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { SessionDuration } from "./api-types.ts";
import { config } from "./config.ts";
import { LimitStore } from "./session-limits.ts";
import type { BillingProof, IncludedOperation, IncludedReceipt, Settlement } from "./billing.ts";
import { Billing } from "./billing.ts";
import { fresh } from "./billing-meter.ts";
import type { Db } from "./db.ts";
import { ExecutionProfile, profileQuery, type ExecutionProfileDescriptor } from "./execution-profile.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { AgentIntegration, Integrations } from "./messaging/integration.ts";
import { canonicalPath } from "./messaging/projects.ts";
import type { Registry } from "./registry/registry.ts";
import { SessionLauncher, type LaunchSlot, type OwnedSession } from "./session-launcher.ts";

// All identities are non-secret. signIn changes even on a switch away and back.
// workspace is the local folder. tenant identifies the provider's billing workspace.
export interface NativeIdentity {
  account: string;
  tenant: string;
  signIn: string;
  workspace: string;
  model: string;
  installationIdentity: string;
  build: string;
  configuration: string;
  destination: string;
}
export interface NativeEvidence extends NativeIdentity {
  at: number;
  expires: number;
  authentication: "native" | "key" | "unknown";
  alternateCredentials: boolean;
}
export interface SubscriptionEvidence extends NativeEvidence {
  operation: string;
  billingModel: "prepaid" | "on-demand" | "unknown";
  onDemandEnabled: boolean;
  firstPartyIncluded: boolean;
  allowanceAvailable: boolean;
  // Must cover startup, auxiliary work, retries and a request crossing exhaustion.
  includedOnlyEnforced: boolean;
  paidFallback: boolean;
  grantFallback: boolean;
  autoTopUp: boolean;
}
export type NativeStopReason = "authority-lost" | "session-limit" | "review-expired" | "send-failed";
export interface NativeAdapter {
  transport: "scripted" | "windows-fixture" | "installed";
  /** The session keeps messages that arrive during a turn and starts each as a turn of its own. */
  queues?: boolean;
  // Whether the selection is current and its sign-in is one this adapter
  // supports. It must not start anything, and it never grants admission.
  ready?(): boolean;
  // Trusted local adapter observations, never supplied by an API request.
  read(key: IncludedOperation): NativeEvidence | SubscriptionEvidence | undefined;
  connect(options: {
    key: IncludedOperation;
    signal: AbortSignal;
    promptWindowMs: number;
    current(): boolean;
    /** Set before abort when a launcher check or a deadline ended the session. */
    stopReason?(): NativeStopReason | undefined;
    disconnected(): void;
  }): Promise<AgentIntegration>;
  // Own any partial setup too. Only resolve after all work has stopped.
  stop(): Promise<void>;
  receipt?(key: Settlement): IncludedReceipt | undefined;
}
const fields = ["account", "tenant", "signIn", "workspace", "model", "installationIdentity", "build", "configuration", "destination"] as const;
const denied = "This supervised exchange is unavailable.";
const notReady = "The sign-in isn't supported, or the sign-in, installation or selection expired or changed. Nothing started and the attempt wasn't used.";

function matchesScope(identity: NativeIdentity, evidence: NativeEvidence) {
  return (
    fields.every((k) => evidence[k] === identity[k]) &&
    fresh(evidence.at) &&
    Number.isSafeInteger(evidence.expires) &&
    evidence.expires > Date.now() &&
    evidence.authentication === "native" &&
    evidence.alternateCredentials === false
  );
}
function included(evidence: NativeEvidence | SubscriptionEvidence, key: IncludedOperation) {
  return (
    "billingModel" in evidence &&
    key.operation === evidence.operation &&
    (evidence.billingModel === "prepaid" || evidence.billingModel === "on-demand") &&
    evidence.onDemandEnabled === false &&
    evidence.firstPartyIncluded === true &&
    evidence.allowanceAvailable === true &&
    evidence.includedOnlyEnforced === true &&
    evidence.paidFallback === false &&
    evidence.grantFallback === false &&
    evidence.autoTopUp === false
  );
}

/** Chosen only by a trusted adapter. No request or configuration field selects this. */
export type NativeConversation = import("./api-types.ts").NativeConversationMode;
export interface NativeOptions {
  conversation?: NativeConversation;
  /** Only a trusted adapter can restrict a release to a single supervised attempt. */
  trial?: Readonly<{ id: string; prompt: string }>;
  funding?: "subscription" | "provider";
  db: Db;
  registry: Registry;
  integrations: Integrations;
  slot: LaunchSlot;
  descriptor: ExecutionProfileDescriptor;
  identity: NativeIdentity;
  integration: string;
  provider: string;
  adapter: NativeAdapter;
  changed(): void;
}

const trialAction = "native-trial";
export function trialUnused(db: Db, id: string) {
  try {
    return !db.prepare("SELECT 1 FROM audit_log WHERE action=? AND subject=? LIMIT 1").get(trialAction, id);
  } catch {
    return false;
  }
}

// Reserve before admission or process startup. Only a stale
// selection or unusable sign-in is refused earlier, because nothing has run yet. Never refund a failed,
// cancelled or ambiguous launch. The engine owns this ledger.
function reserveTrial(db: Db, id: string) {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!trialUnused(db, id)) throw Error(denied);
    new AuditLog(db).record({ kind: "user" }, trialAction, id, "consumed");
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function providerWarning(mode?: NativeConversation) {
  const access =
    mode === "team"
      ? "Automatic startup requires separate permission. Approved agents can incur charges."
      : mode === "collaboration"
        ? "Owner starts the session. Approved agents can incur charges."
        : "Owner-initiated startup and replies only.";
  return (
    access +
    " The provider may charge for startup, messages and background work, including credit use, overage or automatic refills. Connector cannot limit charges. Stop cannot reverse them."
  );
}

export function nativeDescriptor(
  base: ExecutionProfileDescriptor,
  identity: NativeIdentity,
  provider: string,
  integration: string,
  transport: NativeAdapter["transport"],
  delegated: boolean,
  conversation?: NativeConversation,
) {
  const binding = createHash("sha256")
    .update(
      JSON.stringify([
        transport + (delegated ? "-provider/1" : "-subscription/1"),
        provider,
        integration,
        ...fields.map((k) => identity[k]),
        ...(conversation ? ["conversation/1", conversation] : []),
      ]),
    )
    .digest("hex");
  return Object.freeze({
    ...base,
    disclosure: delegated ? base.disclosure + " Provider Managed. " + providerWarning(conversation) : base.disclosure,
    installationIdentity: binding,
    configuration: base.configuration + " · " + JSON.stringify([identity.account, identity.tenant, identity.model, identity.workspace]),
  });
}

export function nativeSessionLauncher(options: NativeOptions) {
  const { db, registry, slot, integrations, adapter, provider, integration, changed } = options;
  const identity = Object.freeze({ ...options.identity });
  const base = options.descriptor;
  const delegated = options.funding === "provider";
  const trial = options.trial && Object.freeze({ ...options.trial });
  const conversation = options.conversation;
  if (
    conversation !== undefined &&
    (trial || adapter.transport !== "installed" || !delegated || !["owner", "collaboration", "coding", "team"].includes(conversation))
  )
    throw Error(denied);
  if (adapter.transport === "installed" && !trial && !conversation) throw Error(denied);
  const collaborate = conversation === "collaboration" || conversation === "team";
  if (collaborate && !integrations.checksOwnership) throw Error(denied);
  if (trial && (!delegated || !/^[0-9a-f]{64}$/.test(trial.id) || !trial.prompt)) throw Error(denied);
  const unavailable = delegated ? "Provider Managed billing or native identity is unconfirmed." : "Native subscription eligibility is unconfirmed.";
  const managed = delegated
    ? Object.freeze({
        provider,
        providerManaged: true as const,
        ownerLaunch: true as const,
        note: providerWarning(conversation),
      })
    : undefined;
  if (
    (adapter.transport !== "scripted" && adapter.transport !== "windows-fixture" && adapter.transport !== "installed") ||
    (!delegated && (!adapter.receipt || (options.funding !== undefined && options.funding !== "subscription"))) ||
    !integrations.checksBilling ||
    fields.some((k) => typeof identity[k] !== "string" || !identity[k].trim()) ||
    identity.workspace !== canonicalPath(identity.workspace) ||
    identity.installationIdentity !== base.installationIdentity ||
    identity.build !== base.build ||
    identity.destination !== base.destination ||
    identity.configuration !== base.configuration
  )
    throw Error(unavailable);
  const descriptor = nativeDescriptor(base, identity, provider, integration, adapter.transport, delegated, conversation);
  const billing = new Billing(db);
  const profile = new ExecutionProfile(
    descriptor,
    registry,
    new AuditLog(db),
    undefined,
    conversation === "team" ? "supervised-team" : collaborate ? "supervised-collaboration" : "supervised",
  );
  const scope = profileQuery(descriptor, "billing").subject;
  function start(workspace: string, authorized: () => boolean, duration?: SessionDuration): OwnedSession {
    // Qualification is independent of configurable defaults and all stored limits.
    const { sessionMs, windowMs: promptWindowMs } = conversation && duration ? duration : { sessionMs: 60_000, windowMs: 30_000 };
    const revision = profile.view(true).revision;
    if (!revision || workspace !== identity.workspace || !authorized()) throw Error(denied);
    const policy = managed && billing.providerRevision(provider, managed);
    if (managed && policy === undefined) throw Error(unavailable);
    // Before anything opens, so a wrong sign-in or stale selection cannot spend the only attempt.
    if (trial && adapter.ready && !adapter.ready()) throw Error(notReady);
    const key = Object.freeze({ provider, operation: randomUUID(), scope });
    const lifetime = new AbortController();
    let current = true;
    let admitted = false;
    let sessionId: string | undefined;
    let unregister: (() => void) | undefined;
    let stopping: Promise<void> | undefined;
    let stopped = false;
    let sent = false;
    let deadline: NodeJS.Timeout | undefined;
    let until = Date.now() + sessionMs;
    let limit: NativeStopReason = "session-limit";
    let stopReason: NativeStopReason | undefined;
    function reachedLimit() {
      stopReason ??= limit;
      disconnect();
    }
    function eligible() {
      if (!current || lifetime.signal.aborted) return false;
      try {
        if (conversation && (Date.now() >= until || (collaborate && !profile.allows("collaboration")))) throw Error(denied);
        if (!admitted && (!authorized() || !profile.allows("billing") || (managed && billing.providerRevision(provider, managed) !== policy)))
          throw Error(denied);
        const evidence = adapter.read(key);
        if (adapter.transport === "installed" && evidence && evidence.expires < until) {
          until = evidence.expires;
          limit = "review-expired";
          clearTimeout(deadline);
          deadline = setTimeout(reachedLimit, Math.max(0, until - Date.now()));
        }
        current =
          !!evidence &&
          matchesScope(identity, evidence) &&
          authorized() &&
          profile.allows("billing") &&
          (managed ? billing.providerRevision(provider, managed) === policy : included(evidence, key) && (!admitted || billing.includedCurrent(key)));
      } catch {
        current = false;
      }
      if (!current) {
        stopReason ??= Date.now() >= until ? limit : "authority-lost";
        disconnect();
      }
      return current;
    }
    function proof(): BillingProof {
      return eligible() ? { source: "subscription", paidFallback: false } : { source: "unknown" };
    }
    function disconnect() {
      if (!lifetime.signal.aborted) void stop().catch(() => changed());
    }
    async function open() {
      if (managed) {
        if (trial) {
          if (!authorized() || billing.providerRevision(provider, managed) !== policy) throw Error(denied);
          reserveTrial(db, trial.id);
        }
        if (!eligible() || billing.admitQueue(provider, "start", managed)) throw Error(unavailable);
      } else if (billing.beginIncluded(key, proof())) throw Error(unavailable);
      admitted = true;
      if (!eligible()) throw Error(unavailable);
      const source = await adapter.connect({
        key,
        signal: lifetime.signal,
        promptWindowMs,
        current: eligible,
        disconnected: disconnect,
        stopReason: () => stopReason,
      });
      if (!eligible() || source.id !== integration || !source.replies || !source.interrupt || !source.workbench?.list || !source.workbench.conversation)
        throw Error(denied);
      const { workbench, replies, interrupt } = source;
      const rows = workbench.list!(2);
      if (
        rows.length !== 1 ||
        !rows[0].reachable ||
        rows[0].cwd !== workspace ||
        rows[0].model !== identity.model ||
        rows[0].agent !== integration ||
        !rows[0].sessionId ||
        rows[0].replay
      )
        throw Error(denied);
      sessionId = rows[0].sessionId;
      const maySend = (id: string) => {
        if (id !== sessionId || sent || !eligible()) return false;
        const state = workbench.list!(1, id)[0]?.state;
        return !managed || state === "idle" || (adapter.queues === true && (state === "running" || state === "waiting"));
      };
      // Only a separately qualified, explicitly consented session can expose
      // the existing managed delivery route. Keep billing and hierarchy guards.
      if (collaborate && (!source.identity || !source.sessions || !source.delivery || !source.tools?.length)) throw Error(denied);
      unregister = integrations.enroll({
        id: integration,
        ...(collaborate && {
          identity: source.identity,
          sessions: source.sessions,
          delivery: source.delivery,
          tools: source.tools,
          ...(conversation === "team" &&
            source.teamOverview && { teamOverview: (id: string) => id === sessionId && eligible() && workbench.list!(1, id)[0]?.reachable === true }),
          requestCall: source.requestCall,
          refuseCall: source.refuseCall,
        }),
        name: descriptor.provider + (adapter.transport === "installed" ? " (Trusted Local)" : " (scripted native check)"),
        // Startup keeps ownerLaunch. A qualified peer endpoint uses the
        // ordinary Provider Managed delivery/reply checks on the same provider.
        billing: collaborate
          ? { provider, providerManaged: true, note: providerWarning(conversation) }
          : (managed ?? { provider, verify: (id) => (maySend(id) ? proof() : { source: "unknown" }) }),
        workbench: {
          desktopOnly: true,
          list: workbench.list,
          conversation: workbench.conversation,
          footer: (row) => {
            if (row.state !== "running" && !maySend(row.sessionId)) {
              if ((conversation || (trial && sent)) && adapter.transport === "installed") {
                const status = workbench.footer?.(row);
                if ((trial && status?.kind === "readonly") || status?.kind === "offline") return status;
              }
              return { kind: "readonly", title: trial && sent ? "The supervised prompt was used. Close this session." : denied };
            }
            return workbench.footer?.(row) ?? { kind: "readonly", title: denied };
          },
        },
        interrupt,
        replies: {
          status: replies.status,
          async send(id, text, _billingId, _ownerCurrent, beforePrompt) {
            if (trial && text !== trial.prompt) return { error: "Only the exact synthetic qualification prompt is allowed." };
            if (typeof text !== "string" || !text.trim() || text.length > 32000 || /^\s*[/@!]/.test(text) || text.includes("\0") || !maySend(id))
              return { error: denied };
            sent = true;
            try {
              // An enrolled client can still have an engine-owned queue. Keep the original leader check through it.
              const result = await replies.send(id, text, undefined, undefined, beforePrompt);
              if ("id" in result) {
                // The ACP session owns the in-flight turn. Only a new owner
                // message after it becomes idle can start a subsequent turn.
                if (managed && !trial) sent = false;
                return result;
              }
              // A full queue refuses one message. It says nothing about the session.
              if (managed && !trial && adapter.queues && eligible()) {
                sent = false;
                return result;
              }
            } catch {
              /* Adapter details stay private. */
            }
            stopReason ??= "send-failed";
            disconnect();
            return { error: denied };
          },
        },
      });
      changed();
    }
    function stop(): Promise<void> {
      clearTimeout(deadline);
      const held = profile.endSupervised(revision!);
      if (!held && !lifetime.signal.aborted) stopReason ??= "authority-lost";
      lifetime.abort();
      stopping ??= startup
        .catch(() => {})
        .then(async () => {
          if (admitted) {
            await adapter.stop();
          }
          if (admitted && !managed) {
            // A missing, late or ambiguous receipt leaves a durable hold. Cleanup
            // must succeed independently of the provider's settlement status.
            try {
              const receipt = adapter.receipt!(billing.finishIncluded(key));
              if (receipt && receipt.provider === provider && receipt.operation === key.operation && receipt.scope === scope)
                billing.reconcileIncluded(receipt);
            } catch {
              /* The pending operation remains visible in Billing. */
            }
          }
          stopped = true;
        })
        .catch(() => {
          stopping = undefined;
          throw Error("Native cleanup is unconfirmed. Retry Close.");
        });
      return stopping;
    }
    // Defer until stop owns the startup promise, including synchronous denials.
    const startup = Promise.resolve().then(open);
    deadline = setTimeout(reachedLimit, sessionMs);
    return {
      ready: startup.catch(() => {
        throw Error(unavailable);
      }),
      key: () => (sessionId && eligible() ? integration + ":" + sessionId : undefined),
      ended: () => lifetime.signal.aborted,
      stop,
      release() {
        if (!stopped) throw Error("Native cleanup is unconfirmed.");
        unregister?.();
        unregister = undefined;
        changed();
      },
    };
  }
  const launcher = new SessionLauncher(
    {
      id: descriptor.id,
      integration,
      name:
        adapter.transport === "installed"
          ? descriptor.provider + " · " + descriptor.executionEnvironment + (conversation === "team" ? " · Team" : " · Owner session")
          : descriptor.provider,
      help:
        adapter.transport === "installed"
          ? conversation
            ? "Defaults are 60 seconds per session and 30 seconds per prompt. Adjust before opening. No automatic recovery."
            : "One attempt, including failed startup. Copy the exact prompt before starting. The session closes within 60 seconds."
          : managed
            ? "Offline owner messaging with Provider Managed billing simulated. No hosted requests."
            : "Offline Subscription Only check with synthetic evidence. No hosted requests.",
    },
    (workspace, _limits, recovery, authorized, duration) => {
      if (recovery !== undefined) throw Error(denied);
      return start(workspace, authorized, duration);
    },
    undefined,
    undefined,
    { slot, profile, billing: managed, durationStore: conversation ? new LimitStore(join(config.dataDir, "session-limits.json")) : undefined },
  );
  return { launcher, descriptor };
}
