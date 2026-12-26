import { useEffect, useState } from "react";

/** A button that copies `text`, saying "Copied" for 2 seconds. */
export function CopyButton({ text, label = "Copy", className = "copy-button" }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      className={className}
      aria-label={copied ? "Copied" : label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
        } catch {} // no clipboard access: the button stays as it was
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}
