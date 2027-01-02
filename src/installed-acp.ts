import type { NativePolicy, NativeRelease } from "./native-policy.ts";
import { qualified } from "./native-policy.ts";
import { nativeReleases } from "./native-releases.ts";
import { config } from "./config.ts";
import type { AgentAccess } from "./messaging/access.ts";
import { acpSession, type AcpDialect } from "./messaging/integrations/acp-session.ts";
import { stagedPipes } from "./native-process.ts";
import { nativeSessionLauncher, type NativeAdapter, type NativeConversation, type NativeOptions } from "./native-session.ts";
import type { Registry } from "./registry/registry.ts";
import type { Requests } from "./requests.ts";
import { LaunchSlot } from "./session-launcher.ts";

export interface AcpClient {
  policy: NativePolicy;
  dialect: AcpDialect;
  image: string;
  environment(home: string, scratch: string, conversation?: NativeConversation): NodeJS.ProcessEnv;
  account?(executable: string, build: string, home: string, signal: AbortSignal, check: () => void): Promise<string | undefined>;
  arguments(scratch: string): string[];
  privatePeerArguments?(scratch: string): string[];
}
type Options = Pick<NativeOptions, "db" | "registry" | "integrations" | "slot" | "changed"> & { access: AgentAccess; requests: Requests; dataDir: string };

export type AcpOptions = Omit<Options, "slot">;
async function installedAcp(client: AcpClient, options: Options, release: NativeRelease, selected: () => boolean, conversation: NativeConversation) {
  const { policy } = client;
  const { access, db, registry, integrations, slot, changed, requests, dataDir } = options;
  const reviewed = () => qualified(policy, registry, release, conversation);
  if (dataDir !== config.dataDir || !selected() || !reviewed()) throw Error("Conversation not qualified.");
  const { file, signIn, directories, ...candidate } = release;
  const measured = await policy.measure(candidate, dataDir, policy.maxAge(conversation));
  if (measured.selection.file !== file || measured.selection.signIn !== signIn || measured.selection.directories !== directories || !selected())
    throw Error("Installation changed. Requalify this release.");
  const { identity, base } = policy.profile(release, conversation);
  const { home, workspace, installation, build, model } = release;
  const current = () => selected() && measured.valid() && reviewed();
  const isolated = conversation === "team" || conversation === "collaboration" ? client.privatePeerArguments : undefined;
  const pipes = stagedPipes({
    executable: installation,
    build,
    workspace,
    image: client.image,
    check() {
      if (!current()) throw Error("Native launch authority changed.");
    },
    environment: (scratch) => client.environment(home, scratch, conversation),
    privateWorkspace: !!isolated,
    arguments: isolated ?? client.arguments,
  });
  const adapter: NativeAdapter = {
    transport: "installed",
    queues: true,
    ready: current,
    // The launch passes no API key. The signed-in
    // account is left. Which account that is stays the owner's statement.
    read: (key) =>
      key.provider === policy.provider && current()
        ? { ...identity, authentication: "native", alternateCredentials: false, expires: release.expires, at: Date.now() }
        : undefined,
    stop: pipes.stop,
    async connect(context) {
      const { signal, current: admitted, disconnected } = context;
      const read = client.account;
      const verifyAccount = read
        ? async () => {
            const check = () => {
              if (!admitted() || !current() || signal.aborted) throw Error("Launch cancelled.");
            };
            check();
            if ((await read(installation, build, home, signal, check)) !== release.account) throw Error("Review this account again.");
            check();
          }
        : undefined;
      await verifyAccount?.();
      const { input, output, child, cwd, processEnd } = await pipes.open(context);
      if (signal.aborted || !admitted()) throw Error("Native startup cancelled.");
      let session: string | undefined;
      const { integration } = await acpSession(client.dialect, {
        input,
        output,
        workspace,
        model,
        conversation,
        db,
        access,
        signal,
        stopReason: () => processEnd() ?? context.stopReason?.(),
        verifyAccount,
        windowMs: context.promptWindowMs,
        // The client can update itself. A replaced copy was never reviewed.
        current(nativeId) {
          if (nativeId !== undefined) session ??= nativeId;
          return (nativeId === undefined || nativeId === session) && pipes.unchanged() && admitted();
        },
        disconnected,
        changed,
        ...(conversation !== "owner" && { requests }),
        ...((conversation === "collaboration" || conversation === "team") && { relay: { child, dataDir, ...(isolated && { cwd, integrations }) } }),
      });
      return integration;
    },
  };
  const { launcher } = nativeSessionLauncher({
    db,
    registry,
    integrations,
    slot,
    changed,
    identity,
    conversation,
    adapter,
    funding: "provider",
    integration: policy.integration,
    provider: policy.provider,
    descriptor: base,
  });
  return { launcher, valid: measured.valid };
}

/** The reviewed installations this engine can open. An unreviewed one is never listed as ready. */
export function acpReleases(client: AcpClient, options: Omit<Options, "slot">, registry: Registry) {
  const { policy } = client;
  const slot = new LaunchSlot();
  return nativeReleases(
    options.db,
    registry,
    options.dataDir,
    (release, current, mode) => {
      if (!mode) throw Error("Choose a session type.");
      return installedAcp(client, { ...options, slot }, release, current, mode);
    },
    undefined,
    policy,
  );
}
