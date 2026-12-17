// A value to copy (a path, a command): its label, the value on one line (all of it in the tooltip), and Copy.
import { useEffect, useState } from "react";
import { Button } from "./Button.tsx";

export function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="ui-copy-field">
      <span className="ui-copy-field-label">{label}</span>
      <code title={value}>{value}</code>
      <Button
        size="sm"
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
          } catch {} // no clipboard access: the button stays as it was
        }}
      >
        {copied ? "Copied" : "Copy"}
      </Button>
      <span className="ui-visually-hidden" role="status">
        {copied ? `${label} copied` : ""}
      </span>
    </div>
  );
}
