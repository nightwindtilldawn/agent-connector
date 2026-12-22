// Temporary: finds out why Windows never confirms a shell launch on the GitHub runner. Removed in the next commit.
import { test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeEnvironment } from "../src/agents/native-start.ts";

test("probe: shell launches", { skip: process.platform !== "win32" }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-probe-")));
  writeFileSync(join(root, "a.cs"), "class P{static void Main(string[] a){System.Threading.Thread.Sleep(300);}}");
  const windows = process.env.SystemRoot!;
  const exe = join(root, "a.exe");
  execFileSync(join(windows, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["/nologo", "/target:winexe", "/out:" + exe, join(root, "a.cs")]);
  const script = `$w=[Diagnostics.Stopwatch]::StartNew(); $s=New-Object System.Diagnostics.ProcessStartInfo; $s.FileName=$env:P_EXE; $s.UseShellExecute=($env:P_SHELL -eq '1'); [Console]::WriteLine("prepared $($w.ElapsedMilliseconds)"); $p=[Diagnostics.Process]::Start($s); [Console]::WriteLine("started $($w.ElapsedMilliseconds)")`;
  const run = (label: string, file: string, shell: string, env: Record<string, string>) =>
    new Promise<void>((done) => {
      const at = Date.now();
      const child = spawn(join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...env, P_EXE: file, P_SHELL: shell },
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      const timer = setTimeout(() => {
        const seen = execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.ProcessName + ' | ' + $_.MainWindowTitle }; Get-Process -Name smartscreen,consent,explorer -ErrorAction SilentlyContinue | ForEach-Object { 'running ' + $_.ProcessName + ' session ' + $_.SessionId }; 'own session ' + (Get-Process -Id $PID).SessionId; exit 0",
          ],
          { encoding: "utf8" },
        );
        console.log("PROBE", label, "still waiting; windows:", JSON.stringify(seen));
        child.kill();
      }, 12000);
      child.once("close", () => {
        clearTimeout(timer);
        console.log("PROBE", label, JSON.stringify(out.trim()), Date.now() - at + "ms");
        done();
      });
    });
  const native = nativeEnvironment();
  await run("compiled, direct", exe, "0", native);
  await run("compiled, shell", exe, "1", native);
  await run("compiled, shell, no zone check", exe, "1", { ...native, SEE_MASK_NOZONECHECKS: "1" });
  await run("compiled, shell, full environment", exe, "1", process.env as Record<string, string>);
  await run("system program, shell", join(windows, "System32", "whoami.exe"), "1", native);
});
