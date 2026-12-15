// Native conversations stay with the provider. The desktop owner chooses a verified
// project and starts one blank conversation. This is separate from managed processes.
import { randomUUID } from "node:crypto";
import type { Billing } from "./billing.ts";
import type { Integrations, AgentIntegration } from "./messaging/integration.ts";
import type { Projects } from "./messaging/projects.ts";
import { directoryId } from "./messaging/project-consent.ts";

export interface NativeStart {
  note: string;
  unavailable(): string | undefined;
  /** Only verified interactive sessions that have not yet written their first transcript. */
  restore?(dataDir: string): void;
  reconnect?(id?: string): Promise<void>;
  beforeLog?(): { sessionId: string; cwd: string; title: string; at: number }[];
  indexed?(id: string): void;
  ready?(id: string, root: string): Promise<boolean>;
  open(root: string, name: string, recheck: () => void): Promise<string>;
}

export function nativeRoot(projects: Projects, project: string): string | null {
  if (!/^[A-Za-z]:\\/.test(project)) return null;
  const current = projects.contactPlacement(project);
  if (current?.workspace !== project || current.project?.id !== project) return null;
  if (current.project.kind === "git") {
    // Identity evidence only. Neither grouping nor first-contact grants participate.
    const folder = directoryId(project),
      common = projects.commonDirectory(project),
      metadata = common && directoryId(common);
    return folder && metadata ? JSON.stringify(["git", folder, common, metadata]) : null;
  }
  const registration = projects.registered().find((f) => f.root === project),
    folder = directoryId(project);
  return registration && folder ? JSON.stringify([folder, registration.createdAt]) : null;
}

export class LaunchRefusal extends Error {}
const changed = "The project or launch options changed. Reopen New session to check them again.";
export class NativeStarts {
  private pending = new Map<string, { project: string; identity: string; until: number }>();
  private busy = new Set<string>();
  private integrations: Integrations;
  private billing: Pick<Billing, "providerReady">;
  private verify: (project: string) => string | null;

  constructor(integrations: Integrations, billing: Pick<Billing, "providerReady">, verify: (project: string) => string | null) {
    this.integrations = integrations;
    this.billing = billing;
    this.verify = verify;
  }

  private reason(i: AgentIntegration) {
    if (!i.replies || !this.billing.providerReady(i.billing?.provider ?? i.id, i.billing))
      return "Requires an existing Provider Managed connection. Billing settings are unchanged.";
    return i.workbench?.nativeStart?.unavailable();
  }

  preview(project: string) {
    const identity = this.verify(project);
    if (!identity) return { error: "Choose an available local Git project or registered project folder." };
    const options = this.integrations.all().flatMap((i) => {
      const start = i.workbench?.nativeStart;
      return start ? [{ id: i.id, name: i.name ?? i.id, note: start.note, disabled: this.reason(i) }] : [];
    });
    const token = randomUUID();
    // Keep at most 32 short-lived previews, oldest first. A preview is consumed even on refusal.
    for (const [key, item] of this.pending) if (item.until <= Date.now() || this.pending.size >= 32) this.pending.delete(key);
    this.pending.set(token, { project, identity, until: Date.now() + 120000 });
    return { token, project, options };
  }

  async open(token: string, id: string, name: string) {
    // Once dispatched, only a definite pre-launch refusal is safe to retry.
    let dispatched = false;
    try {
      const p = this.pending.get(token);
      this.pending.delete(token);
      const provider = this.integrations.get(id);
      const start = provider?.workbench?.nativeStart;
      if (!p || !provider || !start) throw Error(changed);
      if (
        !name ||
        name.length > 80 ||
        name !== name.trim() ||
        name.startsWith("-") ||
        name.includes('"') ||
        name.endsWith("\\") ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
      )
        throw Error("Use a short name without double quotes, control characters, a leading dash or a trailing backslash.");
      const check = () => {
        if (p.until <= Date.now() || this.verify(p.project) !== p.identity || this.integrations.get(id)?.workbench?.nativeStart !== start)
          throw new LaunchRefusal(changed);
        const reason = this.reason(provider);
        if (reason) throw new LaunchRefusal(reason);
      };
      if (this.busy.has(id)) throw Error("Another session is opening. Check your sidebar before trying again.");
      this.busy.add(id);
      try {
        check();
        dispatched = true;
        const key = await start.open(p.project, name, check);
        return { key: id + ":" + key, project: p.project };
      } finally {
        this.busy.delete(id);
      }
    } catch (error) {
      if (!dispatched) throw new LaunchRefusal((error as Error).message);
      throw error;
    }
  }
}
