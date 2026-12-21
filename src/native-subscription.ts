// One desktop-owner exchange. There is deliberately no engine registration,
// provider login, HTTP transport or configuration switch in this milestone.
import { createHash, randomUUID } from "node:crypto";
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
export interface SubscriptionEvidence extends NativeIdentity {
  operation: string;
  at: number;
  expires: number;
  authentication: "native" | "key" | "unknown";
  billingModel: "prepaid" | "on-demand" | "unknown";
  onDemandEnabled: boolean;
  firstPartyIncluded: boolean;
  allowanceAvailable: boolean;
  // Must cover startup, auxiliary work, retries and a request crossing exhaustion.
  includedOnlyEnforced: boolean;
  paidFallback: boolean;
  grantFallback: boolean;
  autoTopUp: boolean;
  alternateCredentials: boolean;
}
export interface NativeFixture {
  transport: "scripted";
  // Trusted local adapter observations, never supplied by an API request.
  read(key: IncludedOperation): SubscriptionEvidence | undefined;
  connect(options: { key: IncludedOperation; signal: AbortSignal; current(): boolean; disconnected(): void }): Promise<AgentIntegration>;
  // Own any partial setup too. Only resolve after all work has stopped.
  stop(): Promise<void>;
  receipt(key: Settlement): IncludedReceipt | undefined;
}
const fields = ["account", "tenant", "signIn", "workspace", "model", "installationIdentity", "build", "configuration", "destination"] as const;
const unavailable = "Native subscription eligibility is unconfirmed.";
const denied = "This supervised exchange is unavailable.";

function matchesScope(identity: NativeIdentity, evidence: SubscriptionEvidence, key: IncludedOperation) {
  return (
    fields.every((k) => evidence[k] === identity[k]) &&
    key.operation === evidence.operation &&
    fresh(evidence.at) &&
    Number.isSafeInteger(evidence.expires) &&
    evidence.expires > Date.now() &&
    evidence.authentication === "native" &&
    (evidence.billingModel === "prepaid" || evidence.billingModel === "on-demand") &&
    evidence.onDemandEnabled === false &&
    evidence.firstPartyIncluded === true &&
    evidence.allowanceAvailable === true &&
    evidence.includedOnlyEnforced === true &&
    evidence.paidFallback === false &&
    evidence.grantFallback === false &&
    evidence.autoTopUp === false &&
    evidence.alternateCredentials === false
  );
}

export interface SubscriptionOptions {
  db: Db;
  registry: Registry;
  integrations: Integrations;
  slot: LaunchSlot;
  descriptor: ExecutionProfileDescriptor;
  identity: NativeIdentity;
  integration: string;
  provider: string;
  fixture: NativeFixture;
  changed(): void;
}

export function nativeSubscriptionLauncher(options: SubscriptionOptions) {
  const { db, registry, slot, integrations, fixture, provider, integration, changed } = options;
  const identity = Object.freeze({ ...options.identity });
  const base = options.descriptor;
  if (
    fixture.transport !== "scripted" ||
    !integrations.checksBilling ||
    fields.some((k) => typeof identity[k] !== "string" || !identity[k].trim()) ||
    identity.workspace !== canonicalPath(identity.workspace) ||
    identity.installationIdentity !== base.installationIdentity ||
    identity.build !== base.build ||
    identity.destination !== base.destination ||
    identity.configuration !== base.configuration
  )
    throw Error(unavailable);
  const binding = createHash("sha256")
    .update(JSON.stringify(["scripted-subscription/1", provider, integration, ...fields.map((k) => identity[k])]))
    .digest("hex");
  const descriptor = Object.freeze({
    ...base,
    installationIdentity: binding,
    configuration: base.configuration + " · " + JSON.stringify([identity.account, identity.tenant, identity.model, identity.workspace]),
  });
  const billing = new Billing(db);
  const profile = new ExecutionProfile(descriptor, registry, new AuditLog(db), undefined, "included-only");
  const scope = profileQuery(descriptor, "billing").subject;
  let consumed: string | undefined;
  function start(workspace: string, authorized: () => boolean): OwnedSession {
    const revision = profile.view(true).revision;
    if (!revision || revision === consumed || workspace !== identity.workspace || !authorized()) throw Error(denied);
    consumed = revision;
    const key = Object.freeze({ provider, operation: randomUUID(), scope });
    const lifetime = new AbortController();
    let current = true;
    let claimed = false;
    let sessionId: string | undefined;
    let unregister: (() => void) | undefined;
    let stopping: Promise<void> | undefined;
    let stopped = false;
    let sent = false;
    let deadline: NodeJS.Timeout | undefined;
    function eligible() {
      if (!current || lifetime.signal.aborted) return false;
      try {
        const evidence = fixture.read(key);
        current =
          !!evidence && matchesScope(identity, evidence, key) && authorized() && profile.allows("billing") && (!claimed || billing.includedCurrent(key));
      } catch {
        current = false;
      }
      if (!current) disconnect();
      return current;
    }
    function proof(): BillingProof {
      return eligible() ? { source: "subscription", paidFallback: false } : { source: "unknown" };
    }
    function disconnect() {
      if (!lifetime.signal.aborted) void stop().catch(() => changed());
    }
    async function open() {
      const evidence = proof();
      if (billing.beginIncluded(key, evidence)) throw Error(unavailable);
      claimed = true;
      if (!eligible()) throw Error(unavailable);
      const source = await fixture.connect({ key, signal: lifetime.signal, current: eligible, disconnected: disconnect });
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
      const maySend = (id: string) => id === sessionId && !sent && eligible();
      // Explicit allowlist. No delivery, tools, relay, tasks, checkpoints or peer sessions.
      unregister = integrations.enroll({
        id: integration,
        name: descriptor.provider + " (scripted subscription check)",
        billing: { provider, verify: (id) => (maySend(id) ? proof() : { source: "unknown" }) },
        workbench: {
          desktopOnly: true,
          list: workbench.list,
          conversation: workbench.conversation,
          footer: (row) =>
            row.state !== "running" && !maySend(row.sessionId)
              ? { kind: "readonly", title: denied }
              : (workbench.footer?.(row) ?? { kind: "readonly", title: denied }),
        },
        interrupt,
        replies: {
          status: replies.status,
          async send(id, text) {
            if (typeof text !== "string" || !text.trim() || text.length > 32000 || /^\s*[/@!]/.test(text) || text.includes("\0") || !maySend(id))
              return { error: denied };
            sent = true;
            try {
              const result = await replies.send(id, text);
              if ("id" in result) return result;
            } catch {
              /* Adapter details stay private. */
            }
            disconnect();
            return { error: denied };
          },
        },
      });
      changed();
    }
    function stop(): Promise<void> {
      clearTimeout(deadline);
      lifetime.abort();
      stopping ??= startup
        .catch(() => {})
        .then(async () => {
          if (claimed) {
            await fixture.stop();
            // A missing, late or ambiguous receipt leaves a durable hold. Cleanup
            // must succeed independently of the provider's settlement status.
            try {
              const receipt = fixture.receipt(billing.finishIncluded(key));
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
    deadline = setTimeout(disconnect, 60_000);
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
    { id: descriptor.id, integration, name: descriptor.provider, help: descriptor.disclosure },
    (workspace, _limits, recovery, authorized) => {
      if (recovery !== undefined) throw Error(denied);
      return start(workspace, authorized);
    },
    undefined,
    undefined,
    { slot, profile },
  );
  return { launcher, descriptor };
}
