// Native conversations stay with the provider. The desktop owner chooses a verified
// project and starts one blank conversation. This is separate from managed processes.
import { randomUUID } from "node:crypto";
import type { NativeModel, NativeRetained } from "./api-types.ts";
import type { Billing } from "./billing.ts";
import type { Integrations, AgentIntegration } from "./messaging/integration.ts";
import type { Projects } from "./messaging/projects.ts";
import { directoryId } from "./messaging/project-consent.ts";

export interface NativeModels {
  models: NativeModel[];
  /** Whether the installation that gave this list is still the one a launch would use. */
  current(): boolean;
  /**
   * The adapter's own name for the exact installation that gave this list. The shared code only ever asks whether two
   * of them are equal: after a restart, a delegation goes on with a choice only where the installation read then has
   * the name written down when the owner reviewed it (NativeStarts.resume). It grants nothing and qualifies nothing.
   * Absent: nothing of this adapter's is taken up again after a restart.
   */
  installation?: string;
}
/**
 * What a restart compares a delegated choice with before any worker is created on it again. Written with the owner's
 * grant, for that grant and choice only. It is no authority: with everything equal the owner's own grant goes on, and
 * any difference withholds the choice.
 */
export interface WorkerPin {
  id: string;
  model: string;
  /** The project as it was verified when the owner chose it. */
  identity: string;
  installation: string;
  /** The key of the settings the owner was shown (NativeStart.review), where the adapter shows any. */
  retained: string | null;
}
export interface WorkerChoice {
  token: string;
  id: string;
  model: string;
  review?: string;
  /** The owner's acceptance that this adapter can't confirm the model before a first turn (NativeStart.modelUnverified). */
  unverifiedModel?: true;
}
export interface WorkerStart {
  current(): void;
  open(name: string, authorize: () => void): Promise<string>;
  /**
   * Whether a session `open` returned is still the blank conversation it made, where its adapter can tell
   * (NativeStart.untouched). Read now, with nothing awaited, so it can be asked in the step that makes the offer.
   */
  untouched(session: string): boolean;
  /**
   * The adapter's own readiness for a session `open` returned (NativeStart.ready): in its reviewed folder and checked
   * in. The engine asks it itself on the way to an offer, so a created worker waits for no page to ask first: the
   * Workbench's poll asks the same question and is only one of its askers. True where the adapter has nothing to say.
   */
  ready(session: string): Promise<boolean>;
  /** What a restart would compare this start with. Null where its adapter names no installation: it ends with the engine. */
  pin: WorkerPin | null;
  /** Whether the adapter confirms the model only after a first turn (NativeStart.modelUnverified). */
  modelUnverified: boolean;
  /**
   * The adapter's headless sessions (NativeStart.headless), under the same gate as `open`: the same reviewed
   * installation, project, billing connection and lifetime, and `authorize` asked right before the client is reached.
   * Null where the adapter declares none, read each time it is asked.
   */
  readonly headless: {
    open(name: string, authorize: () => void): Promise<string>;
    resumable(session: string): boolean;
    resume(session: string, authorize: () => void): Promise<void>;
    end(session: string): Promise<void>;
  } | null;
}
/**
 * Sessions nobody sits at: a client that is started for one conversation, takes what is delivered to it and exits,
 * and can take the same conversation up again later. Declared by an adapter that has them, and by no other: the
 * shared code asks only whether this is there. What starts such a client, and where, is the adapter's.
 */
