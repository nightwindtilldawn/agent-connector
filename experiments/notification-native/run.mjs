// Run from a Windows checkout with installed packages and a web build. No engine is started.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    before: { type: "boolean" },
    electron: { type: "string" },
    web: { type: "string" },
    out: { type: "string" },
    scale: { type: "string" },
    perf: { type: "boolean" },
  },
});
const cwd = resolve(import.meta.dirname, "../..");
const web = resolve(values.web ?? join(cwd, "dist", values.before ? "evidence/before" : "web"));
const electron = resolve(values.electron ?? join(cwd, "node_modules/electron/dist/electron.exe"));
const out = resolve(values.out ?? join(cwd, "dist/evidence/native"));
const scales = ["1", "1.25", "1.5", "1.75", "2"];
if (process.platform !== "win32") throw Error("This rehearsal requires Windows.");
if (!existsSync(electron) || !existsSync(join(web, "strip.html"))) throw Error("Point --electron at Electron and --web at the web build.");
if (values.scale && !scales.includes(values.scale)) throw Error("Expected --scale 1, 1.25, 1.5, 1.75 or 2.");
mkdirSync(out, { recursive: true });
for (const scale of values.scale ? [values.scale] : scales) {
  const profile = mkdtempSync(join(tmpdir(), "notification-native-"));
  try {
    const system = process.env.SystemRoot;
    const ps = join(system, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const env = {
      SystemRoot: system,
      WINDIR: system,
      ComSpec: join(system, "System32/cmd.exe"),
      PATH: join(system, "System32") + ";" + system,
      TEMP: profile,
      TMP: profile,
      APPDATA: profile,
      LOCALAPPDATA: profile,
      USERPROFILE: profile,
      HOME: profile,
      TRAY_DESKTOP: "NotificationProbe_" + randomUUID().replaceAll("-", ""),
      TRAY_ELECTRON: electron,
      TRAY_WEB: web,
      TRAY_OUT: out,
      TRAY_BEFORE: values.before ? "yes" : "no",
      TRAY_SCALE: scale,
      TRAY_PERF: values.perf && scale === "1" ? "yes" : "no",
    };
    const result = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-File", join(import.meta.dirname, "desktop.ps1")], {
      cwd: profile,
      windowsHide: true,
      timeout: 135000,
      env,
      stdio: "inherit",
    });
    const log = join(profile, "log");
    if (existsSync(log)) console.log(readFileSync(log, "utf8"));
    if (result.error || result.status !== 0 || !existsSync(log))
      throw result.error ?? Error("Native rehearsal failed at scale " + scale + " (exit " + result.status + ").");
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}
