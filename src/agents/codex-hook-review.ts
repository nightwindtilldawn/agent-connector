// Whether Codex will run Agent Connector's permission hook. Codex runs a hook
// only after the user trusted its exact command, and skips it without a word
// until then (or after the command changes: "modified"). Its app-server says
// so (`hooks/list`, each hook's `trustStatus`), as agent-hud-open's
// agents/src/codex/hook_review.rs reads it. Asked with the codex program on
// PATH, else the one inside the Codex app (Microsoft Store), at most once a
// minute.
import { spawnSync } from "node:child_process";
import { config } from "../config.ts";
import { findExecutable, startJsonProcess } from "../quotas.ts";
import { codexAppLocation, nativeCodexPath, onPath, packagedCodex, packageShell } from "./native-locations.ts";

/**
 * How Agent Connector names itself to Codex's app-server when it acts on threads or reads the account. Codex writes
 * the name into a new thread's log as its originator, and that is how a thread opened here is known again.
 */
export const CODEX_CLIENT = Object.freeze({ name: "agent_connector", title: "Agent Connector", version: "0.1.0" });

export type HookTrust = "trusted" | "untrusted" | "modified" | "unknown";

// The old package may still exist. Only availability hints can reuse it.
export function codexExecutable(
  onPathHit: string | null = process.platform === "win32" ? (onPath("codex.exe") ?? null) : findExecutable("codex"),
  installFolder: () => string = codexAppFolder,
): string | null {
  if (process.platform !== "win32") return onPathHit;
  return nativeCodexPath(onPathHit ?? "") ?? packagedCodex(installFolder()) ?? null;
}

let hint: { at: number; available: boolean } | undefined;
export function codexAvailable() {
  if (!hint || Date.now() - hint.at >= 15000) hint = { at: Date.now(), available: !!codexExecutable() };
  return hint.available;
}

function codexAppFolder(): string {
  const run = spawnSync(packageShell(), ["-NoProfile", "-NonInteractive", "-Command", codexAppLocation], {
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
