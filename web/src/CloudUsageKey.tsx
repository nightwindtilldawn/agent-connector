// The private window for a key that only reads usage (app/api-setup.mjs). The
// key goes from this field to an encrypted file, and never to the workbench.
import { useRef, useState } from "react";
import type { UsageKeyAction, UsageKeyView } from "../../src/api-routes/provider-catalog.ts";
import { Actions, Button, CardHelp, Confirm, Dialog, Notice, TextField } from "./ui/index.ts";

export function CloudUsageKey({ initial, save }: { initial: UsageKeyView; save: (input: UsageKeyAction) => Promise<UsageKeyView | undefined> }) {
  const [view, show] = useState(initial);
  const [entered, fill] = useState(false);
  const [busy, work] = useState(false);
  const [message, notify] = useState<{ tone: "danger" | "success"; text: string }>();
  const field = useRef<HTMLInputElement | null>(null);
  const { source, revision, saved } = view;
  async function change(remove = false) {
    const key = field.current?.value.trim() ?? "";
    if (field.current) field.current.value = "";
    fill(false);
    work(true);
    try {
      const next = await save(remove ? { action: "remove", source, revision } : { action: "save", source, revision, key });
      if (!next || next.saved === remove) throw Error();
      show(next);
      notify({ tone: "success", text: remove ? "Key removed. Recorded usage stays." : "Key saved. Past runs appear in Usage within a few minutes." });
    } catch {
      notify({ tone: "danger", text: "The key wasn’t changed. Check that you pasted all of it, then reopen this window." });
    } finally {
      work(false);
    }
  }
  return (
    <main className="api-key-editor api-limit-overlay">
      <Dialog
        open
        title="Cursor cloud usage"
        stepEscape
        onClose={() => !busy && window.close()}
        footer={
          <Actions peers>
            <Button disabled={busy} onClick={() => window.close()}>
              Close
            </Button>
            <Button variant="primary" busy={busy} disabled={!entered && !busy} onClick={() => change()}>
              {saved ? "Replace key" : "Save key"}
            </Button>
          </Actions>
        }
      >
        <TextField
          label={saved ? "Replace API key" : "Cursor API key"}
          type="password"
          placeholder={saved ? "A key is saved" : "From grok.com/dashboard/api-keys"}
          disabled={busy}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          onChange={(e) => {
            field.current = e.currentTarget;
            fill(!!e.currentTarget.value.trim());
            notify(undefined);
          }}
        />
        <CardHelp>Used only to read your cloud agents’ token counts. Windows encrypts it. A Cursor key can also start paid runs, so don’t share it.</CardHelp>
        {saved && (
          <Actions>
            <Confirm
              label="Remove key"
              danger
              subject={revision}
              disabled={busy || entered}
              question="Remove this key from this computer?"
              onConfirm={() => change(true)}
            />
          </Actions>
        )}
        {message && <Notice tone={message.tone}>{message.text}</Notice>}
      </Dialog>
    </main>
  );
}
