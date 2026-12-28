import { z } from "zod";
import { createHash } from "node:crypto";
import { createWriteStream, mkdirSync, readdirSync, existsSync, constants, copyFileSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Db } from "../db.ts";
import { atInstallation, inspectClient } from "../client-compatibility.ts";
import { clientAdapters } from "./client-adapters.ts";
import { directoryPin, temporaryDirectory } from "../windows-installation.ts";
import { fileSha256 } from "../knowledge/qualified-builds.ts";

export type SetupAgent = "antigravity" | "muse";
const distribution = {
  antigravity: { channel: "antigravity-cli", folder: "AntigravitySessions" },
  muse: { channel: "muse-native", folder: "MuseSessions" },
};
export const setupRoot = (key: SetupAgent) => join(process.env.LOCALAPPDATA!, "AgentConnector", distribution[key].folder);
const adapterFor = (key: SetupAgent) => clientAdapters.find((a) => a.channel === distribution[key].channel)!;
export function artifactUrl(key: SetupAgent, raw: unknown) {
  const url = new URL(z.string().max(8192).parse(raw));
  if (
    url.username ||
    url.password ||
    url.hash ||
    (key === "antigravity"
      ? url.origin !== "https://storage.googleapis.com" ||
        !url.pathname.startsWith("/antigravity-public/antigravity-cli/") ||
        !url.pathname.endsWith("/windows-x64/cli_windows_x64.exe")
      : url.origin !== "https://lookaside.facebook.com" || url.pathname !== "/lookaside/muse/download/")
  )
    throw Error("Unexpected publisher download.");
  return url;
}
async function read(url: string | URL, signal: AbortSignal) {
  const res = await fetch(url, { signal, redirect: "error", credentials: "omit" });
  if (!res.ok || !res.body) throw Error("Download unavailable.");
  return res.body;
}
async function metadata(url: string | URL, signal: AbortSignal) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of await read(url, signal)) {
    length += chunk.length;
    if (length > 512 * 1024) throw Error("Unexpected publisher metadata.");
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}
async function artifact(key: SetupAgent, signal: AbortSignal) {
  if (key === "antigravity") {
    const m = z
      .object({ url: z.string(), sha512: z.string().regex(/^[a-f0-9]{128}$/i) })
      .parse(await metadata("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json", signal));
    return { url: artifactUrl(key, m.url), algorithm: "sha512", checksum: m.sha512 };
  }
  const channel = z
    .object({ version: z.string().min(1), manifest_url: z.string() })
    .parse(await metadata("https://api.meta.ai/muse-code/channels/muse-stable", signal));
  const m = z
    .object({
      version: z.literal(channel.version),
      checksum_algorithm: z.literal("sha256"),
      artifacts: z.object({ x86_windows: z.object({ url: z.string(), checksum: z.string().regex(/^[a-f0-9]{64}$/i) }) }),
    })
    .parse(await metadata(artifactUrl(key, channel.manifest_url), signal));
  return { url: artifactUrl(key, m.artifacts.x86_windows.url), algorithm: "sha256", checksum: m.artifacts.x86_windows.checksum };
}
/** A private copy only. No vendor shell script, PATH change, account access or execution. */
export async function setupImage(db: Db, key: SetupAgent, download: boolean, signal: AbortSignal) {
  const adapter = adapterFor(key);
  const checked = async (path: string) => {
    const report = await inspectClient(db, atInstallation(adapter, "settings", path), signal);
    if (!report.imageX64 || !report.stageIntegrity) throw Error("File verification failed.");
    return report;
  };
  const root = setupRoot(key);
  const scratch = download ? await temporaryDirectory("ac-setup-", signal) : undefined;
  try {
    let file = download ? undefined : await adapter.locate(signal);
    let expected: string | undefined;
    if (scratch) {
      const spec = await artifact(key, signal);
      if (!scratch.current()) throw Error("Staging changed.");
      file = join(scratch.path, adapter.binary);
      const hash = createHash(spec.algorithm);
      const sha256 = createHash("sha256");
      let size = 0;
      await pipeline(
        await read(spec.url, signal),
        async function* (chunks) {
          for await (const chunk of chunks) {
            size += chunk.length;
            if (size > 1024 * 1024 * 1024) throw Error("Download too large.");
            hash.update(chunk);
            sha256.update(chunk);
            yield chunk;
          }
        },
        createWriteStream(file, { flags: "wx" }),
        { signal },
      );
      expected = sha256.digest("hex");
      if (hash.digest("hex") !== spec.checksum.toLowerCase()) throw Error("Download verification failed.");
    }
    if (!file) {
      const dir = join(root, "client");
      if (!existsSync(dir)) return;
      const available = readdirSync(dir, { withFileTypes: true }).filter(
        (f) => f.isDirectory() && /^[0-9a-f]{16}$/.test(f.name) && existsSync(join(dir, f.name, adapter.binary)),
      );
      if (available.length !== 1) return;
      file = join(dir, available[0].name, adapter.binary);
    }

    const initial = await checked(file);
    if (expected && initial.sha256 !== expected) throw Error("Download changed.");
    if (scratch && !scratch.current()) throw Error("Staging changed.");
    const folder = join(root, "client", initial.sha256.slice(0, 16));
    mkdirSync(folder, { recursive: true });
    const pin = directoryPin(folder);
    const path = join(folder, adapter.binary);
    if (!existsSync(path)) copyFileSync(file, path, constants.COPYFILE_EXCL);
    if (!pin.current() || (await fileSha256(path)) !== initial.sha256) throw Error("Staging changed.");
    const copy = await checked(path);
    if (copy.sha256 !== initial.sha256) throw Error("Image changed.");
    return copy;
  } finally {
    if (scratch?.current()) {
      const file = join(scratch.path, adapter.binary);
      if (existsSync(file)) unlinkSync(file);
      rmdirSync(scratch.path);
    }
  }
}
