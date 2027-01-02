// One installation channel per adapter. These helpers are for local trusted
// code. No MCP, plugin or ledger input may supply an adapter or a callback.
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { basename, dirname } from "node:path/win32";
import type { Db } from "./db.ts";
import { DiagnosticLifecycle, installationQuery, numericVersion, watchDiagnostics } from "./diagnostics.ts";
import { diagnosticPin, installationFileIdentity } from "./windows-installation.ts";
import { checkStaging, isolatedCheck, withWindowsImage, type WindowsImage } from "./windows-check.ts";

export interface ClientAdapter {
  readonly provider: string;
  readonly channel: string;
  // Preserve the high-water mark when renaming a public channel.
  readonly ledgerChannel?: string;
  readonly instance?: string;
  conflicts?(path: string, file: string): boolean;
  readonly binary: string;
  readonly publisher: string;
  readonly product?: string;
  locate(signal: AbortSignal): Promise<string | undefined>;
  // Exact signed-out command, never an inherited environment or arguments
  // supplied by a user. The result is *only* evidence for that command.
  version?: {
    revision: string;
    environment(home: string): NodeJS.ProcessEnv;
    parse(output: string): string | undefined;
  };
  watchEnrolled?(db: Db): () => Promise<void>;
}

const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export function clientSlot(a: ClientAdapter, kind: "image" | "version" = "image") {
  const key = a.ledgerChannel ?? a.channel;
  return { provider: a.provider, harness: key + "/" + kind, installation: a.instance ? key + ":" + a.instance : key };
}

// Explicit side-by-side installations never inherit an automatic enrollment.
export function atInstallation(adapter: ClientAdapter, instance: string, path: string): ClientAdapter {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(instance) || !/^[a-z]:\\/i.test(path) || basename(path).toLowerCase() !== adapter.binary)
    throw Error("Invalid installation selector.");
  return { ...adapter, instance, locate: async () => path, watchEnrolled: undefined };
}

// Parse only the fixed header fields under the verified signature lock.
export async function x64Image(image: WindowsImage) {
  const file = await open(image.exe, "r");
  try {
    const dos = Buffer.alloc(64),
      pe = Buffer.alloc(26);
    if ((await file.read(dos, 0, 64, 0)).bytesRead !== 64 || dos.readUInt16LE(0) !== 0x5a4d) return false;
    const offset = dos.readUInt32LE(60);
    if (offset < 64 || (await file.read(pe, 0, 26, offset)).bytesRead !== 26) return false;
    return (
      pe.readUInt32LE(0) === 0x4550 && pe.readUInt16LE(4) === 0x8664 && (pe.readUInt16LE(22) & 0x2002) === 2 && pe.readUInt16LE(24) === 0x20b && image.current()
    );
  } finally {
    await file.close();
  }
}

const standard = { measure: withWindowsImage, layout: x64Image, stage: checkStaging, probe: isolatedCheck, parent: diagnosticPin };
export type OfflineChecks = typeof standard;
export interface CompatibilityReport {
  provider: string;
  channel: string;
  instance: string | null;
  executable: string;
  identity: string;
  sha256: string;
  fileVersion: string | null;
  imageX64: boolean;
  stageIntegrity: boolean;
  isolatedVersion: string | null;
}

