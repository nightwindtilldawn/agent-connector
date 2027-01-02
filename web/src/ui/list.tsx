// Rows and marks for a list of things to pick from or look at: a row that selects, an agent's mark on a tile with
// its presence, and progress as a bar or a ring.
import type { ReactNode, Ref } from "react";
import { AgentLogo } from "../AgentLogo.tsx";
import type { DotTone, Tone } from "./status.tsx";

const cls = (...names: Array<string | false | undefined>) => names.filter(Boolean).join(" ");

/**
 * One row of a list that filters or selects: a mark, a name, a quieter second line, and something short at its end
 * (a count, a ring). Pressing it selects; pressing the selected one again is the list's to decide. `end` is not
 * part of the button, so it can hold a control of its own.
 */
export function ListRow({
  ref,
  level,
  mark,
  label,
  help,
  end,
  selected = false,
  onSelect,
  title,
}: {
  /** The primary selection button, for restoring keyboard focus. */
  ref?: Ref<HTMLButtonElement>;
  /** Optional hierarchy in a navigation list. The default stays a compact, flat row. */
  level?: "section" | "group" | "item";
  mark?: ReactNode;
  label: ReactNode;
  help?: ReactNode;
  end?: ReactNode;
  selected?: boolean;
  onSelect: () => void;
  title?: string;
}) {
  return (
    <div className={cls("ui-list-row", level && `ui-list-row--${level}`, selected && "ui-list-row--selected")}>
      <button ref={ref} type="button" className="ui-list-row-main" aria-pressed={selected} title={title} onClick={onSelect}>
        {mark && <span className="ui-list-row-mark">{mark}</span>}
        <span className="ui-list-row-text">
          <span className="ui-list-row-label">{label}</span>
          {help && <span className="ui-list-row-help">{help}</span>}
        </span>
      </button>
      {end && <span className="ui-list-row-end">{end}</span>}
    </div>
  );
}

/**
 * An agent's mark on a tile, with a dot for the session's presence. The dot never stands alone: the row beside it
 * says the same in words, and `presence` names it for a screen reader.
 */
export function Avatar({ agent, size = "md", tone, presence }: { agent: string; size?: "sm" | "md"; tone?: DotTone; presence?: string }) {
  return (
    <span className={cls("ui-avatar", size === "sm" && "ui-avatar--sm")}>
      <AgentLogo agent={agent} size={size === "sm" ? 14 : 18} />
      {tone && <span className={`ui-avatar-dot ui-dot${tone === "neutral" ? "" : ` ui-dot--${tone}`}`} role="img" aria-label={presence} />}
    </span>
  );
}

/** How much of something is done, as a bar. `label` names it; the words beside it say the numbers. */
export function ProgressBar({
  value,
  max,
  label,
  tone = "info",
  segments,
}: {
  value: number;
  max: number;
  label: string;
  tone?: Tone;
  /** Drawn in this many equal parts, for a total that is counted one by one. */
  segments?: number;
}) {
  const share = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  return (
    <span
      className={cls("ui-progress", tone !== "info" && `ui-progress--${tone}`, !!segments && "ui-progress--segments")}
      style={segments ? { maskSize: `${100 / segments}% 100%` } : undefined}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value}
    >
      <span className="ui-progress-fill" style={{ inlineSize: `${share * 100}%` }} />
    </span>
  );
}

/** The same as a small ring, for a row of a list. Decorative: the row says the numbers. */
export function ProgressRing({ value, max }: { value: number; max: number }) {
  const share = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  const r = 7;
  const round = 2 * Math.PI * r;
  return (
    <svg className={cls("ui-ring", share === 1 && "ui-ring--done")} viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <circle className="ui-ring-track" cx="10" cy="10" r={r} />
      <circle className="ui-ring-fill" cx="10" cy="10" r={r} strokeDasharray={`${share * round} ${round}`} transform="rotate(-90 10 10)" />
    </svg>
  );
}
