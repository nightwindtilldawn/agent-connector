import type { HeldContact } from "../../src/messaging/workbench-types.ts";

export function contacts<T extends HeldContact & { id: string }>(messages: T[]) {
  const groups = new Map<string, T[]>();
  for (const message of messages) {
    const key = message.contactInterval ?? message.id;
    const group = groups.get(key);
    if (group) group.push(message);
    else groups.set(key, [message]);
  }
  return groups;
}

// Snapshots rebuild the inbox silently. Only a live domain event can signal a
// new interval. Capture before the read and acknowledge only after a successful
// inbox fetch. An older fetch cannot consume a newer event.
export function contactSignals() {
  const pending = new Set<string>();
  return {
    receive(data: string) {
      try {
        const e = JSON.parse(data);
        if (e?.schema === "message-event/1" && e.type === "held" && e.firstContact === true && typeof e.messageId === "string") pending.add(e.messageId);
      } catch {
        // Ignore malformed events. The regular change stream still refreshes the inbox.
      }
    },
    snapshot: () => [...pending],
    acknowledge(ids: string[]) {
      for (const id of ids) pending.delete(id);
    },
  };
}

// The first journal ID survives decisions in either direction. Serialize the
// single accessible announcement across windows without storing session data.
export async function claimAnnouncement(id: string): Promise<boolean> {
  try {
    return await navigator.locks.request("ac-contact", () => {
      const key = "ac-contact-alerts";
      const seen: string[] = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (seen.includes(id)) return false;
      localStorage.setItem(key, JSON.stringify([...seen.slice(-1023), id]));
      return true;
    });
  } catch {
    return false;
  } // Storage or locking unavailable: mirror silently.
}
export const releaseHelp = (approved?: boolean) =>
  approved
    ? "The pair is approved. Only this message will be sent."
    : "Approving this pair allows future contact before this message is checked again. Approval remains even if sending is refused or unavailable.";
export const releaseLabel = (approved?: boolean) => (approved ? "Send this message" : "Approve pair and send this message");
export const outcome = (r: { state: string; pairApproved: boolean; reason?: string }) =>
  (r.pairApproved ? "Pair approved. " : "Pair not approved. ") + "Message " + r.state + ". " + (r.reason ?? "");
