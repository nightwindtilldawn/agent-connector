import type { NativeReleaseView } from "../../src/api-types.ts";
export type Choice = NativeReleaseView["choices"][number];
export const kind = (c: Choice) => c.mode ?? "trial";
export const group = (c: Choice) => c.setup ?? c.id;
export const nativeModes = { team: "Team", owner: "Personal", collaboration: "Collaboration", coding: "Coding with approval", trial: "Single trial" } as const;
export interface Draft {
  revision: string;
  mode: string;
  setup: string;
  model: string;
}
export function preview(choices: Choice[], revision: string, mode: string, setup?: string): Draft {
  const list = choices.filter((c) => kind(c) === mode);
  const groups = [...new Set(list.map(group))];
  const key = setup ?? (groups.length === 1 ? groups[0] : "");
  const options = list.filter((c) => group(c) === key);
  return { revision, mode, setup: key, model: options.length === 1 ? options[0].model : "" };
}
export function resolveChoice(releases: NativeReleaseView, ready: (c: Choice) => boolean, draft?: Draft) {
  const { choices, selected, startup, revision } = releases;
  const saved = choices.find((c) => c.id === selected);
  const allowed = choices.filter((c) => ready(c) && (!startup?.enabled || startup.target === c.id));
  const modes = [...new Set(allowed.map(kind))];
  const fallback = modes.includes("team") ? "team" : modes.includes("owner") ? "owner" : (modes[0] ?? "");
  const state =
    selected !== null
      ? { revision, mode: saved ? kind(saved) : "", setup: saved ? group(saved) : "", model: saved?.model ?? "" }
      : draft?.revision === revision
        ? draft
        : preview(allowed, revision, fallback);
  const candidates = allowed.filter((c) => kind(c) === state.mode);
  const scope = candidates.filter((c) => group(c) === state.setup);
  const matches = scope.filter((c) => c.model === state.model);
  const chosen = selected !== null ? saved : matches.length === 1 ? matches[0] : undefined;
  return { allowed, state, modes, candidates, scope, chosen, locked: selected !== null };
}
