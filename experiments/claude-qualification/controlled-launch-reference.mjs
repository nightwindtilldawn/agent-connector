import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { canonicalPath } from "../../src/messaging/projects.ts";

// Conservative Windows argv subset for this launch profile. Accept ordinary quoted and unquoted forms
// only. Refuse embedded quotes, empty arguments and terminal backslashes rather than guess their escaping.
function literalArg(value) {
  if (typeof value !== "string" || !value || /["\u0000-\u001f]/.test(value) || value.endsWith("\\")) throw Error("Unsupported relay launch argument.");
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return /\s/.test(value) ? '"' + escaped + '"' : '(?:"' + escaped + '"|' + escaped + ')';
}

// Return only match decisions and kernel creation times. Read command lines for direct children of
// this coordinator-owned harness only. ACCESS DENIED or missing child evidence invalidates the scan.
const inventoryScript = [
  "$ErrorActionPreference = 'Stop'",
  "$id = [int]$env:AC_LAUNCH_PID",
  "$start = (Get-Process -Id $id).StartTime.ToFileTimeUtc().ToString()",
  "if ($start -cne $env:AC_LAUNCH_START) { throw 'Harness changed.' }",
  "$matchesFound = @(foreach ($p in @(Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $id))) {",
  "  if (!$p.ExecutablePath) { throw 'Incomplete direct child inventory.' }",
  "  if ($p.ExecutablePath -ine $env:AC_LAUNCH_NODE) { continue }",
  "  if (!$p.CommandLine -or !$p.CreationDate) { throw 'Incomplete Node child evidence.' }",
  "  if (![regex]::IsMatch($p.CommandLine, $env:AC_LAUNCH_PATTERN)) { continue }",
  "  $child = Get-Process -Id $p.ProcessId",
  "  $birth = $child.StartTime.ToFileTimeUtc()",
  "  $delta = $birth - $p.CreationDate.ToFileTimeUtc()",
  // WMI's DMTF_DATETIME precision is microseconds. Get-Process supplies full FILETIME ticks.
  "  if ($delta -lt 0 -or $delta -gt 9 -or $child.Path -ine $env:AC_LAUNCH_NODE -or $birth -lt [long]$start) { throw 'Child changed.' }",
  "  [pscustomobject]@{pid=[int]$p.ProcessId; start=$birth.ToString()}",
  "})",
  "if ((Get-Process -Id $id).StartTime.ToFileTimeUtc().ToString() -cne $start) { throw 'Harness changed.' }",
  "ConvertTo-Json -InputObject $matchesFound -Compress",
].join("\n");

// expected is the launcher's immutable intent, independent of a request, registry row or relay marker.
// The caller supplies the lifetime observed immediately after launching this exact harness. It must
// freeze the returned reference once before prompts, and compare fresh socket evidence at every use.
export async function bindLaunchedClaudeRelay(harness, expected) {
  const { sessionId, workspace, harnessStart, relayFile, relayArgs, peers } = expected;
  if (!Number.isSafeInteger(harness.pid) || harness.pid <= 0 || typeof harnessStart !== "string" || !/^[1-9]\d*$/.test(harnessStart)) {
    throw Error("Incomplete launch reference.");
  }
  const cwd = canonicalPath(workspace);
  if (!sessionId || !cwd || !canonicalPath(relayFile) || !Array.isArray(relayArgs)) throw Error("Incomplete launch configuration.");
  const sameArgs = peers.filter(p => p.file === relayFile && p.args.length === relayArgs.length && p.args.every((arg, i) => arg === relayArgs[i]));
  if (sameArgs.length !== 1) throw Error("Expected one designated relay in launch configuration.");
  const pattern = "\\A(?i:" + literalArg(process.execPath) + ")[ \\t]+" + [relayFile, ...relayArgs].map(literalArg).join("[ \\t]+") + "\\z";
  const env = { ...process.env, AC_LAUNCH_PID: String(harness.pid), AC_LAUNCH_START: harnessStart,
    AC_LAUNCH_NODE: process.execPath, AC_LAUNCH_PATTERN: pattern };
  const until = performance.now() + 12000;
  do {
    let rows;
    try {
      const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", inventoryScript],
        { env, windowsHide: true, timeout: 4000, maxBuffer: 65536 });
      rows = JSON.parse(stdout);
    } catch {
      throw Error("Launch inventory unavailable or stale.");
    }
    if (!Array.isArray(rows) || rows.length > 1) throw Error("Ambiguous launch inventory.");
    if (rows.length === 1) {
      const [{ pid, start }] = rows;
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid === harness.pid || !/^[1-9]\d*$/.test(start)) throw Error("Invalid relay lifetime.");
      return Object.freeze({ sessionId, workspace: cwd, harnessPid: harness.pid, harnessStart, relayPid: pid, relayStart: start });
    }
    await delay(100);
  } while (performance.now() < until);
  throw Error("Designated relay missing from direct children.");
}
