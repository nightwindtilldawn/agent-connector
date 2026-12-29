// Run from the repository root after npm run build:web. The disposable engine lives in
// this process. Electron sees only its per-run desktop bearer and a new empty profile.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { host } from "./host.ts";

const {
  values: { check, electron: override, conversations },
} = parseArgs({ options: { check: { type: "boolean", default: false }, electron: { type: "string" }, conversations: { type: "boolean", default: false } } });
const electron = override ? resolve(override) : join(dirname(fileURLToPath(import.meta.resolve("electron"))), "dist", "electron.exe");
if (!existsSync(electron)) throw Error("Install the project’s Windows Electron dependency first.");
if (!existsSync(resolve("dist/web/index.html"))) throw Error("Build the Workbench first with npm run build:web.");
const demo = await host(undefined, conversations && !check ? resolve("dist/claude-conversations") : undefined, conversations && check);
try {
  const profile = join(demo.dir, "desktop");
  mkdirSync(profile);
  const temp = join(demo.dir, "temp");
  mkdirSync(temp);
  if (check) mkdirSync("dist/claude-offline", { recursive: true });
  const child = spawn(electron, [join(import.meta.dirname, "window.cjs")], {
    windowsHide: check,
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    env: {
      SystemRoot: process.env.SystemRoot,
      SystemDrive: process.env.SystemDrive,
      WINDIR: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      ProgramData: process.env.ProgramData,
      ProgramFiles: process.env.ProgramFiles,
      PATH: join(process.env.SystemRoot, "System32"),
      TEMP: temp,
      TMP: temp,
      USERPROFILE: demo.dir,
      APPDATA: demo.dir,
      LOCALAPPDATA: demo.dir,
      CLAUDE_PREVIEW_PROFILE: profile,
    },
  });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  child.once("message", (message) => {
    if (message === "ready") child.send({ base: demo.base, bearer: demo.bearer, check, conversations });
  });
  const code = await exited;
  if (code === 0x80000003) throw Error("Electron failed to start. Use --electron with an installed Electron executable in a shorter path.");
  if (code !== 0) throw Error("The offline demonstration did not finish (" + code + ").");
  if (check && !conversations) {
    if (demo.requests() !== 4) throw Error("Unexpected request count.");
    console.log("Real Claude Agent, approval, resume and aggregate report passed on loopback.");
  }
} finally {
  await demo.close();
}
