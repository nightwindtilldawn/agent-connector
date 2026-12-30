// One draft per conversation in this window. A send can finish while its
// composer is away, or after the owner has returned to the same session.
import { api, ApiWriteError, type ReplyStatus, type Session } from "./api.ts";

const RELOAD_DRAFTS = "agent-connector.reload-drafts";
type Draft = Readonly<{ text: string; busy: boolean; error?: string }>;
type Receipt = ReplyStatus | { state: "unknown" };
const EMPTY: Draft = { text: "", busy: false };

export function replyDrafts(storage: () => Pick<Storage, "getItem" | "removeItem" | "setItem"> = () => sessionStorage) {
  const drafts = new Map<string, Draft>();
  // Receipt changes must not replace the draft object used to detect edits during a send.
  const receipts = new Map<string, Receipt>();
  const holds = new Map<string, { note: string; idle: boolean }>();
  const listeners = new Set<() => void>();
  const get = (key: string) => drafts.get(key) ?? EMPTY;
  const notify = () => {
    for (const changed of listeners) changed();
  };
  const put = (key: string, draft: Draft) => {
    if (draft.text || draft.busy || draft.error) drafts.set(key, draft);
    else drafts.delete(key);
    notify();
  };
  try {
    const kept = JSON.parse(storage().getItem(RELOAD_DRAFTS) ?? "null");
    storage().removeItem(RELOAD_DRAFTS);
    if (kept && typeof kept === "object") for (const [key, text] of Object.entries(kept)) if (typeof text === "string" && text) put(key, { text, busy: false });
  } catch {} // Storage may be disabled.

  return {
    get,
    held: (key: string) => holds.get(key)?.note,
    hold(key: string, note: string) {
      holds.set(key, { note, idle: false });
      notify();
    },
    // The ordinary sessions refresh sees the transition even when another conversation is open.
    observeHolds(sessions: readonly Pick<Session, "key" | "state">[]) {
      if (!holds.size) return;
      for (const { key, state } of sessions) {
        const hold = holds.get(key);
        if (!hold) continue;
        if (state !== "running") hold.idle = true;
        else if (hold.idle) {
          holds.delete(key);
          notify();
        }
      }
    },
    receipt: (key: string) => receipts.get(key),
    updateReceipt(key: string, previous: ReplyStatus, next: Receipt | null) {
      if (receipts.get(key) !== previous || (next && next.state !== "unknown" && next.id !== previous.id)) return;
      if (next) receipts.set(key, next);
      else receipts.delete(key);
      notify();
    },
    subscribe(changed: () => void) {
      listeners.add(changed);
      return () => void listeners.delete(changed);
    },
    edit(key: string, text: string) {
      put(key, { ...get(key), text });
    },
    async send(key: string, draft: Draft): Promise<string | null> {
      if (holds.has(key) || draft !== get(key) || draft.busy || !draft.text.trim()) return null;
      // Every edit replaces this object, even editing back to the very same words.
      const submitted = { text: draft.text, busy: true };
      put(key, submitted);
      let id: string;
      try {
        id = (await api.reply(key, draft.text))?.id;
        // The reply status route accepts only these ids.
        if (typeof id !== "string" || !/^[\w-]+$/.test(id)) throw new Error();
      } catch (error) {
        // Keep the warning with this session, even if its composer has unmounted.
        const message =
          error instanceof ApiWriteError ? error.message : "The last reply may have gone through. Check the conversation before sending it again.";
        put(key, { text: get(key).text, busy: false, error: message });
        return null;
      }
      receipts.set(key, { id, state: "waiting" });
      const now = get(key);
      put(key, { text: now === submitted ? "" : now.text, busy: false });
      return id;
    },
    // Only the update button requests this. Keep the original string-only format.
    keepForReload(): boolean {
      const words = [...drafts].filter(([, d]) => d.text).map(([key, d]) => [key, d.text]);
      try {
        if (words.length) storage().setItem(RELOAD_DRAFTS, JSON.stringify(Object.fromEntries(words)));
        else storage().removeItem(RELOAD_DRAFTS);
        return true;
      } catch {
        return !words.length;
      }
    },
  };
}
