import { useRef, useState } from "react";
import { apiProviders } from "../../src/api-routes/provider-catalog.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { ApiSetupLink } from "./ApiSetupLink.tsx";
import { moveIntegration } from "./integration-list.ts";
import { Actions, Button, CardHelp, Dialog, Notice, TextField } from "./ui/index.ts";

type Entry = { id: string; title: string; preview?: boolean };
export function IntegrationCatalog({
  entries,
  order,
  change,
  dirty,
  error,
  visit,
}: {
  entries: Entry[];
  order: string[];
  change: (next: string[]) => boolean;
  dirty: () => boolean;
  error: string;
  visit: (id: string) => void;
}) {
  const searchBox = useRef<HTMLInputElement>(null);
  const [open, show] = useState(false);
  const [filter, search] = useState("");
  const [blocked, setBlocked] = useState(false);
  const added = order.map((id) => entries.find((e) => e.id === id) ?? { id, title: id });
  const available = entries.filter((e) => !order.includes(e.id));
  const items: Entry[] = [...added, ...available];
  const standalone = apiProviders.filter(
    (p) => !entries.some((e) => e.id === p.agent) && (p.name + " API").toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const results = items.filter((e) =>
    [
      e.title,
      e.id,
      e.preview ? "preview" : e.id === "claude" ? "Anthropic API preview" : "",
      ...apiProviders.filter((p) => p.agent === e.id).map((p) => p.name + " API"),
    ]
      .join(" ")
      .toLowerCase()
      .includes(filter.trim().toLowerCase()),
  );
  return (
    <>
      <Button
        className="catalog-open"
        onClick={() => {
          search("");
          setBlocked(false);
          show(true);
        }}
      >
        + Add integration
      </Button>
      <Dialog
        initialFocus={searchBox}
        title="Integration catalog"
        open={open}
        onClose={() => show(false)}
        footer={<Button onClick={() => show(false)}>Done</Button>}
      >
        <div
          className="ui-stack"
          ref={(el) => {
            searchBox.current = el?.querySelector("input") ?? null;
          }}
        >
          <TextField type="search" label="Search integrations" value={filter} onChange={(e) => search(e.target.value)} />
          <CardHelp>Choose and order shortcuts on this device. Removing one keeps its sessions, permissions, billing and history.</CardHelp>
          {error && <Notice tone="danger">{error}</Notice>}
          {blocked && <Notice tone="warning">Save or discard your integration changes before removing a shortcut.</Notice>}
          {!results.length && !standalone.length && <CardHelp>No matching integrations.</CardHelp>}
          {results.map(({ id, title, preview }) => {
            const index = order.indexOf(id);
            const api = apiProviders.find((p) => p.agent === id);
            const known = entries.some((e) => e.id === id);
            return (
              <div className="catalog-line" key={id} data-integration={id}>
                <AgentLogo agent={id} size={22} />
                <div>
                  <strong>{title}</strong>
                  <small>
                    {!known
                      ? "Unavailable"
                      : preview
                        ? "Preview"
                        : api
                          ? api.name + " API · " + (window.agentConnector?.openApiSetup ? "Desktop setup" : "Unavailable")
                          : id === "claude"
                            ? "Claude Code · API preview"
                            : "Native client"}
                  </small>
                </div>
                <Actions>
                  {index >= 0 ? (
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
                        aria-label={"Remove " + title}
                        onClick={() => {
                          if (dirty()) {
                            setBlocked(true);
                            return;
                          }
                          change(order.filter((key) => key !== id));
                        }}
                      >
                        Remove
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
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
          {standalone.map((p) => (
            <ApiSetupLink key={p.id} agent={p.agent} />
          ))}
        </div>
      </Dialog>
    </>
  );
}
