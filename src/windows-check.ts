// The installed file stays locked against writes and replacement until the caller
// finishes. Only the copy in a fresh no-capability AppContainer runs in a check.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, realpathSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { temporaryDirectory, diagnosticPin, installationFileIdentity } from "./windows-installation.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";

const exec = promisify(execFile);
async function cleanup(root: Awaited<ReturnType<typeof temporaryDirectory>>, safe = true) {
  if (!safe || !root.current()) throw Error("Check cleanup unconfirmed.");
  await rm(root.path, { recursive: true, maxRetries: 3 });
}
const source = (name: string) => fileURLToPath(new URL(name, import.meta.url));

async function compile(root: string, name: string, files: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const system = process.env.SystemRoot!;
  const compiler = join(system, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const out = join(root, name + ".exe");
  await exec(compiler, ["/nologo", "/noconfig", "/reference:System.dll", "/platform:x64", "/define:DIAGNOSTIC", "/out:" + out, ...files], {
    windowsHide: true,
    cwd: root,
    timeout: 15000,
    signal,
    env: { SystemRoot: system, PATH: join(system, "System32"), TEMP: root, TMP: root },
  });
  return out;
}

export interface WindowsImage {
  exe: string;
  identity: string;
  sha256: string;
  publisher: string;
  product: string;
  version: string;
  current(): boolean;
}

export async function withWindowsImage<T>(exe: string, use: (image: WindowsImage) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const identity = installationFileIdentity(exe);
  if (!identity || realpathSync.native(exe) !== exe) throw Error("Missing or redirected installation.");
  const parent = await diagnosticPin(dirname(exe), signal);
  const root = await temporaryDirectory("ac-measure-", signal);
  try {
    const helper = await compile(root.path, "measure", [source("./windows-identity.cs")], signal);
    signal?.throwIfAborted();
    const child = spawn(helper, [exe, "hold"], { windowsHide: true, cwd: root.path, env: { SystemRoot: process.env.SystemRoot } });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.stdin.on("error", () => {});
    child.stderr.resume();
    let running = true;
    child.once("exit", () => {
      running = false;
    });
    const abort = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    };
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, 180000);
    try {
      const lines = await new Promise<string[]>((resolve, reject) => {
        let output = "";
        const fail = () => reject(Error("Image verification unavailable."));
        child.on("error", fail);
        child.on("close", fail);
        child.stdout.setEncoding("utf8").on("data", (chunk) => {
          output += chunk;
          if (output.length > 1024) return fail();
          if (output.endsWith("\n") && output.split("\n").length === 5) resolve(output.split(/\r?\n/).slice(0, 4));
        });
      });
      const [sha256, publisher, product, version] = lines;
      function current() {
        return (
          !signal?.aborted &&
          running &&
          child.exitCode === null &&
          child.signalCode === null &&
          parent.current() &&
          installationFileIdentity(exe) === identity &&
          realpathSync.native(exe) === exe
        );
      }
      if (!current() || !/^[0-9a-f]{64}$/.test(sha256)) throw Error("Changed image.");
      return await use({ exe, identity: identity!, sha256, publisher, product, version, current });
    } finally {
      child.stdin.end("\n");
      await closed;
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
    }
  } finally {
    await cleanup(root);
  }
}

export interface CheckResult {
  code: number;
  output: string;
}
// The exact copy check used for every executable probe is independently
// testable with no child launch, profile, sign-in or AppContainer grant.
async function stage(image: WindowsImage, path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!image.current()) throw Error("Installation changed.");
  const source = createReadStream(image.exe);
  const target = createWriteStream(path, { flags: "wx" });
  const closed = [source, target].map((stream) => new Promise<void>((resolve) => stream.once("close", resolve)));
  try {
    await pipeline(source, target, { signal });
  } finally {
    // An aborted pipeline can reject before Windows releases the handles.
    source.destroy();
    target.destroy();
    await Promise.all(closed);
  }
  signal?.throwIfAborted();
  if ((await fileSha256(path, signal)) !== image.sha256 || !image.current()) throw Error("Installation changed.");
}
export async function checkStaging(image: WindowsImage, signal?: AbortSignal) {
  const root = await temporaryDirectory("ac-stage-", signal);
  try {
    await stage(image, join(root.path, "client.bin"), signal);
    return true;
  } finally {
    await cleanup(root);
  }
}
export async function isolatedCheck(
  image: WindowsImage,
  environment: (home: string) => NodeJS.ProcessEnv,
  args: string[],
  input?: string,
  signal?: AbortSignal,
  beforeLaunch?: () => Promise<void>,
): Promise<CheckResult> {
  const root = await temporaryDirectory("ac-check-", signal);
  let safe = true;
  try {
    const bin = join(root.path, "bin"),
      home = join(root.path, "home");
    await mkdir(bin);
    await mkdir(home);
    const env = environment(home);
    const helper = await compile(root.path, "check", [source("./grok-job.cs"), source("./grok-container.cs")], signal);
    const staged = join(bin, "client.exe");
    await stage(image, staged, signal);
    if (!root.current()) throw Error("Installation changed.");
    const profile = randomUUID();
    if (args.some((a) => /[\r\n\\\0]/.test(a))) throw Error("Unsupported check argument.");
    const command = args.map((a) => '"' + a.replaceAll('"', '\\"') + '"').join(" ");
    try {
      await beforeLaunch?.();
      signal?.throwIfAborted();
      if (!image.current() || !root.current()) throw Error("Check withdrawn before launch.");
      const child = spawn(helper, [profile, staged, command, image.sha256], { windowsHide: true, env, cwd: root.path, signal });
      safe = false;
      let output = "",
        failed = false;
      const abort = () => {
        failed = true;
        child.kill();
      };
      const timer = setTimeout(abort, 25000);
      child.stdin.on("error", abort);
      child.stderr.resume();
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        if (output.length + chunk.length > 65536) return abort();
        output += chunk;
        if (input && output.includes("\n")) child.stdin.end();
      });
      if (input) child.stdin.write(input + "\n");
      else child.stdin.end();
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.once("error", abort);
          child.once("close", (code) => {
            safe = true;
            resolve(code);
          });
          const limit = setTimeout(() => reject(Error("Unconfirmed check shutdown.")), 30000);
          child.once("close", () => clearTimeout(limit));
        });
        if (failed || code === null || code === 74 || !image.current()) throw Error("Isolated check unavailable.");
        return { code, output };
      } finally {
        clearTimeout(timer);
      }
    } finally {
      if (safe && root.current()) await exec(helper, [profile], { cwd: root.path, windowsHide: true, timeout: 10000, env });
    }
  } finally {
    await cleanup(root, safe);
  }
}
