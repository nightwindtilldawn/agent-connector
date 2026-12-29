import { useLayoutEffect, useRef, useState } from "react";
import { Button, Dialog, EmptyState, NavRow, SearchIcon, SettingsGroup, TextField } from "./ui/index.ts";
import type { SettingsSection } from "./settings-routes.ts";
import { searchSettings, type SearchResult } from "./settings-search.ts";

// Browse over the current editor. Only an explicit choice asks Settings to run its normal leave guard.
export function SettingsDirectory({
  choose,
  suspended,
}: {
  suspended?: boolean;
  choose: (page: SettingsSection, target?: string, provider?: string, origin?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const origin = useRef<string | undefined>(undefined);
  const results = useRef<HTMLDivElement>(null);
  const matches = open ? searchSettings(query, suspended) : [];
  useLayoutEffect(() => {
    const root = results.current;
    if (!open || !root) return;
    const input = root.querySelector("input");
    input?.focus();
    function move(e: KeyboardEvent) {
      if (!root || e.isComposing || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (!["ArrowDown", "ArrowUp"].includes(e.key)) return;
      const items = Array.from(root.querySelectorAll<HTMLElement>("input,.ui-nav-row"));
      if (!(e.target instanceof HTMLElement)) return;
      const index = items.indexOf(e.target);
      if (index < 0 || items.length < 2) return;
      e.preventDefault();
      items[(index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
    }
    root.addEventListener("keydown", move);
    return () => root.removeEventListener("keydown", move);
  }, [open]);
  function select({ id, target, provider }: SearchResult) {
    setOpen(false);
    choose(id, target, provider, origin.current);
  }
  return (
    <>
      <Button
        className="settings-browse"
        aria-label="Search settings and pages"
        icon={<SearchIcon />}
        aria-haspopup="dialog"
        onClick={() => {
          // Ctrl+K may start inside either style. Preserve a stable row address
          // even when the destination remounts the notification editor.
          origin.current = document.activeElement?.closest(".notification-settings .ui-row")?.querySelector("[id^=set-]")?.id;
          setQuery("");
          setOpen(true);
        }}
      >
        <span>Search settings and pages</span>
        <kbd>Ctrl K</kbd>
      </Button>
      <Dialog open={open} title="Search" onClose={() => setOpen(false)} stepEscape>
        <div ref={results} className="settings-directory">
          <TextField
            type="search"
            label="Find a setting"
            value={query}
            autoComplete="off"
            placeholder="Try theme, hooks or budgets"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && query.trim() && matches.length) {
                e.preventDefault();
                if (!e.repeat) select(matches[0]);
              }
            }}
          />
          <span className="sr-only" role="status">
            {matches.length} {matches.length === 1 ? "destination" : "destinations"}
          </span>
          {Array.from(new Set(matches.map((r) => r.group))).map((group) => {
            const rows = matches.filter((r) => r.group === group);
            return (
              rows.length > 0 && (
                <SettingsGroup framed id={"directory-" + group} title={group} key={group}>
                  {rows.map((r) => (
                    <NavRow key={[r.id, r.target, r.provider].join("/")} label={r.title} summary={r.summary} onOpen={() => select(r)} />
                  ))}
                </SettingsGroup>
              )
            );
          })}
          {!matches.length && (
            <EmptyState
              action={
                <Button
                  onClick={() => {
                    setQuery("");
                    results.current?.querySelector("input")?.focus();
                  }}
                >
                  Clear search
                </Button>
              }
            >
              No matching settings.
            </EmptyState>
          )}
        </div>
      </Dialog>
    </>
  );
}
