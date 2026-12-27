// The desktop can explicitly ask the same reviewed installation for its account
// menu. This is descriptive data only. Never record it as Registry evidence.
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { grokNativePrincipal } from "./agents/grok-quota.ts";
import { measureGrokRelease } from "./grok-installed.ts";
import { GROK_BUILD } from "./grok-managed.ts";
import { clientModel, reviewMaxAge } from "./grok-native-policy.ts";
import { privateEnvironment } from "./grok-native-process.ts";
import type { NativePolicy } from "./native-policy.ts";
import { stagedPipes } from "./native-process.ts";

export function parseAccountModels(output: string) {
  const lines = output.split(/\r?\n/).map((s) => s.trim());
  const start = lines.indexOf("Available models:");
  if (start < 0) throw Error("Missing model list.");
  const models = new Set<string>();
  for (const line of lines.slice(start + 1)) {
    if (!line) continue;
    const id = /^[-*]\s+(\S+)(?: \(default\))?$/.exec(line)?.[1];
    if (!id || id.length > 40 || !clientModel.safeParse(id).success) continue;
    models.add(id);
    if (models.size > 500) throw Error("Model list too large.");
  }
  if (!models.size) throw Error("No supported account models.");
  return [...models];
}

export const listGrokModels: NonNullable<NativePolicy["listModels"]> = async (release, dataDir, mode, current) => {
  // Same client contract and digest as grok-setup.mjs models. No PATH fallback.
  if (release.build !== GROK_BUILD.sha256 || release.version !== GROK_BUILD.version) throw Error("Unknown models command.");
  const { file, signIn, directories, ...input } = release;
  const measured = await measureGrokRelease(input, dataDir, reviewMaxAge(mode));
  if (measured.selection.file !== file || measured.selection.signIn !== signIn || measured.selection.directories !== directories) throw Error("Setup changed.");
  const login = join(release.home, ".grok", "auth.json");
  function check() {
    if (!current() || !measured.valid()) throw Error("Review changed.");
    const stat = lstatSync(login);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 65536 ||
      grokNativePrincipal(JSON.parse(readFileSync(login, "utf8")), release.tenant)?.account !== release.account ||
      !measured.valid()
    )
      throw Error("Account changed.");
  }
  const pipes = stagedPipes({
    executable: release.installation,
    image: "grok.exe",
    build: release.build,
    workspace: null,
    environment: (scratch) => privateEnvironment(release.home, scratch),
    arguments: () => ["models"],
    check,
  });
  const signal = AbortSignal.timeout(25000);
  try {
    const { input, output, child } = await pipes.open({ signal, current, disconnected() {} });
    input.end();
    const result = await new Promise<string>((resolve, reject) => {
      let body = "";
      const abort = () => reject(Error("Model discovery timed out."));
      signal.addEventListener("abort", abort, { once: true });
      output.setEncoding("utf8");
      output.on("data", (chunk) => {
        if (body.length + chunk.length > 65536) reject(Error("Model list too large."));
        else body += chunk;
      });
      output.once("error", reject);
      child.once("error", reject);
      child.once("close", (code) => {
        signal.removeEventListener("abort", abort);
        if (code === 0) resolve(body);
        else reject(Error("Model discovery failed."));
      });
      if (signal.aborted) abort();
    });
    check();
    return parseAccountModels(result);
  } finally {
    await pipes.stop();
  }
};
