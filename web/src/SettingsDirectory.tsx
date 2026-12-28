import { providers } from "./SettingsLinks.tsx";
import { useLayoutEffect, useRef, useState } from "react";
import { Button, Dialog, EmptyState, NavRow, SearchIcon, SettingsGroup, TextField } from "./ui/index.ts";
import { usageShortcut, findSettings, settingsRoutes, settingsTarget, type SettingsSection } from "./settings-routes.ts";

// Browse over the current editor. Only an explicit choice asks Settings to run its normal leave guard.
export function SettingsDirectory({ choose, suspended }: { suspended?: boolean; choose: (page: SettingsSection, target?: string, provider?: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const results = useRef<HTMLDivElement>(null);
  const words = query.toLowerCase().trim().split(/\s+/);
  const scoped = [...providers, ["claude-agent", "Claude Agent"]]
    .reverse()
    .find(([id, name]) => words.includes(id) || query.toLowerCase().includes(name.toLowerCase()) || (id === "codex" && words.includes("openai")));
  const terms = scoped ? words.filter((word) => ![...scoped[1].toLowerCase().split(" "), scoped[0], "openai"].includes(word)).join(" ") : query;
  const report = usageShortcut(terms || query);
  const matches = (report ? settingsRoutes.filter((r) => r.id === "usage") : findSettings(terms || query)).filter((r) => !suspended || r.id !== "usage");
  const clients = providers.filter(([, name]) => name.toLowerCase().includes(query.trim().toLowerCase()));
  function pickProvider(id: string) {
    setOpen(false);
    choose("agents", undefined, id);
  }
  useLayoutEffect(() => {
    if (open) results.current?.querySelector("input")?.focus();
  }, [open]);
  function select(id: SettingsSection) {
    setOpen(false);
    choose(id, id === "billing" && scoped ? "budget-" + scoped[0] : settingsTarget(id, terms), scoped?.[0] ?? (id === "usage" ? "all" : undefined));
  }
  return (
    <>
      <Button
        className="settings-browse"
        aria-label="Search settings and pages"
        icon={<SearchIcon />}
        aria-haspopup="dialog"
        onClick={() => {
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
              if (e.nativeEvent.isComposing) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                results.current?.querySelector<HTMLButtonElement>(".ui-nav-row")?.focus();
              }
              if (e.key === "Enter" && query.trim() && (matches.length || clients.length)) {
                e.preventDefault();
                if (clients.length === 1) pickProvider(clients[0][0]);
                else if (matches.length) select(matches[0].id);
                else pickProvider(clients[0][0]);
              }
            }}
          />
          <span className="sr-only" role="status">
            {matches.length + clients.length} destinations
          </span>
          {Array.from(new Set(settingsRoutes.map((r) => r.group))).map((group) => {
            const rows = matches.filter((r) => r.group === group);
            return (
              rows.length > 0 && (
                <SettingsGroup id={"directory-" + group} title={group} key={group}>
                  {rows.map((r) => (
                    <NavRow key={r.id} label={scoped && terms ? scoped[1] + " · " + r.title : r.title} summary={r.summary} onOpen={() => select(r.id)} />
                  ))}
                </SettingsGroup>
              )
            );
          })}
          {clients.map(([id, name]) => (
            <NavRow key={id} label={name} summary="Integrations" onOpen={() => pickProvider(id)} />
          ))}
          {!matches.length && !clients.length && (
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
