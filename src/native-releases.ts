// Selection never grants trust. Only a separate desktop decision can start a new Team session on restart.
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { LauncherView, NativeReleaseView } from "./api-types.ts";
import { Billing } from "./billing.ts";
import type { Db } from "./db.ts";
import { writeTransaction } from "./transaction.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { SessionLauncher } from "./session-launcher.ts";
import { grokPolicy } from "./grok-policy.ts";
import { fingerprint, reviewStamp, qualified, selectionFor, type NativePolicy, type NativeRelease } from "./native-policy.ts";
import type { Registry } from "./registry/registry.ts";
import { trialUnused, type NativeConversation } from "./native-session.ts";

export interface NativeReleases {
  /** Also supply the single catalog understood by the previous desktop page. */
  legacy?: boolean;
  listModels?(raw: unknown): Promise<string[]>;
  startupDecision?(raw: unknown): void;
  forgetStartup?(): void;
  startOnDesktop?(): Promise<void>;
  stopStarting?(): void;
  /** Routing a stop must never require a read of the catalog, startup table or profile. */
  revision(): string;
  /** Desktop setup can change the catalog only with no live selection or saved start. */
  setup?<T>(revision: string, job: () => Promise<T>, reviewing?: boolean): Promise<T>;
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
  function loadCatalog() {
    catalog.length = 0;
    choices.clear();
    error = undefined;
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
  }
  loadCatalog();
  const snapshot = () => {
    try {
      return catalogAt(file, policy).map(policy.id).join(",") === catalog.join(",");
    } catch {
      return false;
    }
  };
  const team = policy.conversations.includes("team") && modes.includes("team");
  let warning: string | undefined;
  let stopping = false;
  let attempted = false;
  const stored = () =>
    team
      ? (db.prepare("SELECT selection,binding FROM native_startup WHERE provider=?").get(policy.provider) as { selection: string; binding: string } | undefined)
      : undefined;
  const forgetStartup = () => {
    if (!team) return;
    let removed;
    try {
      removed = db.prepare("DELETE FROM native_startup WHERE provider=?").run(policy.provider).changes;
    } catch {
      warning = "Could not clear automatic startup. Turn it off and verify the setting before restarting.";
      throw Error(warning);
    }
    if (removed) {
      revision = randomUUID();
      warning = undefined;
      try {
        audit.record({ kind: "system", component: "launcher" }, "native-startup", policy.provider, "cleared");
      } catch {
        warning = "Automatic startup is off, but its audit entry could not be saved.";
        throw Error(warning);
      }
    }
  };
  function binding() {
    if (!active || active.mode !== "team" || !active.current()) return;
    const { launcher, release, id } = active;
    const duration = launcher.view(true).duration?.values;
    const policyRevision = billing.providerRevision(policy.provider, launcher.billing);
    const review = reviewStamp(policy, registry, release, "team");
    if (!review || !duration || policyRevision === undefined) return;
    return fingerprint(["team-start/1", id, review, policyRevision, duration.sessionMs, duration.windowMs]);
  }
  let checkingModels = false;
  const listModels = policy.listModels;
  const controller: NativeReleases = {
    ...(listModels && {
      async listModels(raw: unknown) {
        const input = change.parse(raw);
        const choice = input.id && choices.get(input.id);
        if (!choice || !choice.mode || checkingModels) throw Error("Choose a reviewed session type.");
        const { release, mode } = choice;
        const current = () =>
          !active &&
          !busy &&
          !stopping &&
          !error &&
          !stored() &&
          revision === input.revision &&
          snapshot() &&
          release.expires > Date.now() &&
          reviewed(release, mode);
        if (!current()) throw Error("Review changed.");
        checkingModels = true;
        try {
          const models = await listModels(release, dataDir, mode, current);
          if (!current()) throw Error("Review changed.");
          return models;
        } finally {
          checkingModels = false;
        }
      },
    }),
    revision: () => revision,
    async setup(expected, job, reviewing = false) {
      if (expected !== revision || active || stored() || stopping || checkingModels || busy || error || !snapshot())
        throw Error("Remove selection before setup.");
      busy = true;
      let completed = false;
      try {
        const result = await job();
        completed = true;
        return result;
      } finally {
        if ((completed && reviewing) || !snapshot()) {
          loadCatalog();
          revision = randomUUID();
        }
        busy = false;
      }
    },
    legacy: policy === grokPolicy,
    ...(team && {
      forgetStartup,
      stopStarting() {
        stopping = true;
      },
      startupDecision(raw: unknown) {
        const decision = z
          .discriminatedUnion("enable", [
            z.strictObject({ revision: z.string(), enable: z.literal(false) }),
            z.strictObject({ revision: z.string(), enable: z.literal(true), binding: z.string(), consent: z.string(), acceptCharges: z.literal(true) }),
          ])
          .parse(raw);
        if (stopping || busy || decision.revision !== revision) throw Error("Refresh the release list.");
        if (!decision.enable) {
          forgetStartup();
          warning = undefined;
          return;
        }
        const profile = active?.launcher.profile?.view(true);
        if (
          !active ||
          !profile?.consented ||
          profile.revision !== decision.consent ||
          !profile.capabilities.collaboration.enabled ||
          !profile.capabilities.billing.enabled ||
          decision.binding !== binding() ||
          stored()
        )
          throw Error("Review Team startup again.");
        const selection = active.id;
        writeTransaction(db, () => {
          db.prepare("INSERT INTO native_startup(provider,selection,binding) VALUES (?,?,?)").run(policy.provider, selection, decision.binding);
          audit.record({ kind: "user" }, "native-startup", selection, "enabled", decision.binding);
        });
        warning = undefined;
        revision = randomUUID();
      },
      async startOnDesktop() {
        if (attempted || stopping) return;
        attempted = true;
        const grant = stored();
        if (!grant) return;
        try {
          const choice = choices.get(grant.selection);
          if (choice?.mode !== "team") throw Error();
          await select({ revision, id: grant.selection }, "startup");
          const selected = active;
          if (
            stopping ||
            !selected ||
            selected.id !== grant.selection ||
            !selected.launcher.profile ||
            stored()?.binding !== grant.binding ||
            binding() !== grant.binding
          )
            throw Error();
          const consent = selected.launcher.profile.startFromOwnerDecision();
          try {
            await selected.launcher.open(selected.release.workspace, consent);
          } catch (error) {
            selected.launcher.profile.endSupervised(consent);
            throw error;
          }
        } catch {
          if (stopping) return;
          forgetStartup();
          warning = "Automatic start stopped. Check the release, account, billing and session limits before enabling it again.";
        }
      },
    }),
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
      let startup: NativeReleaseView["startup"];
      if (team) {
        try {
          const target = stored()?.selection;
          startup = { integration: policy.integration, enabled: !!target, target, binding: binding(), warning };
        } catch {
          startup = {
            integration: policy.integration,
            enabled: null,
            warning: "Automatic startup could not be verified. Turn it off and verify before restarting.",
          };
        }
      }
      return {
        ...(startup && { startup }),
        ...(listModels && { canListModels: true }),
        provider: policy.name,
        catalog: policy.catalog,
        revision,
        selected: active?.id ?? null,
        error: error ?? (!same ? "Release configuration changed. Restart the engine to load the new qualifications." : undefined),
        choices: Array.from(choices, ([id, { release: r, mode }]) => {
          const { version, model, installation, build, workspace, account, tenant, expires } = r;
          return {
            id,
            // The same installation can have several reviewed models even
            // when it does not support live catalog discovery.
            setup: fingerprint([r.installation, r.file, r.build, r.version, r.home, r.signIn, r.account, r.tenant, r.workspace, r.directories]),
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
    change: (raw) => select(raw, "user"),
  };
  async function select(raw: unknown, origin: "user" | "startup") {
    const input = change.safeParse(raw);
    if (!input.success || input.data.revision !== revision || busy || (checkingModels && input.data.id !== null))
      throw Error("Refresh the release list before selecting.");
    const { id } = input.data;
    busy = true;
    try {
      if (id === null) {
        if (!active) return;
        active.revoke();
        // Neither a persisted grant nor a failed audit may keep the live lease or child alive.
        let failure: unknown;
        try {
          const profile = active.launcher.profile;
          const consent = profile?.view(true).revision;
          if (consent) profile?.endSupervised(consent);
        } catch {
          failure = Error("Could not confirm trust withdrawal. Retry removal.");
        }
        try {
          forgetStartup();
        } catch (error) {
          failure = error;
        }
        try {
          await active.launcher.shutdown();
        } catch {
          throw Error("Cleanup unconfirmed. Retry removal.");
        }
        if (failure) throw failure;
        const previous = active.id;
        active = undefined;
        audit.record({ kind: "user" }, "native-release", previous, "removed");
        return;
      }
      const target = stored()?.selection;
      if (target && id !== target) throw Error("Turn off automatic startup before selecting another release.");
      const choice = choices.get(id);
      if (active || !choice || !snapshot() || (!choice.mode && !trialUnused(db, id)) || !reviewed(choice.release, choice.mode))
        throw Error("Choose a qualified release after removing any current selection.");
      const { release, mode } = choice;
      let valid = true,
        prepared: Prepared | undefined;
      const current = () => (valid &&= snapshot() && reviewed(release, mode) && (!prepared || prepared.valid()));
      try {
        prepared = await prepare(release, current, mode);
        if (stopping || !current() || prepared.launcher.info.id !== policy.profile(release, mode).base.id) throw Error();
        audit.record(origin === "startup" ? { kind: "system", component: "launcher" } : { kind: "user" }, "native-release", id, "selected");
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
  }
  return controller;
}
