// Desktop selection never writes qualification, trust or billing. An engine
// restart clears it. A stale selection cannot become current again.
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { LauncherView, NativeReleaseView } from "./api-types.ts";
import { Billing } from "./billing.ts";
import type { Db } from "./db.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { SessionLauncher } from "./session-launcher.ts";
import {
  fingerprint,
  releaseCatalog,
  releaseId,
  releaseProfile,
  releaseQualified,
  trialPrompt,
  trialProtocol,
  type InstalledGrokSelection,
} from "./grok-native-policy.ts";
import type { Registry } from "./registry/registry.ts";
import { trialUnused, type NativeConversation } from "./native-session.ts";

export interface NativeReleases {
  view(): NativeReleaseView;
  change(raw: unknown): Promise<void>;
  active(): SessionLauncher | undefined;
  status(): LauncherView["native"];
}

export const catalogPath = (dir: string) => join(dir, "native-releases.json");
export function catalogAt(file: string) {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.size > 256 * 1024) throw Error("Invalid release catalog.");
  return releaseCatalog.parse(JSON.parse(readFileSync(file, "utf8"))).releases;
}
const change = z.strictObject({ revision: z.string(), id: z.string().nullable() });
type Prepared = { launcher: SessionLauncher; valid(): boolean };
export function selectionId(release: InstalledGrokSelection, mode?: NativeConversation) {
  const id = releaseId(release);
  return mode ? fingerprint([trialProtocol, id, mode]) : id;
}
type Choice = { release: InstalledGrokSelection; mode?: NativeConversation };
// The same gate for recording evidence and selecting a session. The supervised exchange succeeded
// on 22 December 2026, and on 23 December the owner directed that owner conversations, coding and
// collaboration be completed. Being listed here grants nothing by itself: each release still needs
// its own reviewed record for that session type, a desktop selection and fresh consent.
export const enabledConversations: readonly NativeConversation[] = Object.freeze(["owner", "coding", "collaboration"]);
export function nativeReleases(
  db: Db,
  registry: Registry,
  dataDir: string,
  prepare: (release: InstalledGrokSelection, current: () => boolean, mode?: NativeConversation) => Promise<Prepared>,
  enabled: readonly NativeConversation[] = enabledConversations,
): NativeReleases {
  const file = catalogPath(dataDir);
  const billing = new Billing(db),
    audit = new AuditLog(db);
  const choices = new Map<string, Choice>();
  const catalog: string[] = [];
  let revision = randomUUID(),
    busy = false;
  let error: string | undefined;
  let active: (Prepared & Choice & { id: string; current(): boolean; revoke(): void }) | undefined;
  try {
    for (const entry of catalogAt(file)) {
      const release = Object.freeze(entry);
      catalog.push(releaseId(release));
      for (const mode of [undefined, ...enabled]) {
        const id = selectionId(release, mode);
        if (choices.has(id)) throw Error();
        choices.set(id, { release, mode });
      }
    }
  } catch {
    choices.clear();
    error = "The native release list is invalid. Review the qualification records and restart the engine.";
  }
  const snapshot = () => {
    try {
      return catalogAt(file).map(releaseId).join(",") === catalog.join(",");
    } catch {
      return false;
    }
  };
  return {
    active: () => active?.launcher,
    status() {
      if (!active) return;
      const { workspace, model, account, tenant, expires } = active.release;
      return {
        workspace,
        model,
        account,
        tenant,
        expires,
        ...(active.mode ? { mode: active.mode } : { trialPrompt }),
        current: active.current(),
        billingReady: billing.providerReady("grok", active.launcher.billing),
      };
    },
    view() {
      const same = snapshot();
      return {
        provider: "Grok Build",
        revision,
        selected: active?.id ?? null,
        error: error ?? (!same ? "Release configuration changed. Restart the engine to load the new qualifications." : undefined),
        choices: Array.from(choices, ([id, { release: r, mode }]) => {
          const { version, model, installation, build, workspace, account, tenant, expires } = r;
          return {
            id,
            ...(mode && { mode }),
            version,
            model,
            installation,
            build,
            workspace,
            account,
            tenant,
            expires,
            qualified: same && (active?.id === id ? active.current() : (!!mode || trialUnused(db, id)) && releaseQualified(registry, r, mode)),
          };
        }),
      };
    },
    async change(raw) {
      const input = change.safeParse(raw);
      if (!input.success || input.data.revision !== revision || busy) throw Error("Refresh the release list before selecting.");
      const { id } = input.data;
      busy = true;
      try {
        if (id === null) {
          if (!active) return;
          active.revoke();
          try {
            const profile = active.launcher.profile;
            const consent = profile?.view(true).revision;
            if (consent) profile?.endSupervised(consent);
            await active.launcher.shutdown();
          } catch {
            throw Error("Cleanup unconfirmed. Retry removal.");
          }
          const previous = active.id;
          active = undefined;
          audit.record({ kind: "user" }, "native-release", previous, "removed");
          return;
        }
        const choice = choices.get(id);
        if (active || !choice || !snapshot() || (!choice.mode && !trialUnused(db, id)) || !releaseQualified(registry, choice.release, choice.mode))
          throw Error("Choose a qualified release after removing any current selection.");
        const { release, mode } = choice;
        let valid = true,
          prepared: Prepared | undefined;
        const current = () => (valid &&= snapshot() && releaseQualified(registry, release, mode) && (!prepared || prepared.valid()));
        try {
          prepared = await prepare(release, current, mode);
          if (!current() || prepared.launcher.info.id !== releaseProfile(release, mode).base.id) throw Error();
          audit.record({ kind: "user" }, "native-release", id, "selected");
          active = {
            ...prepared,
            id,
            release,
            mode,
            current: () => current() && (!!mode || trialUnused(db, id) || !!prepared?.launcher.view(true).session),
            revoke() {
              valid = false;
            },
          };
        } catch {
          valid = false;
          throw Error("The installation, sign-in or evidence could not be verified. Requalify this release.");
        }
      } finally {
        revision = randomUUID();
        busy = false;
      }
    },
  };
}
