import type { MessageState } from "../../src/messaging/workbench-types.ts";
import { labels } from "./message-labels.ts";
import type { Session, PendingRequest, QuotaReading } from "./api.ts";
import { AGENTS, projectName } from "./api.ts";
import { dashboardReadings, workingRows } from "./activity.ts";
import { finishedRows, type Finished } from "./finished.ts";
import { waitingRows } from "./waiting.ts";
import type { StripPrefs } from "./stripPrefs.ts";
import { ringOf, ringReadings } from "./ring.ts";

export interface Activity {
  id: string;
  from: string;
  to: string;
  state: MessageState;
  at: number;
  received: number;
}
export const FLIGHT_MS = 2200;
export const RECENT_MS = 60000;
const valid = (s: unknown): s is string => typeof s === "string" && !!s.trim() && s.length <= 512;
function address(end?: { agent: string; sessionId: string }) {
  return valid(end?.agent) && !end.agent.includes(":") && valid(end.sessionId) ? end.agent + ":" + end.sessionId : null;
}
/** Only endpoint metadata from the existing domain stream. No body, reason, exchange, or fabricated acknowledgement. */
export function activityEvent(raw: string, received: number): Activity | null {
  try {
    const m = JSON.parse(raw);
    if (m?.schema !== "message-event/1" || !valid(m.messageId) || !Number.isSafeInteger(m.at) || m.at <= 0 || !valid(m.type) || !Object.hasOwn(labels, m.type))
      return null;
    const from = address(m.from),
      to = address(m.to);
    if (!from || !to || from === to) return null;
    return { id: m.messageId, from, to, state: m.type, at: m.at, received };
  } catch {
    return null;
  }
}

export function recordActivity(previous: Activity[], event: Activity) {
  const old = previous.find((x) => x.id === event.id);
  if (old && (old.at > event.at || old.state === event.state || old.from !== event.from || old.to !== event.to)) return previous;
  return [event, ...previous.filter((x) => x.id !== event.id && event.received - x.received < RECENT_MS)].slice(0, 64);
}
export function groupActivity(events: Activity[]) {
  const groups = new Map<string, Activity & { count: number }>();
  for (const e of events) {
    const key = JSON.stringify([e.from, e.to, e.state]);
    const old = groups.get(key);
    if (old) old.count++;
    else groups.set(key, { ...e, count: 1 });
  }
  return [...groups.values()];
}

export interface Snapshot {
  sessions: Session[];
  requests: PendingRequest[];
  quotas: QuotaReading[] | null;
}
export function notifications({ sessions, requests, quotas }: Snapshot, finished: Finished, prefs: StripPrefs) {
  const folders = new Map(sessions.map((s) => [s.key, s.cwd]));
  for (const r of requests) if (r.cwd) folders.set(r.agent + ":" + r.sessionId, r.cwd);
  const waiting = waitingRows(sessions, requests).map((row) => {
    const cwd = folders.get(row.key);
    const folder = cwd ? projectName(cwd) : null;
    return { ...row, folder: folder === row.title ? null : folder };
  });
  const keys = waiting.map((r) => r.key);
  const working = prefs.showWorking ? workingRows(sessions, keys) : [];
  const done = prefs.showFinished ? finishedRows(sessions, finished, keys) : [];
  const readings = ringReadings(quotas ? dashboardReadings(quotas, sessions).main : []).map((q) => ({
    q,
    state: q.error || q.windows.some((w) => !Number.isFinite(w.usedPercent)) ? null : ringOf(q),
  }));
  return { waiting, working, done, readings, sessions };
}
export type Notifications = ReturnType<typeof notifications>;
export type Row = Notifications["waiting"][number] | Notifications["working"][number] | Notifications["done"][number];

/** Keep vacated slots inert under a pointer or keyboard. Append newcomers, without displacing existing targets. */
export function slots(keys: string[], fixed: string[] | null) {
  if (!fixed) return keys;
  const known = new Set(fixed);
  return [...fixed, ...keys.filter((k) => !known.has(k))];
}

// Use one namespace across filters and priorities. Private labels contain
// neither session identifiers nor titles, including in tooltips and ARIA.
export function sessionLabels(model: Notifications, events: Activity[], privateNames: boolean) {
  const titles = new Map(model.sessions.map((s) => [s.key, s.title?.trim()]));
  for (const row of [...model.waiting, ...model.working, ...model.done]) titles.set(row.key, row.title);
  const keys = new Set([...titles.keys(), ...events.flatMap((e) => [e.from, e.to])]);
  const groups = new Map<string, string[]>();
  const names = new Map<string, string>();
  for (const key of [...keys].sort()) {
    const agent = key.split(":")[0];
    const label = (AGENTS[agent]?.name ?? agent) + " · " + ((!privateNames && titles.get(key)) || "Session");
    const group = groups.get(label) ?? [];
    group.push(key);
    groups.set(label, group);
  }
  for (const [label, group] of groups) {
    for (const [i, key] of group.entries()) names.set(key, group.length > 1 ? label + " (" + (i + 1) + ")" : label);
  }
  return names;
}