// Called directly by the local operator, or by the passive monitor without
// a launch approval. An approval is scoped to this invocation and digest.
export async function inspectClient(
  db: Db,
  adapter: ClientAdapter,
  signal: AbortSignal,
  requestedDigest?: string,
  checks: OfflineChecks = standard,
  requestedIdentity?: string,
): Promise<CompatibilityReport> {
  const lifecycle = new DiagnosticLifecycle(db);
  const location = clientSlot(adapter);
  const query = installationQuery(location);
  const retire = lifecycle.onDiscoveryFailure(query);
  let measured = false;
  try {
    signal.throwIfAborted();
    const path = await adapter.locate(signal);
    if (!path || !/^[a-z]:\\/i.test(path) || basename(path).toLowerCase() !== adapter.binary) throw Error("Native installation unavailable.");
    signal.throwIfAborted();
    const parent = await checks.parent(dirname(path), signal);
    signal.throwIfAborted();
    return await checks.measure(
      path,
      async (image) => {
        if (image.exe !== path || image.publisher !== adapter.publisher || (adapter.product && image.product !== adapter.product))
          throw Error("Unverified installation.");
        const current = () => !signal.aborted && image.current() && parent.current() && !adapter.conflicts?.(path, image.identity);
        const fileVersion = numericVersion.test(image.version) ? image.version : null;
        const profile = {
          ...location,
          id: "offline-image",
          harnessVersion: fileVersion ?? "unreported",
          build: image.sha256,
          installationIdentity: digest(location, adapter.channel, path, parent.id, image.identity, image.publisher, image.product, image.version, image.sha256),
          executionEnvironment: "Windows x64",
          configuration: "signed file/1",
          destination: "disposable local files",
          disclosure: "no client execution",
        };
        const selected = async () => {
          if (!current() || (await adapter.locate(signal)) !== path || !current()) throw Error("Changed installation.");
        };
        await selected();
        if (requestedIdentity !== undefined && requestedIdentity !== profile.installationIdentity) throw Error("Changed installation selection.");
        measured = true;
        const result = await lifecycle.refresh({
          profile,
          current,
          checks: [
            {
              operation: "image-x64",
              contract: "signed-pe32plus/1",
              run: async () => {
                const ok = await checks.layout(image);
                await selected();
                return ok;
              },
            },
            {
              operation: "stage-integrity",
              contract: "exclusive-copy-sha256/1",
              run: async () => {
                const ok = await checks.stage(image, signal);
                await selected();
                return ok;
              },
            },
          ],
        });
        await selected();
        const report: CompatibilityReport = {
          provider: adapter.provider,
          channel: adapter.channel,
          instance: adapter.instance ?? null,
          executable: path,
          identity: profile.installationIdentity,
          sha256: image.sha256,
          fileVersion,
          imageX64: result("image-x64"),
          stageIntegrity: result("stage-integrity"),
          isolatedVersion: null,
        };
        if (requestedDigest === undefined) return report;
        const contract = adapter.version;
        const allowed = () => requestedDigest === image.sha256 && result("image-x64") && result("stage-integrity");
        if (!contract || !allowed() || (checks.probe === isolatedCheck && !requestedIdentity)) throw Error("No matching isolated check authorization.");
        // No startup or scheduled scan enters this path. Use only a freshly
        // measured, explicitly requested image and an isolated signed-out copy.
        report.isolatedVersion = await lifecycle.version(
          {
            ...profile,
            ...clientSlot(adapter, "version"),
            id: "offline-version",
            executionEnvironment: "Windows x64 AppContainer",
            installationIdentity: digest(profile.installationIdentity, result.generation),
            configuration: "empty home/1",
            destination: "isolated --version",
            disclosure: "no login, prompt or external network",
          },
          contract.revision,
          allowed,
          async (valid) => {
            await selected();
            if (!valid()) throw Error("Version request withdrawn.");
            const { code, output } = await checks.probe({ ...image, current: valid }, contract.environment, ["--version"], undefined, signal, selected);
            await selected();
            const version = code === 0 && output.length <= 256 ? contract.parse(output.trim()) : undefined;
            if (!version || (fileVersion && fileVersion !== version && fileVersion !== version + ".0")) throw Error("Unverified version output.");
            return version;
          },
        );
        return report;
      },
      signal,
    );
  } catch (error) {
    if (!measured && !signal.aborted) retire();
    throw error;
  }
}

export function watchClients(db: Db, adapters: readonly ClientAdapter[], inspect = inspectClient, identity = installationFileIdentity) {
  const stops = adapters.flatMap((adapter) => {
    const passive = watchDiagnostics(
      db,
      installationQuery(clientSlot(adapter)),
      async (signal) => {
        const path = await adapter.locate(signal).catch(() => undefined);
        signal.throwIfAborted();
        const file = path && identity(path);
        return file && digest(path, file);
      },
      async (signal) => {
        await inspect(db, adapter, signal);
      },
      "passive",
      adapter.channel,
    );
    return adapter.watchEnrolled ? [passive, adapter.watchEnrolled(db)] : [passive];
  });
  return async () => {
    await Promise.all(stops.map((stop) => stop()));
  };
}
