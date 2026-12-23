// The environments the trial launcher gives its child processes. Each is built from a fixed list of
// names. Nothing else of the calling window is passed on: no API key, endpoint, proxy, startup option
// or other client home.
import { join } from "node:path";

export const KEEP = Object.freeze([
  "SystemRoot",
  "SystemDrive",
  "windir",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "APPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "CommonProgramFiles",
  "PUBLIC",
  "ALLUSERSPROFILE",
  "COMPUTERNAME",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
]);

/** Only the listed names, matched exactly, and a fixed PATH. */
export function baseEnvironment(source) {
  const base = Object.fromEntries(KEEP.filter((name) => Object.hasOwn(source, name) && typeof source[name] === "string").map((name) => [name, source[name]]));
  const root = base.SystemRoot ?? "C:\\Windows";
  base.PATH = [join(root, "System32"), root, join(root, "System32", "WindowsPowerShell", "v1.0"), "C:\\Program Files\\nodejs"].join(";");
  return Object.freeze(base);
}

/**
 * The private sign-in. A browser has to open, so the account's real profile folders stay.
 * The client is pointed at the trial profile and may not update itself.
 */
export function loginEnvironment(base, home) {
  return { ...base, GROK_HOME: join(home, ".grok"), GROK_DISABLE_AUTOUPDATER: "1" };
}
