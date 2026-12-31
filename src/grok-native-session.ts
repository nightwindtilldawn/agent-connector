// Owner-launched sessions share the private ACP protocol. Installed clients and
// tests have separate identities, evidence scopes and launch paths.
import { PassThrough, type Readable, type Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Requests } from "./requests.ts";
import type { IncludedOperation } from "./billing.ts";
import { grokExternal } from "./grok-external.ts";
import { supervisedGrokSession } from "./messaging/integrations/grok-acp.ts";
import {
  installedDestination,
  releaseId,
  releaseProfile,
  releaseQualified,
  trialPrompt,
  trialReply,
  type InstalledGrokSelection,
} from "./grok-native-policy.ts";
import { nativeSessionLauncher, type NativeAdapter, type NativeOptions } from "./native-session.ts";
import { GROK_LAUNCH } from "./grok-managed.ts";

export type GrokSessionOptions = Pick<NativeOptions, "db" | "registry" | "slot" | "integrations" | "identity" | "changed" | "funding" | "trial">;
export interface NativeAccount extends Pick<NativeAdapter, "ready" | "read" | "receipt"> {
  authenticated(key: IncludedOperation, sessionId: string): boolean;
  /** Which service the admitted sign-in belongs to. It decides what the client must answer when it signs in. */
  route?(key: IncludedOperation): "cursor" | "xai" | undefined;
}
interface Script extends NativeAccount {
  transport: "scripted";
  stop(): Promise<void>;
  attach(key: IncludedOperation, requests: PassThrough, responses: PassThrough): void;
}

export function scriptedGrokSessionLauncher(options: GrokSessionOptions, script: Script) {
  const identity = Object.freeze({ ...options.identity });
  if (script.transport !== "scripted" || identity.destination !== "In-memory ACP responder") throw Error("Expected a scripted first-party model.");
  let pipes: PassThrough[] = [];
  return grokPipeSession({ ...options, identity }, script, {
    installation: "Synthetic native profile",
    harness: "Unified Grok Build scripted ACP",
    disclosure: "This check sends your text only to an in-memory responder using a synthetic sign-in.",
    async open({ key }) {
      const input = new PassThrough(),
        output = new PassThrough();
      pipes = [input, output];
      script.attach(key, input, output);
      return { input, output };
    },
    async stop() {
      for (const pipe of pipes) pipe.destroy();
      pipes = [];
      await script.stop();
    },
  });
}

export interface GrokConversation {
  readonly mode: NonNullable<NativeOptions["conversation"]>;
  readonly requests: Requests;
  readonly dataDir: string;
}
interface GrokPipes {
  conversation?: GrokConversation;
  release?: InstalledGrokSelection;
  installation: string;
  harness: string;
  disclosure: string;
  open(context: Parameters<NativeAdapter["connect"]>[0]): Promise<{ input: Writable; output: Readable; child?: ChildProcessWithoutNullStreams }>;
  stop(): Promise<void>;
}

export function grokPipeSession(options: GrokSessionOptions, account: NativeAccount, pipes: GrokPipes) {
  const identity = Object.freeze({ ...options.identity });
  const processBacked = identity.destination === "Windows ACP fixture";
  const installed = identity.destination === installedDestination;
  const release = pipes.release;
  const followup = pipes.conversation && Object.freeze({ ...pipes.conversation });
  const mode = followup?.mode;
  if (followup && (!installed || !mode || options.trial)) throw Error("Invalid native conversation.");
  if (installed) {
    if (
      !release ||
      options.funding !== "provider" ||
      release.installation !== pipes.installation ||
      identity.installationIdentity !== releaseProfile(release, mode).identity.installationIdentity ||
      identity.configuration !== releaseProfile(release, mode).identity.configuration ||
      !releaseQualified(options.registry, release, mode)
    )
      throw Error("Hosted Grok is disabled.");
  } else if (release || !/^grok-\d+\.\d+$/.test(identity.model) || (!processBacked && identity.destination !== "In-memory ACP responder"))
    throw Error("Hosted Grok is disabled.");
  const adapter: NativeAdapter = {
    transport: installed ? "installed" : processBacked ? "windows-fixture" : "scripted",
    external: release && (mode === "owner" || mode === "collaboration") ? (key) => grokExternal(options.db, options.registry, release, mode, key) : undefined,
    ready: account.ready?.bind(account),
    read: (key) => account.read(key),
    receipt: account.receipt?.bind(account),
    stop: () => pipes.stop(),
    async connect(context) {
      const { key, signal, current, disconnected } = context;
      const { input, output, child } = await pipes.open(context);
      if (signal.aborted || !current()) throw Error("Native startup cancelled.");
      // An installed client must say whose sign-in it uses. Test responders keep xAI's empty answer.
      const signIn = account.route?.(key) ?? (installed ? undefined : "xai");
      if (!signIn) throw Error("Native login unavailable.");
      const session = await supervisedGrokSession({
        signIn,
        externalId: context.external?.nativeId,
        recheckReplay: context.external?.unchanged,
        expectedReplay: context.external?.expectedReplay,
        input,
        output,
        workspace: identity.workspace,
        expectedModel: identity.model,
        installedTrial: installed && !mode ? { expectedReply: trialReply } : undefined,
        conversation: mode,
        requests: followup && mode !== "owner" ? followup.requests : undefined,
        relay: (mode === "collaboration" || mode === "team") && child && followup ? { child, dataDir: followup.dataDir } : undefined,
        db: options.db,
        signal,
        turnTimeoutMs: context.promptWindowMs,
        windowMs: context.promptWindowMs,
        changed: options.changed,
        disconnected,
        supervised: (id) => current() && (id === undefined || account.authenticated(key, id) === true),
      });
      return session.integration;
    },
  };
  return nativeSessionLauncher({
    ...options,
    conversation: mode,
    trial: release && !mode ? { id: releaseId(release), prompt: trialPrompt } : options.trial,
    adapter,
    identity,
    integration: GROK_LAUNCH.id,
    provider: "grok",
    descriptor: release
      ? releaseProfile(release, mode).base
      : {
          id: (options.funding === "provider" ? "grok-provider-check" : "grok-subscription-check") + (processBacked ? "-process" : ""),
          provider: "Grok Build",
          executionEnvironment: "Trusted Local",
          installation: pipes.installation,
          installationIdentity: identity.installationIdentity,
          configuration: identity.configuration,
          build: identity.build,
          harness: pipes.harness,
          harnessVersion: "1",
          destination: identity.destination,
          disclosure:
            pipes.disclosure +
            " A real Trusted Local Grok client could read outside the selected folder as your Windows user, including Connector data and credentials. This permission covers one scripted session only and cannot enable hosted use.",
        },
  });
}
