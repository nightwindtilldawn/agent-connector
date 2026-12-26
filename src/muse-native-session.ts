// A desktop-owner Muse Code session over MSP: against a scripted in-memory peer,
// or against a local test program started as a real process. Offline qualification
// only (docs/muse.md). Nothing registers this in the engine, and no installed client,
// sign-in or hosted route exists here.
import { PassThrough, type Readable, type Writable } from "node:stream";
import type { IncludedOperation } from "./billing.ts";
import { MUSE_PROVIDER } from "./messaging/integrations/muse.ts";
import { MUSE_MANAGED, scriptedMuseSession } from "./messaging/integrations/muse-session.ts";
import { nativeSessionLauncher, type NativeAdapter, type NativeOptions } from "./native-session.ts";
import { DURATION_BOUNDS } from "./session-limits.ts";

export const museDestination = "In-memory MSP responder";
export const museFixtureDestination = "Windows MSP fixture";
/** From the first frame sent to an open session. A host that takes longer is stopped. */
export const MUSE_START_TIMEOUT_MS = 20_000;
/** The longest turn: the top of the prompt window the owner can set for a native session. */
export const MUSE_TURN_LIMIT_MS = DURATION_BOUNDS.windowMs[1];
export type MuseSessionOptions = Pick<NativeOptions, "db" | "registry" | "slot" | "integrations" | "identity" | "changed">;
export interface MuseAccount extends Pick<NativeAdapter, "read"> {
  /** Whether the synthetic sign-in still owns this exact session. */
  authenticated(key: IncludedOperation, sessionId: string): boolean;
}
export interface MuseScript extends MuseAccount {
  transport: "scripted";
  attach(key: IncludedOperation, requests: PassThrough, responses: PassThrough): void;
  stop(): Promise<void>;
}

/**
 * Provider Managed only. Included use has no qualifying proof, so there is no
 * subscription route to offer. The owner's override for this provider, the
 * execution profile and the synthetic identity are each checked on every step.
 */
export function scriptedMuseSessionLauncher(options: MuseSessionOptions, script: MuseScript) {
  if (script.transport !== "scripted" || options.identity.destination !== museDestination) throw Error("Hosted Muse Code is disabled.");
  return musePipeSession(options, script, {
    installation: "Synthetic native profile",
    harness: "Muse Code scripted MSP",
    disclosure: "This check sends your text only to an in-memory responder using a synthetic sign-in.",
    ...scriptedMusePipes(script),
  });
}

/** One in-memory pair at a time, owned from open until the script's own stop has finished. */
export function scriptedMusePipes(script: Pick<MuseScript, "attach" | "stop">): Pick<MusePipes, "open" | "stop"> {
  let held: PassThrough[] | undefined;
  let stopping: Promise<void> | undefined;
  return {
    async open({ key }) {
      if (held || stopping) throw Error("Native launch already started.");
      const input = new PassThrough(),
        output = new PassThrough();
      held = [input, output];
      script.attach(key, input, output);
      return { input, output };
    },
    stop() {
      stopping ??= (async () => {
        for (const pipe of held ?? []) pipe.destroy();
        // A failed stop keeps the pair owned, so it can be retried and nothing opens under it.
        await script.stop();
        held = undefined;
      })().finally(() => {
        stopping = undefined;
      });
      return stopping;
    },
  };
}

export interface MusePipes {
  installation: string;
  harness: string;
  disclosure: string;
  /** The data folder the host must report. Required for a process. */
  home?: string;
  startTimeoutMs?: number;
  open(context: Parameters<NativeAdapter["connect"]>[0]): Promise<{ input: Writable; output: Readable }>;
  /** Resolves only after every process and pipe of the launch has gone. */
  stop(): Promise<void>;
}

/**
 * The adapter the shared launcher drives. Exported so a test can call it with a prompt window
 * the shared launcher does not pass today. In-memory pipes or the Windows test program only.
 */
export function museAdapter(options: Pick<MuseSessionOptions, "db" | "identity" | "changed">, account: MuseAccount, pipes: MusePipes): NativeAdapter {
  if (options.db.prepare("PRAGMA database_list").get()?.file !== "") throw Error("A disposable in-memory ledger is required.");
  const identity = Object.freeze({ ...options.identity });
  const processBacked = identity.destination === museFixtureDestination;
  const start = pipes.startTimeoutMs ?? MUSE_START_TIMEOUT_MS;
  if (
    (!processBacked && identity.destination !== museDestination) ||
    processBacked !== (pipes.home !== undefined) ||
    !Number.isSafeInteger(start) ||
    start <= 0 ||
    start > 60_000
  )
    throw Error("Hosted Muse Code is disabled.");
  return {
    transport: processBacked ? "windows-fixture" : "scripted",
    read: (key) => account.read(key),
    stop: () => pipes.stop(),
    async connect(context) {
      const { key, signal, current, disconnected } = context;
      // The launcher's prompt window is the turn limit. A value outside the owner's range is refused before anything starts.
      const turn = context.promptWindowMs;
      if (!Number.isSafeInteger(turn) || turn <= 0 || turn > MUSE_TURN_LIMIT_MS) throw Error("Invalid native prompt window.");
      // One clock for the whole start: staging, the process, the handshake and the new session.
      const starting = new AbortController();
      const timer = setTimeout(() => starting.abort(), start);
      const limited = AbortSignal.any([signal, starting.signal]);
      try {
        const { input, output } = await pipes.open({ ...context, signal: limited });
        if (limited.aborted || !current()) throw Error("Native startup cancelled.");
        const session = await scriptedMuseSession({
          input,
          output,
          workspace: identity.workspace,
          expectedModel: identity.model,
          account: identity.account,
          home: pipes.home,
          db: options.db,
          signal: limited,
          turnTimeoutMs: turn,
          changed: options.changed,
          disconnected,
          supervised: (id) => current() && (id === undefined || account.authenticated(key, id) === true),
        });
        return session.integration;
      } finally {
        // An open session lives until the launcher's own signal. Only the start is on this clock.
        clearTimeout(timer);
      }
    },
  };
}

/** One owner session over the pipes the caller opens. In-memory pipes or the Windows test program only. */
export function musePipeSession(options: MuseSessionOptions, account: MuseAccount, pipes: MusePipes) {
  const adapter = museAdapter(options, account, pipes);
  const identity = Object.freeze({ ...options.identity });
  const processBacked = adapter.transport === "windows-fixture";
  return nativeSessionLauncher({
    ...options,
    funding: "provider",
    adapter,
    identity,
    integration: MUSE_MANAGED,
    provider: MUSE_PROVIDER,
    descriptor: {
      id: "muse-provider-check" + (processBacked ? "-process" : ""),
      provider: "Muse Code",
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
        " A real Trusted Local Muse Code client could read outside the selected folder as your Windows user, including Connector data and credentials. This permission covers one scripted session only and cannot enable hosted use.",
    },
  });
}
