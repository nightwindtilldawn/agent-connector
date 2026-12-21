// Offline composition of the native Grok ACP adapter. Intentionally absent
// from grokLaunchers(). Only the scripted responder can supply these pipes.
import { PassThrough } from "node:stream";
import type { IncludedOperation } from "./billing.ts";
import { scriptedGrokSession } from "./messaging/integrations/grok-acp.ts";
import { nativeSessionLauncher, type NativeFixture, type NativeOptions } from "./native-session.ts";
import { GROK_LAUNCH } from "./grok-managed.ts";

interface Script extends Omit<NativeFixture, "connect"> {
  attach(key: IncludedOperation, requests: PassThrough, responses: PassThrough): void;
  authenticated(key: IncludedOperation, sessionId: string): boolean;
}

export function scriptedGrokSessionLauncher(
  options: Pick<NativeOptions, "db" | "registry" | "slot" | "integrations" | "identity" | "changed" | "funding">,
  script: Script,
) {
  const identity = Object.freeze({ ...options.identity });
  if (script.transport !== "scripted" || identity.destination !== "In-memory ACP responder" || !/^grok-\d+\.\d+$/.test(identity.model))
    throw Error("Expected a scripted first-party model.");
  let pipes: PassThrough[] = [];
  const fixture: NativeFixture = {
    transport: "scripted",
    read: (key) => script.read(key),
    receipt: script.receipt?.bind(script),
    async stop() {
      for (const pipe of pipes) pipe.destroy();
      pipes = [];
      await script.stop();
    },
    async connect({ key, signal, current, disconnected }) {
      const input = new PassThrough();
      const output = new PassThrough();
      pipes = [input, output];
      script.attach(key, input, output);
      const session = await scriptedGrokSession({
        input,
        output,
        workspace: identity.workspace,
        expectedModel: identity.model,
        db: options.db,
        signal,
        turnTimeoutMs: 30_000,
        windowMs: 30_000,
        changed: options.changed,
        disconnected,
        supervised: (id) => current() && (id === undefined || script.authenticated(key, id) === true),
      });
      return session.integration;
    },
  };
  return nativeSessionLauncher({
    ...options,
    fixture,
    identity,
    integration: GROK_LAUNCH.id,
    provider: "grok",
    descriptor: {
      id: options.funding === "provider" ? "grok-provider-check" : "grok-subscription-check",
      provider: "Grok Build",
      executionEnvironment: "Trusted Local",
      installation: "Synthetic native profile",
      installationIdentity: identity.installationIdentity,
      configuration: identity.configuration,
      build: identity.build,
      harness: "Unified Grok Build scripted ACP",
      harnessVersion: "1",
      destination: identity.destination,
      disclosure:
        "This check sends your text only to an in-memory responder using a synthetic sign-in. A real Trusted Local Grok client could read outside the selected folder as your Windows user, including Connector data and credentials. This permission covers one scripted session only and cannot enable hosted use.",
    },
  });
}
