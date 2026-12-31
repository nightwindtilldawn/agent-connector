// Run the ordinary Node test selection inside one disposable directory per
// invocation (or CI shard). Never enumerate or remove a sibling in system TEMP.
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-t-"));
const original = lstatSync(root, { bigint: true });
function verify() {
  const current = lstatSync(root, { bigint: true });
  if (
    !current.isDirectory() ||
    !current.ino ||
    current.ino !== original.ino ||
    current.dev !== original.dev ||
    current.birthtimeNs !== original.birthtimeNs ||
    realpathSync.native(root) !== root
  )
    throw Error("Test directory replaced, refusing cleanup.");
}

async function run() {
  const args = process.argv.slice(2);
  const temp = join(root, "t");
  mkdirSync(temp);
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  const options = { env, windowsHide: true, stdio: "inherit" as const };
  let command = process.execPath;
  if (process.platform === "win32") {
    command = join(root, "suite.exe");
    const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const built = spawnSync(compiler, ["/nologo", "/platform:x64", "/out:" + command, join(import.meta.dirname, "fixtures", "suite-job.cs")], options);
    if (built.error || built.status !== 0) throw built.error ?? Error("Test job compilation failed.");
    // ProcessStartInfo on .NET Framework takes a single Windows argument string.
    const quote = (arg: string) => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1") + '"';
    args.splice(0, args.length, process.execPath, args.map(quote).join(" "));
  }
  // Explicit pipes keep a hidden Windows job's output visible in a real terminal too.
  const child = spawn(command, args, { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(process.stdout, { end: false });
  child.stderr.pipe(process.stderr, { end: false });
  const interrupt = () => child.kill();
  process.once("SIGINT", interrupt);
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  process.off("SIGINT", interrupt);
  verify();
  const entries = readdirSync(temp);
  if (entries.length) console.warn("[test cleanup] temporary entries left for parent:", entries.length);
  return status ?? 1;
}

try {
  process.exitCode = await run();
} finally {
  verify();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
