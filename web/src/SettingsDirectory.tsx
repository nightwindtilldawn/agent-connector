import { useLayoutEffect, useRef, useState } from "react";
import { Button, Dialog, EmptyState, NavRow, SearchIcon, SettingsGroup, TextField } from "./ui/index.ts";
import { usageShortcut, findSettings, settingsRoutes, settingsTarget, type SettingsSection } from "./settings-routes.ts";

// Browse over the current editor. Only an explicit choice asks Settings to run its normal leave guard.
export function SettingsDirectory({ choose, usage }: { usage?: () => void; choose: (page: SettingsSection, target?: string) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const results = useRef<HTMLDivElement>(null);
  const matches = findSettings(query);
  const report =
    usage && usageShortcut(query)
      ? () => {
          setOpen(false);
          usage();
        }
      : undefined;
  const count = matches.length + Number(!!report);
  useLayoutEffect(() => {
    if (open) results.current?.querySelector("input")?.focus();
  }, [open]);
  function select(id: SettingsSection) {
    setOpen(false);
    choose(id, settingsTarget(id, query));
  }
  return (
    <>
      <Button
        className="settings-browse"
        icon={<SearchIcon />}
        aria-haspopup="dialog"
        onClick={() => {
          setQuery("");
          setOpen(true);
        }}
      >
        Browse all
      </Button>
      <Dialog open={open} title="Browse settings" onClose={() => setOpen(false)} stepEscape>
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
              if (e.key === "Enter" && query.trim() && count === 1) {
                e.preventDefault();
                if (report) report();
                else select(matches[0].id);
              }
            }}
          />
          <span className="sr-only" role="status">
            {count} destinations
          </span>
          {Array.from(new Set(settingsRoutes.map((r) => r.group))).map((group) => {
            const rows = matches.filter((r) => r.group === group);
            return (
              rows.length > 0 && (
                <SettingsGroup id={"directory-" + group} title={group} key={group}>
                  {rows.map((r) => (
                    <NavRow key={r.id} label={r.title} summary={r.summary} onOpen={() => select(r.id)} />
                  ))}
                </SettingsGroup>
              )
            );
          })}
          {report && (
            <SettingsGroup id="directory-reports" title="Reports">
              <NavRow label="Usage" summary="Provider comparisons, allowances and budgets" onOpen={report} />
            </SettingsGroup>
          )}
          {!count && (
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
