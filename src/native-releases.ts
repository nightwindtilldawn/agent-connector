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
import { grokPolicy } from "./grok-policy.ts";
import { qualified, selectionFor, type NativePolicy, type NativeRelease } from "./native-policy.ts";
import type { Registry } from "./registry/registry.ts";
import { trialUnused, type NativeConversation } from "./native-session.ts";

export interface NativeReleases {
  /** Also supply the single catalog understood by the previous desktop page. */
  legacy?: boolean;
  view(): NativeReleaseView;
  change(raw: unknown): Promise<void>;
  active(): SessionLauncher | undefined;
  status(): LauncherView["native"];
}

export const catalogPath = (dir: string, policy = grokPolicy) => join(dir, policy.catalog);
export const catalogFormat = (policy: NativePolicy) => z.strictObject({ schema: z.literal(policy.catalogSchema), releases: z.array(policy.release).max(50) });
export function catalogAt(file: string, policy = grokPolicy) {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile() || stat.size > 256 * 1024) throw Error("Invalid release catalog.");
  return catalogFormat(policy).parse(JSON.parse(readFileSync(file, "utf8"))).releases;
}
const change = z.strictObject({ revision: z.string(), id: z.string().nullable() });
type Prepared = { launcher: SessionLauncher; valid(): boolean };
export const selectionId = (release: NativeRelease, mode?: NativeConversation, policy = grokPolicy) => selectionFor(policy, release, mode);
type Choice = { release: NativeRelease; mode?: NativeConversation };
export const enabledConversations = grokPolicy.conversations;
export function nativeReleases(
  db: Db,
  registry: Registry,
  dataDir: string,
  prepare: (release: NativeRelease, current: () => boolean, mode?: NativeConversation) => Promise<Prepared>,
  enabled?: readonly NativeConversation[],
  policy = grokPolicy,
): NativeReleases {
  const file = catalogPath(dataDir, policy);
  const { trialPrompt } = policy;
  const modes = [...(trialPrompt ? [undefined] : []), ...(enabled ?? policy.conversations)];
  const reviewed = (release: NativeRelease, mode?: NativeConversation) => qualified(policy, registry, release, mode);
  const billing = new Billing(db),
    audit = new AuditLog(db);
  const choices = new Map<string, Choice>();
  const catalog: string[] = [];
  let revision = randomUUID(),
    busy = false;
  let error: string | undefined;
  let active: (Prepared & Choice & { id: string; current(): boolean; revoke(): void }) | undefined;
  try {
    for (const entry of catalogAt(file, policy)) {
      const release = Object.freeze(entry);
      catalog.push(policy.id(release));
      for (const mode of modes) {
        const id = selectionFor(policy, release, mode);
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
      return catalogAt(file, policy).map(policy.id).join(",") === catalog.join(",");
    } catch {
      return false;
    }
  };
  return {
    legacy: policy === grokPolicy,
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
        billingReady: billing.providerReady(policy.provider, active.launcher.billing),
      };
    },
    view() {
      const same = snapshot();
      return {
        provider: policy.name,
        catalog: policy.catalog,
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
            qualified: same && (active?.id === id ? active.current() : (!!mode || trialUnused(db, id)) && reviewed(r, mode)),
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
        if (active || !choice || !snapshot() || (!choice.mode && !trialUnused(db, id)) || !reviewed(choice.release, choice.mode))
          throw Error("Choose a qualified release after removing any current selection.");
        const { release, mode } = choice;
        let valid = true,
          prepared: Prepared | undefined;
        const current = () => (valid &&= snapshot() && reviewed(release, mode) && (!prepared || prepared.valid()));
        try {
          prepared = await prepare(release, current, mode);
          if (!current() || prepared.launcher.info.id !== policy.profile(release, mode).base.id) throw Error();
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
