// Compiles the offline stand-in for the Antigravity CLI. It is unsigned and uses no account or network.
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { temporaryDirectory } from "../../src/windows-installation.ts";

export async function buildAntigravityClient() {
  const { path } = await temporaryDirectory("ac-agy-build-");
  const exe = join(path, "agy.exe");
  const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const source = fileURLToPath(new URL("./antigravity-acp.cs", import.meta.url));
  await promisify(execFile)(compiler, ["/nologo", "/platform:x64", "/reference:System.Web.Extensions.dll", "/out:" + exe, source], {
    cwd: path,
    windowsHide: true,
    timeout: 20_000,
    env: { SystemRoot: process.env.SystemRoot, TEMP: path, TMP: path },
  });
  return { exe, remove: () => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}
