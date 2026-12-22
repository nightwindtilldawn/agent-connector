// Owner-only sessions share the private ACP protocol. Installed clients and
// tests have separate identities, evidence scopes and launch paths.
import { PassThrough, type Readable, type Writable } from "node:stream";
import type { IncludedOperation } from "./billing.ts";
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
export interface NativeAccount extends Pick<NativeAdapter, "read" | "receipt"> {
  authenticated(key: IncludedOperation, sessionId: string): boolean;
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

interface GrokPipes {
  release?: InstalledGrokSelection;
  installation: string;
  harness: string;
  disclosure: string;
  open(context: Parameters<NativeAdapter["connect"]>[0]): Promise<{ input: Writable; output: Readable }>;
  stop(): Promise<void>;
}

export function grokPipeSession(options: GrokSessionOptions, account: NativeAccount, pipes: GrokPipes) {
  const identity = Object.freeze({ ...options.identity });
  const processBacked = identity.destination === "Windows ACP fixture";
  const installed = identity.destination === installedDestination;
  const release = pipes.release;
  if (installed) {
    if (
      !release ||
      options.funding !== "provider" ||
      release.installation !== pipes.installation ||
      identity.installationIdentity !== releaseProfile(release).identity.installationIdentity ||
      !releaseQualified(options.registry, release)
    )
      throw Error("Hosted Grok is disabled.");
  } else if (release || !/^grok-\d+\.\d+$/.test(identity.model) || (!processBacked && identity.destination !== "In-memory ACP responder"))
    throw Error("Hosted Grok is disabled.");
  const adapter: NativeAdapter = {
    transport: installed ? "installed" : processBacked ? "windows-fixture" : "scripted",
    read: (key) => account.read(key),
    receipt: account.receipt?.bind(account),
    stop: () => pipes.stop(),
    async connect(context) {
      const { key, signal, current, disconnected } = context;
      const { input, output } = await pipes.open(context);
      if (signal.aborted || !current()) throw Error("Native startup cancelled.");
      const session = await supervisedGrokSession({
        input,
        output,
        workspace: identity.workspace,
        expectedModel: identity.model,
        installedTrial: installed ? { expectedReply: trialReply } : undefined,
        db: options.db,
        signal,
        turnTimeoutMs: 30_000,
        windowMs: 30_000,
        changed: options.changed,
        disconnected,
        supervised: (id) => current() && (id === undefined || account.authenticated(key, id) === true),
      });
      return session.integration;
    },
  };
  return nativeSessionLauncher({
    ...options,
    trial: release ? { id: releaseId(release), prompt: trialPrompt } : options.trial,
    adapter,
    identity,
    integration: GROK_LAUNCH.id,
    provider: "grok",
    descriptor: release
      ? releaseProfile(release).base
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
