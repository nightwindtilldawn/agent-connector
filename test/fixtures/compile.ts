// Compiles the tests' own Windows programs with the compiler Windows ships.
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const built = new Map<string, Buffer>();

/**
 * Writes the program made from `source`, a C# file in this folder, to `executable`, a new file. It is compiled once
 * per test file; the next call writes the same program again, a file of its own with its own identity.
 */
export async function compileFixture(source: string, executable: string, env: NodeJS.ProcessEnv) {
  const program = built.get(source);
  if (program) return writeFile(executable, program, { flag: "wx" });
  const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const file = fileURLToPath(new URL(source, import.meta.url));
  await promisify(execFile)(compiler, ["/nologo", "/platform:x64", "/reference:System.Web.Extensions.dll", "/out:" + executable, file], {
    cwd: dirname(executable),
    windowsHide: true,
    timeout: 10000,
    env,
  });
  built.set(source, await readFile(executable));
}
