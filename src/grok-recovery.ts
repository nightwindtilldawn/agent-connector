import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AccessSubject, AgentAccess } from "./messaging/access.ts";
import { canonicalPath } from "./messaging/projects.ts";

export interface GrokCheckpoint {
  workspace: string;
  nativeId: string;
  family: string;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function directory(path: string) {
  const s = statSync(path, { bigint: true });
  if (!s.isDirectory() || !s.ino) throw Error("Cannot identify the Grok workspace.");
  return [s.dev, s.ino, s.birthtimeNs].join(":");
}

/** One private bookmark per engine. Only the desktop owner sees the folder and an opaque selection token. */
export class GrokRecovery {
  private readonly file: string;
  private readonly build: string;
  private readonly access: AgentAccess;
  private saved?: GrokCheckpoint & { folder: string; token: string };

  constructor(dataDir: string, build: string, access: AgentAccess) {
    this.access = access;
    this.file = join(dataDir, "grok-recovery.json");
    this.build = build;
    try {
      const v = JSON.parse(readFileSync(this.file, "utf8"));
      if (
        v.schema === 1 &&
        v.build === build &&
        typeof v.workspace === "string" &&
        typeof v.folder === "string" &&
        [v.nativeId, v.family, v.token].every((id) => typeof id === "string" && uuid.test(id))
      )
        this.saved = v;
    } catch {
      // No usable bookmark. A new launch can replace it.
    }
  }

  candidate() {
    if (this.saved) return { workspace: this.saved.workspace, token: this.saved.token };
  }

  load(workspace: string, token: string): GrokCheckpoint {
    const v = this.saved;
    if (!v || v.token !== token || v.workspace !== workspace || canonicalPath(workspace) !== workspace || directory(workspace) !== v.folder)
      throw Error("The saved Grok session or workspace has changed. Open a new session.");
    this.checkAccess(v.family);
    return { workspace, nativeId: v.nativeId, family: v.family };
  }

  private checkAccess(family: string) {
    if (grokRevoked(this.access, family)) throw Error("Access to this Grok conversation is revoked.");
  }

  save({ workspace, nativeId, family }: GrokCheckpoint) {
    if (!uuid.test(nativeId) || !uuid.test(family)) throw Error("Invalid Grok session bookmark.");
    this.checkAccess(family);
    if (this.saved && this.saved.family !== family) throw Error("Discard the previous Grok bookmark first.");
    if (this.saved) {
      const previous = this.load(workspace, this.saved.token);
      if (nativeId !== previous.nativeId) throw Error("The native Grok session changed during recovery.");
    }
    const saved = { schema: 1, build: this.build, workspace, folder: directory(workspace), nativeId, family, token: randomUUID() };
    const temp = this.file + "." + saved.token + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify(saved), { flag: "wx", flush: true });
      renameSync(temp, this.file);
      this.saved = saved;
    } finally {
      rmSync(temp, { force: true });
    }
  }

  forget() {
    rmSync(this.file, { force: true });
    this.saved = undefined;
  }
}

export function coversGrok(subject: AccessSubject, family: string) {
  return subject.kind === "integration"
    ? subject.integration === "grok-acp"
    : sameGrokConversation("grok-acp:" + family, subject.agent + ":" + subject.sessionId);
}

export function grokRevoked(access: AgentAccess, family: string) {
  return access.list().some(({ subject }) => coversGrok(subject, family));
}

/** Recovery rotates the routing identity. A previous holder still cannot review its own work. */
export function sameGrokConversation(a: string, b: string) {
  const prefix = "grok-acp:";
  const family = (key: string) => key.slice(prefix.length).split("_").at(-1);
  return a.startsWith(prefix) && b.startsWith(prefix) && family(a) === family(b);
}
