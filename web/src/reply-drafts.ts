// One draft per conversation in this window. A send can finish while its
// composer is away, or after the owner has returned to the same session.
import { api, ApiWriteError } from "./api.ts";

const RELOAD_DRAFTS = "agent-connector.reload-drafts";
type Draft = Readonly<{ text: string; busy: boolean; error?: string }>;
const EMPTY: Draft = { text: "", busy: false };

export function replyDrafts(storage: () => Pick<Storage, "getItem" | "removeItem" | "setItem"> = () => sessionStorage) {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const get = (key: string) => drafts.get(key) ?? EMPTY;
  const put = (key: string, draft: Draft) => {
    if (draft.text || draft.busy || draft.error) drafts.set(key, draft);
    else drafts.delete(key);
    for (const changed of listeners) changed();
  };
  try {
    const kept = JSON.parse(storage().getItem(RELOAD_DRAFTS) ?? "null");
    storage().removeItem(RELOAD_DRAFTS);
    if (kept && typeof kept === "object") for (const [key, text] of Object.entries(kept)) if (typeof text === "string" && text) put(key, { text, busy: false });
  } catch {} // Storage may be disabled.

  return {
    get,
    subscribe(changed: () => void) {
      listeners.add(changed);
      return () => void listeners.delete(changed);
    },
    edit(key: string, text: string) {
      put(key, { ...get(key), text });
    },
    async send(key: string, draft: Draft): Promise<string | null> {
      if (draft !== get(key) || draft.busy || !draft.text.trim()) return null;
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
