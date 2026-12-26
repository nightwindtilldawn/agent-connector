// What the parts of the Team page share: what each is given, how a session is named, and how an agent's words are shown.
import { type ReactNode, useCallback, useLayoutEffect, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { Markdown } from "./markdown.tsx";
import type { TeamAction, TeamPageData } from "./team-contract.ts";
import { GONE, type Held, heldNow, LOST, MOVED, type Pick, pickOf } from "./team-pick.ts";
import { unsaved } from "./team-unsaved.ts";
import { pressOn, sessionName, sessionOf, sessionParts } from "./team-view.ts";
import { Button, type ButtonProps, FieldMessage, IconButton, type IconButtonProps, Select } from "./ui/index.ts";

export type Shared = {
  data: TeamPageData;
  /** Sends one change under the id of its control, and resolves true when the engine made it. */
  send: (id: string, action: TeamAction) => Promise<boolean>;
  /** One change at a time: the control sending is busy, and every other one waits. */
  control: (id: string) => { busy: boolean; disabled: boolean };
  /** Why that control's last change wasn't made, or nothing. */
  outcome: (id: string) => ReactNode;
};

/**
 * What the owner chose or typed over what stands and hasn't saved (web/src/team-pick.ts): never applied to a run, a
 * leader or a name it wasn't chosen for, and never saved once it can't be chosen any more. `options` is null for what
 * is typed, and where what can be chosen couldn't be read.
 */
export function usePick(
  about: string,
  stands: string,
  options: readonly string[] | null,
  keptAs?: string,
): Pick & { choose: (value: string) => void; forget: () => void } {
  const [own, holdOwn] = useState<Held | null>(null);
  // `keptAs`: the choice is the window's and not this form's (web/src/team-unsaved.ts), so it is still made when the
  // dialog the form stands in was closed and opened again.
  const [kept, keep] = useUnsaved<Held>(keptAs ?? "pick:");
  const held = keptAs === undefined ? own : (kept ?? null);
  const hold = (next: Held | null) => (keptAs === undefined ? holdOwn(next) : keep(next ?? undefined));
  const now = heldNow(held, about, stands, options);
  // Told while rendering, so no frame shows a choice that is gone.
  if (now !== held) hold(now);
  return { ...pickOf(now, stands), choose: (value) => hold({ about, value, dropped: null }), forget: () => hold(null) };
}

/** A select over such a choice. `none`: what choosing nobody or nothing is called, where that can be chosen or nothing is yet. */
export function PickSelect({
  label,
  pick,
  options,
  others,
  name,
  none,
  disabled,
}: {
  label: string;
  pick: Pick & { choose: (value: string) => void };
  options: readonly string[];
  /** More to choose from, under a heading of its own. */
  others?: { label: string; options: readonly string[] };
  name: (value: string) => string;
  none?: string;
  disabled?: boolean;
}) {
  const gone = pick.dropped === "gone";
  // One that couldn't be looked up now is still what would be saved, so it is still what is shown.
  const listed = gone || pick.value === "" || options.includes(pick.value) || others?.options.includes(pick.value) ? options : [pick.value, ...options];
  const option = (o: string) => (
    <option key={o} value={o}>
      {name(o)}
    </option>
  );
  // A closed select shows one line and cuts a long name at its end, where two sessions of one title differ. So a long
  // choice is also written out under it, whole.
  const chosen = !gone && pick.value ? name(pick.value) : "";
  const whole = chosen.length > LONG_NAME ? `Chosen: ${chosen}` : undefined;
  return (
    <Select
      label={label}
      value={gone ? LOST : pick.value}
      error={gone ? GONE : undefined}
      help={pick.dropped === "moved" ? (whole ? `${MOVED} ${whole}` : MOVED) : whole}
      title={chosen || undefined}
      disabled={disabled}
      onChange={(e) => pick.choose(e.target.value)}
    >
      {gone && (
        <option value={LOST} disabled>
          Choose again
        </option>
      )}
      {none !== undefined && <option value="">{none}</option>}
      {listed.map(option)}
      {others && others.options.length > 0 && <optgroup label={others.label}>{others.options.map(option)}</optgroup>}
    </Select>
  );
}

/** From this many characters on, a name may not fit the line of a closed select at the widths the room has. */
const LONG_NAME = 36;

/**
 * A session's name on one line that may be too short for it. Its label is cut where it doesn't fit; what tells it
 * from another session of the same name (the start of its id) stays in view, and the whole name is its tooltip.
 * `before` stands before the label and is cut with it ("Leader · ").
 */
export function SessionName({ label, mark, before = "" }: { label: string; mark: string | null | undefined; before?: string }) {
  return (
    <span className="team-name" title={mark ? `${label} · ${mark}` : label}>
      <span className="team-name-label">
        {before}
        {label}
      </span>
      {mark && <span className="team-name-mark"> · {mark}</span>}
    </span>
  );
}

/** The same for a session the page's data names. */
export const NameOf = ({ data, session, before }: { data: { sessions: TeamPageData["sessions"] }; session: string; before?: string }) => (
  <SessionName {...sessionParts(data, session)} before={before} />
);

/**
 * Every button of the Team page. The page is read again whenever something changes, so what a button does can change
 * while it is held: `subject` says what that is, and a press begun on one isn't taken for another (ui/Button.tsx).
 */
export const PressButton = ({ onPress, ...button }: Omit<ButtonProps, "onClick" | "subject"> & { subject: string; onPress: () => void }) => (
  <Button {...button} onClick={onPress} />
);

/** The same for a control shown as an icon alone. */
export const PressIcon = ({ onPress, ...button }: Omit<IconButtonProps, "onClick" | "subject"> & { subject: string; onPress: () => void }) => (
  <IconButton {...button} onClick={onPress} />
);

type Sends = { data: Shared["data"]; send: Shared["send"] };

/**
 * A button that sends one change. What a press on it is a press on, and what the press sends, are made from the one
 * request here (`pressOn`, web/src/team-view.ts), so they can't come apart: the request that goes out is the one the
 * press began with, in the project and the run it began in, or nothing goes out. `then` is called once the engine
 * made the change. Spread into a `PressButton`.
 */
export const pressSends = ({ data, send }: Sends, id: string, action: TeamAction, shown?: unknown, then?: () => void) => ({
  subject: pressOn(data, action, shown),
  onPress: async () => {
    if ((await send(id, action)) && then) then();
  },
});

/** The same for a question that is asked first. Spread into a `Confirm`: the question closes when any of it changes. */
export const confirmSends = ({ data, send }: Sends, id: string, action: TeamAction, shown?: unknown) => ({
  subject: pressOn(data, action, shown),
  onConfirm: () => send(id, action),
});

/** Why a change wasn't made, beside the control that asked for it. `place` tells the page that it is shown there. */
export function RefusedHere({ id, info, place, children }: { id: string; info: boolean; place: (id: string) => () => void; children: string }) {
  useLayoutEffect(() => place(id), [id, place]);
  return (
    <FieldMessage tone={info ? "info" : "danger"} urgent>
      {children}
    </FieldMessage>
  );
}

/**
 * What the owner typed for `about`, or undefined: kept while the page is away (web/src/team-unsaved.ts). The third
 * forgets it once it is saved: exactly what was sent, and nothing written since.
 */
export function useUnsaved<T>(about: string): [T | undefined, (value: T | undefined) => void, (sent: T) => void] {
  const [, draw] = useState(0);
  const keep = useCallback(
    (value: T | undefined) => {
      unsaved.set(about, value);
      draw((n) => n + 1);
    },
    [about],
  );
  const saved = useCallback(
    (sent: T) => {
      unsaved.saved(about, sent);
      draw((n) => n + 1);
    },
    [about],
  );
  return [unsaved.get(about) as T | undefined, keep, saved];
}

/** Tasks named in a line of the page's own: their titles are often an agent's words, so each stands in quotation marks. */
export const quoted = (titles: string[]) => titles.map((title) => `“${title}”`).join(", ");

/** An agent's own words, with who wrote them. They are drawn as Markdown, never as HTML, and nothing is decided from them. */
export function Said({ by, children }: { by: string; children: string }) {
  return (
    <figure className="team-said">
      <figcaption>{by} wrote</figcaption>
      <blockquote>
        <Markdown text={children} />
      </blockquote>
    </figure>
  );
}

export function Who({ data, session }: { data: TeamPageData; session: string | null }) {
  const s = sessionOf(data, session);
  return (
    <span className="team-who">
      {s && <AgentLogo agent={s.agent} size={14} />}
      {sessionName(data, session)}
    </span>
  );
}
