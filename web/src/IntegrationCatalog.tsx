import { useRef, useState } from "react";
import { setupProviders as apiProviders } from "../../src/api-routes/provider-catalog.ts";
import { SettingsHeaderActions } from "./settingsParts.tsx";
import { AgentLogo } from "./AgentLogo.tsx";
import { sourceForIntegration } from "./usage-sources.ts";
import { apiLabel, ApiSetupLink } from "./ApiSetupLink.tsx";
import { moveIntegration } from "./integration-list.ts";
import { Actions, Button, CardHelp, Dialog, Notice, TextField, Segmented, PlusIcon, Badge } from "./ui/index.ts";

export type CatalogEntry = { id: string; title: string; short?: string; preview?: boolean; connection?: string };
const views = [
  ["available", "Available"],
  ["added", "Added"],
  ["preview", "Preview"],
] as const;
export function IntegrationCatalog({
  entries,
  order,
  change,
  dirty,
  error,
  visit,
}: {
  entries: CatalogEntry[];
  order: string[];
  change: (next: string[]) => boolean;
  dirty: () => boolean;
  error: string;
  visit: (id: string) => void;
}) {
  const searchBox = useRef<HTMLInputElement>(null);
  const [open, show] = useState(false);
  const [filter, search] = useState("");
  const [view, pick] = useState<(typeof views)[number][0]>("available");
  const [blocked, setBlocked] = useState(false);
  const added = order.map((id) => entries.find((e) => e.id === id) ?? { id, title: id });
  const items: CatalogEntry[] = view === "added" ? added : entries.filter((e) => !!e.preview === (view === "preview"));
  const standalone =
    view !== "available"
      ? []
      : apiProviders.filter((p) => !entries.some((e) => e.id === p.agent) && apiLabel(p).toLowerCase().includes(filter.trim().toLowerCase()));
  const results = items.filter((e) =>
    [
      e.title,
      e.id,
      e.connection ?? "",
      e.preview || (e.id === "claude" && !window.agentConnector?.openApiSetup) ? "preview" : "",
      ...apiProviders.filter((p) => p.agent === e.id).flatMap((p) => [apiLabel(p), p.name + " API"]),
    ]
      .join(" ")
      .toLowerCase()
      .includes(filter.trim().toLowerCase()),
  );
  return (
    <>
      <SettingsHeaderActions>
        <Button
          variant="primary"
          icon={<PlusIcon />}
          id="integration-catalog"
          data-return="integration-catalog"
          className="catalog-open"
          onClick={() => {
            search("");
            pick("available");
            setBlocked(false);
            show(true);
          }}
        >
          Add integration
        </Button>
      </SettingsHeaderActions>
      <Dialog
        initialFocus={searchBox}
        title="Integration catalog"
        stepEscape
        open={open}
        onClose={() => show(false)}
        footer={<Button onClick={() => show(false)}>Done</Button>}
      >
        <div
          className="ui-stack"
          data-return-to="integration-catalog"
          ref={(el) => {
            searchBox.current = el?.querySelector("input") ?? null;
          }}
        >
          <TextField type="search" label="Search integrations" value={filter} onChange={(e) => search(e.target.value)} />
          <Segmented peers label="Catalog filter" value={view} options={views} onChange={pick} />
          <CardHelp>
            {view === "added"
              ? "Order or hide shortcuts on this device. Sessions, permissions, billing and history stay unchanged."
              : view === "preview"
                ? "Preview shortcuts don’t enable live connections."
                : "Adding a shortcut doesn’t install software, sign you in or enable spending."}
          </CardHelp>
          {error && <Notice tone="danger">{error}</Notice>}
          {blocked && <Notice tone="warning">Save or discard your integration changes before hiding a shortcut.</Notice>}
          {!results.length && !standalone.length && <CardHelp>No matching integrations.</CardHelp>}
          {results.map(({ id, title, preview, connection }) => {
            const index = order.indexOf(id);
            const api = apiProviders.find((p) => p.agent === id);
            const known = entries.some((e) => e.id === id);
            return (
              <div className="catalog-line" key={id} data-integration={id}>
                <AgentLogo agent={sourceForIntegration(id)} size={22} />
                <div>
                  <strong>{title}</strong>
                  <small>
                    {!known ? "Unavailable" : (connection ?? (preview ? "Preview" : "Native client"))}
                    {api ? " · " + apiLabel(api) + " " + (window.agentConnector?.openApiSetup ? "setup" : "unavailable") : null}
                  </small>
                </div>
                <Actions>
                  {view !== "added" && index >= 0 ? (
                    <Badge>Added</Badge>
                  ) : index >= 0 ? (
                    <>
                      {!filter &&
                        ([-1, 1] as const).map((delta) => {
                          const direction = delta < 0 ? "up" : "down";
                          return (
                            <Button
                              size="sm"
                              key={delta}
                              aria-label={"Move " + title + " " + direction}
                              disabled={!order[index + delta]}
                              onClick={() => change(moveIntegration(order, id, delta))}
                            >
                              {delta < 0 ? "↑" : "↓"}
                            </Button>
                          );
                        })}
                      <Button
                        size="sm"
                        aria-label={"Hide " + title}
                        onClick={() => {
                          if (dirty()) {
                            setBlocked(true);
                            return;
                          }
                          if (change(order.filter((key) => key !== id))) searchBox.current?.focus();
                        }}
                      >
                        Hide
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      icon={<PlusIcon />}
                      aria-label={"Add " + title}
                      onClick={() => {
                        if (change([...order, id])) {
                          visit(id);
                          show(false);
                        }
                      }}
                    >
                      Add
                    </Button>
                  )}
                </Actions>
              </div>
            );
          })}
          {!!standalone.length && <strong>Separate API connections</strong>}
          {standalone.map((p) => (
            <ApiSetupLink key={p.id} agent={p.agent} onNavigate={() => show(false)} />
          ))}
        </div>
      </Dialog>
    </>
  );
}
