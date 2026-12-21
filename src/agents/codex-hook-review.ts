// Whether Codex will run Agent Connector's permission hook. Codex runs a hook
// only after the user trusted its exact command, and skips it without a word
// until then (or after the command changes: "modified"). Its app-server says
// so (`hooks/list`, each hook's `trustStatus`), as agent-hud-open's
// agents/src/codex/hook_review.rs reads it. Asked with the codex program on
// PATH, else the one inside the Codex app (Microsoft Store), at most once a
// minute.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.ts";
import { findExecutable, startJsonProcess } from "../quotas.ts";

export type HookTrust = "trusted" | "untrusted" | "modified" | "unknown";

/**
 * The codex program: on PATH, else the Codex app's own copy. The app's folder
 * under WindowsApps can be opened but not listed, so Windows is asked where
 * the package is installed. Asked once, and again when the copy it found is
 * gone: an update of the Codex app moves it to a new folder and removes the
 * old one, and a path kept past that fails every start.
 */
let retryAfter = 0;
let appCodex: string | null | undefined;
export function codexExecutable(onPath: string | null = findExecutable("codex"), installFolder: () => string = codexAppFolder): string | null {
  if (onPath) return onPath;
  if (process.platform !== "win32") return null;
  if ((appCodex === null && Date.now() < retryAfter) || (appCodex && existsSync(appCodex))) return appCodex;
  appCodex = null;
  retryAfter = Date.now() + 15_000;
  const folder = installFolder();
  if (folder) {
    const exe = join(folder, "app", "resources", "codex.exe");
    if (existsSync(exe)) appCodex = exe;
  }
  return appCodex;
}

export const codexAppLocation = "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation";
function codexAppFolder(): string {
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", codexAppLocation], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  return run.status === 0 ? run.stdout.trim() : "";
}

/** The trust status of hooks whose command passes `ours`, from Codex's app-server. */
export async function codexHookTrust(ours: (command: string) => boolean, folder = process.cwd(), command?: string[]): Promise<HookTrust> {
  const discovered = command ? null : codexExecutable();
  const exe = command ?? (discovered ? [discovered] : null);
  if (!exe) return "unknown";
  const server = startJsonProcess(exe, ["app-server"], { env: { CODEX_HOME: config.codexHome } });
  try {
    const deadline = Date.now() + 15_000;
    server.send({ id: 1, method: "initialize", params: { clientInfo: { name: "agent-connector", version: "0.1.0" } } });
    if (!(await server.next((m) => m?.id === 1, deadline))) return "unknown";
    server.send({ method: "initialized" });
    server.send({ id: 2, method: "hooks/list", params: { cwds: [folder] } });
    const reply = await server.next((m) => m?.id === 2, deadline);
    const hooks = (reply?.result?.data ?? []).flatMap((d: any) => (Array.isArray(d?.hooks) ? d.hooks : []));
    const mine = hooks.filter((h: any) => typeof h?.command === "string" && ours(h.command) && h.enabled !== false);
    if (!mine.length) return "unknown";
    if (mine.some((h: any) => h.trustStatus === "modified")) return "modified";
    if (mine.some((h: any) => h.trustStatus === "untrusted")) return "untrusted";
    return mine.every((h: any) => h.trustStatus === "trusted") ? "trusted" : "unknown";
  } catch {
    return "unknown";
  } finally {
    server.close();
  }
}

/** The last answer, refreshed in the background at most once a minute. */
let cached: { at: number; trust: HookTrust; busy?: boolean } = { at: 0, trust: "unknown" };
export function codexHookTrustCached(ours: (command: string) => boolean, onChange?: () => void): HookTrust {
  if (!cached.busy && Date.now() - cached.at > 60_000) {
    cached = { ...cached, busy: true };
    codexHookTrust(ours)
      .then((trust) => {
        const changed = trust !== cached.trust;
        cached = { at: Date.now(), trust };
        if (changed) onChange?.();
      })
      .catch(() => (cached = { at: Date.now(), trust: "unknown" }));
  }
  return cached.trust;
}
/** Forget the last answer (after the hook was turned on or off). */
export const forgetCodexHookTrust = () => (cached = { at: 0, trust: "unknown" });
