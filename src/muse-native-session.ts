// A desktop-owner Muse Code session against a scripted in-memory MSP peer.
// Offline qualification only (docs/muse.md). Nothing registers this in the
// engine, and no installed client, process, sign-in or hosted route exists here.
import { PassThrough } from "node:stream";
import type { IncludedOperation } from "./billing.ts";
import { MUSE_PROVIDER } from "./messaging/integrations/muse.ts";
import { MUSE_MANAGED, scriptedMuseSession } from "./messaging/integrations/muse-session.ts";
import { nativeSessionLauncher, type NativeAdapter, type NativeOptions } from "./native-session.ts";

export const museDestination = "In-memory MSP responder";
export type MuseSessionOptions = Pick<NativeOptions, "db" | "registry" | "slot" | "integrations" | "identity" | "changed">;
export interface MuseScript extends Pick<NativeAdapter, "read"> {
  transport: "scripted";
  /** Whether the synthetic sign-in still owns this exact session. */
  authenticated(key: IncludedOperation, sessionId: string): boolean;
  attach(key: IncludedOperation, requests: PassThrough, responses: PassThrough): void;
  stop(): Promise<void>;
}

/**
 * Provider Managed only. Included use has no qualifying proof, so there is no
 * subscription route to offer. The owner's override for this provider, the
 * execution profile and the synthetic identity are each checked on every step.
 */
export function scriptedMuseSessionLauncher(options: MuseSessionOptions, script: MuseScript) {
  if (options.db.prepare("PRAGMA database_list").get()?.file !== "") throw Error("A disposable in-memory ledger is required.");
  const identity = Object.freeze({ ...options.identity });
  if (script.transport !== "scripted" || identity.destination !== museDestination) throw Error("Hosted Muse Code is disabled.");
  let pipes: PassThrough[] = [];
  const adapter: NativeAdapter = {
    transport: "scripted",
    read: (key) => script.read(key),
    async stop() {
      for (const pipe of pipes) pipe.destroy();
      pipes = [];
      await script.stop();
    },
    async connect({ key, signal, current, disconnected }) {
      const input = new PassThrough(),
        output = new PassThrough();
      pipes = [input, output];
      script.attach(key, input, output);
      if (signal.aborted || !current()) throw Error("Native startup cancelled.");
      const session = await scriptedMuseSession({
        input,
        output,
        workspace: identity.workspace,
        expectedModel: identity.model,
        db: options.db,
        signal,
        turnTimeoutMs: 30_000,
        changed: options.changed,
        disconnected,
        supervised: (id) => current() && (id === undefined || script.authenticated(key, id) === true),
      });
      return session.integration;
    },
  };
  return nativeSessionLauncher({
    ...options,
    funding: "provider",
    adapter,
    identity,
    integration: MUSE_MANAGED,
    provider: MUSE_PROVIDER,
    descriptor: {
      id: "muse-provider-check",
      provider: "Muse Code",
      executionEnvironment: "Trusted Local",
      installation: "Synthetic native profile",
      installationIdentity: identity.installationIdentity,
      configuration: identity.configuration,
      build: identity.build,
      harness: "Muse Code scripted MSP",
      harnessVersion: "1",
      destination: identity.destination,
      disclosure:
        "This check sends your text only to an in-memory responder using a synthetic sign-in. A real Trusted Local Muse Code client could read outside the selected folder as your Windows user, including Connector data and credentials. This permission covers one scripted session only and cannot enable hosted use.",
    },
  });
}
