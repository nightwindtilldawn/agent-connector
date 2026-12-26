// Session organization as the owner reads it (docs/adr/0008-session-organization.md): the setting's words, why a session
// is where it is, and what waits, gathered by the workstream it is about. Plain data, no React, tested from Node.
import type { AgentWriteMode, Organization, OrganizationResult, OrganizeMode, PlaceChange, PlaceGround, PlaceWait, WaitingPlace } from "../../src/api-types.ts";
import { initiativeKey } from "../../src/workstream-name.ts";

/** Each choice of the setting, and what it means. */
export const ORGANIZE_SETTING: Record<OrganizeMode, { label: string; says: string }> = {
  off: { label: "Off", says: "Sessions are shown where you put them and where their work is." },
  suggest: { label: "Suggest", says: "Agents say what a session is for. Each place and each new workstream waits for you." },
  auto: {
    label: "Auto",
    says: "Sessions are placed by their tasks and by what agents say they are for. What you place yourself stays, and you can undo the rest.",
  },
};

/** What changing the setting to `next` does, one line each. The first of them is what the owner grants by it. */
export function organizeEffects(next: OrganizeMode, mode: AgentWriteMode): string[] {
  if (next === "off") return ["Suggestions that wait are dropped. Sessions stay where they were placed until you undo that or move them."];
  return [
    "The session that leads this project's Team can list the project's sessions: name, agent, purpose, workstream, tasks, last report and blocker. It never sees a conversation, or a workstream you hid from agents.",
    next === "auto" ? "Agents can make workstreams here, which other agents see." : "Nothing is made or moved before you approve it.",
    "It changes only where sessions are shown. It wakes no session, and changes no task or permission.",
    ...(mode === "off" ? ["Agent claims are Off here, so agents can't say anything yet."] : []),
  ];
}

const GROUND: Record<PlaceGround, string> = {
  records: "Placed by its tasks.",
  session: "Placed by its own word.",
  lead: "Placed by the Team leader.",
  reference: "Placed by the pull request it cites.",
  worktree: "Placed by its Git worktree.",
};
/** Why a session is in the workstream that organization gave it. */
export const placedBy = ({ by, why }: { by: PlaceGround; why: string }) => (why ? `${GROUND[by]} ${why}` : GROUND[by]);
/** The same as one item of a line. */
export const placedAs = (by: PlaceGround) => GROUND[by].replace("Placed", "placed").replace(/\.$/, "");

export const WAITS: Record<PlaceWait, string> = {
  suggest: "Waits for your approval.",
  "same-evidence": "Nothing new is known of it since it was placed elsewhere.",
  returned: "It was moved out of there before.",
  name: "The name is, or was, that of a workstream agents can't see, or a waiting plan asks for it.",
  limit: "The project's limit on new workstreams is reached.",
  trust: "The agent's identity isn't certain enough to make a workstream.",
};

/** One question to the owner: sessions that would go to the same workstream. */
export interface WaitingGroup {
  key: string;
  /** Its id, or null for one that would be made. */
  workstream: string | null;
  name: string;
  purpose: string;
  rows: WaitingPlace[];
}
export function waitingGroups({ waiting, workstreams }: Pick<Organization, "waiting" | "workstreams">): WaitingGroup[] {
  const groups = new Map<string, WaitingGroup>();
  for (const row of waiting) {
    const key = row.workstream ? `id:${row.workstream}` : `new:${initiativeKey(row.create?.name ?? "")}`;
    const at = workstreams.find((w) => w.id === row.workstream);
    const group = groups.get(key) ?? {
      key,
      workstream: row.workstream,
      name: at?.name ?? row.create?.name ?? "A workstream that is gone",
      purpose: at?.purpose ?? row.create?.purpose ?? "",
      rows: [],
    };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** How many of the project's sessions have a workstream, and who saw to it. */
export function coverage({ sessions, moreSessions, placed }: Pick<Organization, "sessions" | "moreSessions" | "placed">) {
  return { sessions: sessions.length + moreSessions, placed: placed.all, automatic: placed.automatic };
}

const ENDED: Record<NonNullable<PlaceChange["ended"]>, string> = {
  moved: "moved on since",
  undone: "undone",
  reassigned: "its task went to another session",
  owner: "until you placed it yourself",
  checkout: "its checkout places it since",
  archived: "the workstream was archived",
  folder: "the project's folder was replaced",
};
/** What became of a place, or "" while it stands. */
export const endedAs = (change: Pick<PlaceChange, "ended">) => (change.ended ? ENDED[change.ended] : "");

/** What a decision left out, and what came with it, in the engine's words. Nothing when all of it was done. */
export const organizationSaid = ({ skipped, notes }: Pick<OrganizationResult, "skipped" | "notes">): string =>
  [...new Set([...skipped.map((s) => s.reason), ...notes])].join(" ");
