import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const electron = process.argv[2] ? resolve(process.argv[2]) : join(dirname(fileURLToPath(import.meta.resolve("electron"))), "dist", "electron.exe");
const root = mkdtempSync(join(tmpdir(), "ac-setup-check-"));
const temp = join(root, "temp");
mkdirSync(temp);
try {
  const child = spawn(electron, [join(import.meta.dirname, "check-setup.mjs")], {
    windowsHide: true,
    stdio: ["ignore", "inherit", "inherit"],
    timeout: 280000,
    env: {
      SystemRoot: process.env.SystemRoot,
      SystemDrive: process.env.SystemDrive,
      WINDIR: process.env.WINDIR,
      ComSpec: process.env.ComSpec,
      ProgramData: process.env.ProgramData,
      ProgramFiles: process.env.ProgramFiles,
      PATH: join(process.env.SystemRoot, "System32"),
      TEMP: temp,
      TMP: temp,
      USERPROFILE: root,
      LOCALAPPDATA: root,
      APPDATA: root,
      AC_SETUP_NODE: process.execPath,
      // "usage-key" stops after that window.
      AC_SETUP_ONLY: process.argv[3] ?? "",
    },
  });
  const code = await new Promise((done, fail) => {
    child.once("exit", done);
    child.once("error", fail);
  });
  if (code !== 0) throw Error("Private setup check failed (" + code + ").");
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