export interface NativeHeadless {
  /**
   * `open`'s twin: a new top-level conversation with nobody at it, in the verified folder, with the reviewed settings
   * and model. No turn, and nothing spent: it can be delivered to afterwards, and each delivery is billing's to decide.
   */
  open(root: string, name: string, recheck: () => void, model?: string, retained?: string): Promise<string>;
  /**
   * Whether the conversation under this id is one of this adapter's headless ones and can be taken up again now: it
   * still exists, in that folder. Read now, with nothing awaited, so it can be asked in the step that decides.
   */
  resumable(id: string, root: string): boolean;
  /**
   * Takes the same conversation up again after its process exited, so that it can be delivered to. Never another
   * conversation in its place: one that is gone is refused. No turn, and nothing spent.
   */
  resume(id: string, root: string, recheck: () => void): Promise<void>;
  /** Where the client keeps anything going for a session between deliveries: stops it. The conversation stays the owner's. */
  end?(id: string, root: string): Promise<void>;
}
export interface NativeStart {
  /** Explicit adapter contract: a new top-level blank conversation, verified cwd, settings and model, no turn or automatic spending. */
  blankWorker?: true;
  /**
   * The narrower contract, said by the adapter itself: everything `blankWorker` asks except the model. The client is
   * started with the chosen model, and nothing shows which one it really runs before a first turn is on record. A
   * worker of such an adapter is delegated only with the owner's own acceptance of that, given for that delegation
   * (WorkerChoice.unverifiedModel). Without it the delegation is refused: the engine never assumes it.
   */
  modelUnverified?: true;
  /**
   * For an adapter whose model is confirmed after a first turn: whether the model a session's own records name is the
   * one that was chosen for it. The client's names for a choice and for what ran are the adapter's to compare. One it
   * can't place is not the same. Absent: only the very same id is.
   */
  sameModel?(chosen: string, reported: string): boolean;
  /**
   * For a blank worker whose conversation the owner can reach before a task is offered to it (a terminal): whether
   * the conversation `open` returned under this id is still the one it made, in that folder, with no turn in it. Asked
   * on the way to every first offer and again in the step that makes it, so it reads what it needs now and awaits
   * nothing. It must not rest on something another part has to index first. Absent: the client gives nobody a way
   * into the conversation before then.
   */
  untouched?(id: string, root: string): boolean;
  /**
   * Headless sessions, for an adapter that has them. Without it every request for one is refused, and says that the
   * adapter declares none: nothing here guesses how a client would be run with nobody at it.
   */
  headless?: NativeHeadless;
  note: string;
  /** What the installed client offers now. Absent: the client's own default is the only choice. */
  models?(): Promise<NativeModels>;
  /** What else choosing a model changes, shown beside the choice. */
  modelNote?: string;
  /**
   * For a client that keeps settings with a chosen model: what a session opened now would really keep, read from
   * the client without saving anything. The owner must be shown it first. `key` stands for the exact settings.
   */
  review?(root: string, model: string, recheck: () => void): Promise<{ rows: NativeRetained[]; key: string }>;
  unavailable(): string | undefined;
  /** Only verified interactive sessions that have not yet written their first transcript. */
  restore?(dataDir: string): void;
  reconnect?(id?: string): Promise<void>;
  beforeLog?(): { sessionId: string; cwd: string; title: string; at: number }[];
  indexed?(id: string): void;
  ready?(id: string, root: string): Promise<boolean>;
  /**
   * `model` is passed only when the owner picked one from `models()`. `retained` is the reviewed key: refuse to
   * open unless the session would keep exactly those settings.
   */
  open(root: string, name: string, recheck: () => void, model?: string, retained?: string): Promise<string>;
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

// Model ids reach command lines and native protocols. Display text only reaches the page.
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/;
const MODELS_MAX = 100;
function offered(models: NativeModel[]): NativeModel[] {
  const seen = new Set<string>();
  return models.slice(0, MODELS_MAX).flatMap(({ id, name, description }) => {
    if (!modelId.test(id) || seen.has(id)) return [];
    seen.add(id);
    return [{ id, name: name.trim().slice(0, 80) || id, ...(description?.trim() && { description: description.trim().slice(0, 200) }) }];
  });
}

/** A list belongs to the exact adapter that gave it, not to whatever later has the same id. */
interface Offer {
  start: NativeStart;
  list: Promise<NativeModels>;
}

interface Pending {
  project: string;
  identity: string;
  until: number;
  offers: Map<string, Offer>;
  /** The settings last shown to the owner, for one adapter and one model. */
  review?: { id: string; start: NativeStart; model: string; key: string };
}

export class LaunchRefusal extends Error {}
/**
 * After a restart, a delegated choice is no longer what the owner reviewed: another installation, a model no longer
 * offered, other settings, another project, an adapter that no longer offers the contract. Not something that passes.
 */
export class PinChanged extends LaunchRefusal {}
const changed = "The project or launch options changed. Reopen New session to check them again.";
export const UNVERIFIED_MODEL =
  "This client can't confirm the model it runs before a first turn. Accept that for this worker where you choose its model, then add it again.";
export class NativeStarts {
  private pending = new Map<string, Pending>();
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
      return start
        ? [
            {
              id: i.id,
              name: i.name ?? i.id,
              note: start.note,
              disabled: this.reason(i),
              ...(start.models && { models: true, modelNote: start.modelNote, ...(start.review && { review: true }) }),
              ...(start.modelUnverified && { modelUnverified: true }),
            },
          ]
        : [];
    });
    const token = randomUUID();
    // Keep at most 32 short-lived previews, oldest first. A preview is consumed even on refusal.
    for (const [key, item] of this.pending) if (item.until <= Date.now() || this.pending.size >= 32) this.pending.delete(key);
    this.pending.set(token, { project, identity, until: Date.now() + 120000, offers: new Map() });
    return { token, project, options };
  }

  /** Reads the client's list once per preview. A choice counts only if this preview offered it. */
  async models(token: string, id: string): Promise<NativeModel[]> {
    const p = this.pending.get(token);
    const provider = this.integrations.get(id);
    const start = provider?.workbench?.nativeStart;
    if (!p || p.until <= Date.now() || !provider || !start?.models) throw Error(changed);
    const reason = this.reason(provider);
    if (reason) throw Error(reason);
    let offer = p.offers.get(id);
    if (offer?.start !== start) {
      const next: Offer = { start, list: start.models().then(({ models, current, installation }) => ({ models: offered(models), current, installation })) };
      p.offers.set(id, next);
      // A failed read may be tried again.
      next.list.catch(() => {
        if (p.offers.get(id) === next) p.offers.delete(id);
      });
      offer = next;
    }
    const { models, current } = await offer.list;
    if (this.integrations.get(id)?.workbench?.nativeStart !== start || !current()) {
      if (p.offers.get(id) === offer) p.offers.delete(id);
      throw Error(changed);
    }
    return models;
  }

  /** Everything a launch needs, checked again right before each step that reaches the client. */
  private gate(p: Pending, id: string, provider: AgentIntegration, start: NativeStart, chosen?: NativeModels) {
    return () => {
      if (p.until <= Date.now() || this.verify(p.project) !== p.identity || this.integrations.get(id)?.workbench?.nativeStart !== start)
        throw new LaunchRefusal(changed);
      if (chosen && !chosen.current()) throw new LaunchRefusal(changed);
      const reason = this.reason(provider);
      if (reason) throw new LaunchRefusal(reason);
    };
  }

  /** Clients can accept an unknown model and fail only on the first message. */
  private async chosen(p: Pending, id: string, start: NativeStart, model: string) {
    const offer = p.offers.get(id);
    const list = offer?.start === start ? await offer.list.catch(() => undefined) : undefined;
    if (!list?.models.some((m) => m.id === model)) throw Error("That model wasn't offered. Reopen New session to read the list again.");
    return list;
  }

  /** What a session with this model would keep. Creating it then needs the returned id. */
  async review(token: string, id: string, model: string): Promise<{ id: string; rows: NativeRetained[] }> {
    const p = this.pending.get(token);
    const provider = this.integrations.get(id);
    const start = provider?.workbench?.nativeStart;
    if (!p || !provider || !start?.review) throw Error(changed);
    p.review = undefined;
    const check = this.gate(p, id, provider, start, await this.chosen(p, id, start, model));
    check();
    const { rows, key } = await start.review(p.project, model, check);
    check();
    const review = { id: randomUUID(), start, model, key };
    p.review = review;
    return { id: review.id, rows };
  }

  /** Consume the desktop preview. Only this engine can reuse its exact reviewed installation for the approved lease. */
  async delegate(project: string, { token, id, model, review, unverifiedModel }: WorkerChoice, expires: number): Promise<WorkerStart> {
    const p = this.pending.get(token);
    this.pending.delete(token);
    const provider = this.integrations.get(id);
    const start = provider?.workbench?.nativeStart;
    if (!p || p.project !== project || !provider || !start?.blankWorker || !start.models) throw new LaunchRefusal(changed);
    // An adapter that can't confirm the model offers the narrower contract. It is the owner's to accept, each time.
    if (start.modelUnverified && unverifiedModel !== true) throw new LaunchRefusal(UNVERIFIED_MODEL);
    const chosen = await this.chosen(p, id, start, model);
    const shown = p.review;
    if (start.review && (!shown || shown.id !== review || shown.start !== start || shown.model !== model)) throw new LaunchRefusal(changed);
    this.gate(p, id, provider, start, chosen)();
    const retained = start.review ? shown!.key : null;
    const pin = chosen.installation ? { id, model, identity: p.identity, installation: chosen.installation, retained } : null;
    return this.worker(p, id, provider, start, chosen, model, shown?.key, expires, pin);
  }

  /**
   * After a restart: the same start for a choice the owner delegated before it, if everything it was reviewed against
   * is as it was. There is no preview to consume, so each part is read again and compared with what was written down
   * with the grant: the project, the adapter's contract, billing, the installation by the adapter's own name for it,
   * the model among those it offers now, and the settings a session would keep, by a fresh review. `accepted`: the
   * owner's acceptance of an unconfirmed model stands now, as the caller reads it. A difference is PinChanged, and the
   * caller retires the choice. Anything that only can't be asked now, or an acceptance that isn't there now, is a
   * LaunchRefusal, and may be asked again.
   * Nothing here creates a session, and an equal reading grants nothing the owner's grant didn't.
   */
  async resume(project: string, pin: WorkerPin, expires: number, accepted: boolean): Promise<WorkerStart> {
    const { id, model } = pin;
    const provider = this.integrations.get(id);
    if (!provider) throw new LaunchRefusal(changed);
    const start = provider.workbench?.nativeStart;
    if (!start?.blankWorker || !start.models) throw new PinChanged(changed);
    // The owner's acceptance can be withdrawn and given again, as while the engine runs: without it the choice waits.
    if (start.modelUnverified && !accepted) throw new LaunchRefusal(UNVERIFIED_MODEL);
    const identity = this.verify(project);
    if (!identity) throw new LaunchRefusal(changed);
    if (identity !== pin.identity || !!start.review !== (pin.retained !== null)) throw new PinChanged(changed);
    const reason = this.reason(provider);
    if (reason) throw new LaunchRefusal(reason);
    const read = await start.models();
    const chosen: NativeModels = { models: offered(read.models), current: read.current, installation: read.installation };
    if (!chosen.installation || chosen.installation !== pin.installation || !chosen.models.some((m) => m.id === model)) throw new PinChanged(changed);
    const p: Pending = { project, identity, until: expires, offers: new Map() };
    const check = this.gate(p, id, provider, start, chosen);
    check();
    if (start.review && (await start.review(project, model, check)).key !== pin.retained) throw new PinChanged(changed);
    check();
    return this.worker(p, id, provider, start, chosen, model, pin.retained ?? undefined, expires, pin);
  }

  /** Whether an adapter confirms its model only after a first turn. */
  unverified(id: string): boolean {
    const start = this.integrations.get(id)?.workbench?.nativeStart;
    return !!start?.blankWorker && !!start.modelUnverified;
  }

  /** Whether the model a session's records name is the one chosen for it, by its adapter. With none to ask: the same id. */
  sameModel(id: string, chosen: string, reported: string): boolean {
    const compare = this.integrations.get(id)?.workbench?.nativeStart?.sameModel;
    return compare ? compare(chosen, reported) === true : chosen === reported;
  }

  private worker(
    p: Pick<Pending, "project" | "identity">,
    id: string,
    provider: AgentIntegration,
    start: NativeStart,
    chosen: NativeModels,
    model: string,
    retained: string | undefined,
    expires: number,
    pin: WorkerPin | null,
  ): WorkerStart {
    const project = p.project;
    const gate = this.gate({ ...p, until: expires, offers: new Map() }, id, provider, start, chosen);
    const { open, models, review: settings } = start;
    const current = () => {
      if (this.integrations.get(id) !== provider || !start.blankWorker || open !== start.open || models !== start.models || settings !== start.review)
        throw new LaunchRefusal(changed);
      gate();
    };
    /** One client start of this adapter at a time, each with everything checked again right before the client is reached. */
    const launch = async <T>(authorize: () => void, reach: (recheck: () => void) => Promise<T>): Promise<T> => {
      if (this.busy.has(id)) throw new LaunchRefusal("Another session is opening.");
      this.busy.add(id);
      try {
        const recheck = () => {
          current();
          authorize();
        };
        recheck();
        return await reach(recheck);
      } finally {
        this.busy.delete(id);
      }
    };
    const own = (session: string) => session.startsWith(id + ":") && start === provider.workbench?.nativeStart;
    const bare = (session: string) => session.slice(id.length + 1);
    // The headless sessions the adapter declared when this start was reviewed, or compared again after a restart. Like
    // `open`, they are that capability and no other: one declared later, or put in its place, is none of this start's.
    const declared = start.headless;
    const still = () => {
      if (!declared || start.headless !== declared) throw new LaunchRefusal(changed);
      return declared;
    };
    const sessions: WorkerStart["headless"] = declared
      ? {
          open: (name, authorize) =>
            launch(authorize, async (recheck) => {
              const key = await still().open(project, name, recheck, model, retained);
              if (!/^[\w-]{1,128}$/.test(key)) throw Error(changed);
              return id + ":" + key;
            }),
          resumable: (session) => own(session) && start.headless === declared && declared.resumable(bare(session), project) === true,
          resume: (session, authorize) =>
            launch(authorize, async (recheck) => {
              const headless = still();
              // The same conversation or nothing: one its client no longer has is never replaced by another here.
              if (!own(session) || headless.resumable(bare(session), project) !== true) throw new LaunchRefusal(changed);
              await headless.resume(bare(session), project, recheck);
            }),
          end: async (session) => {
            if (own(session) && start.headless === declared) await declared.end?.(bare(session), project);
          },
        }
      : null;
    return {
      current,
      pin,
      modelUnverified: !!start.modelUnverified,
      // Read where it is asked: an adapter that stopped declaring them has none from then on.
      get headless() {
        return start.headless === declared ? sessions : null;
      },
      untouched: (session) =>
        session.startsWith(id + ":") &&
        (!start.untouched || (start.untouched(session.slice(id.length + 1), project) && start === provider.workbench?.nativeStart)),
      ready: async (session) => {
        if (!session.startsWith(id + ":") || start !== provider.workbench?.nativeStart) return false;
        return !start.ready || start.ready(session.slice(id.length + 1), project);
      },
      open: (name, authorize) =>
        launch(authorize, async (recheck) => {
          const key = await start.open(project, name, recheck, model, retained);
          if (!/^[\w-]{1,128}$/.test(key)) throw Error(changed);
          return id + ":" + key;
        }),
    };
  }

  async open(token: string, id: string, name: string, model?: string, reviewed?: string) {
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
      const check = this.gate(p, id, provider, start, model === undefined ? undefined : await this.chosen(p, id, start, model));
      const review = p.review;
      const shown = !!review && review.id === reviewed && review.start === start && review.model === model;
      if (model !== undefined && start.review && !shown) throw Error("Check the settings this session would keep before creating it.");
      if (this.busy.has(id)) throw Error("Another session is opening. Check your sidebar before trying again.");
      this.busy.add(id);
      try {
        check();
        dispatched = true;
        const key = await (model === undefined
          ? start.open(p.project, name, check)
          : start.open(p.project, name, check, model, ...(start.review ? [review!.key] : [])));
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
