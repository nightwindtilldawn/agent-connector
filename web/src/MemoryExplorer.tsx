import { useEffect, useState } from "react";
import type { MemoryQuery, MemoryScope, MemorySnapshot } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import {
  Actions,
  Button,
  Badge,
  BranchIcon,
  FolderIcon,
  TeamIcon,
  PinIcon,
  ListIcon,
  InfoIcon,
  IconButton,
  ChevronLeftIcon,
  ChevronRightIcon,
  MinusIcon,
  PlusIcon,
  ListRow,
  EmptyState,
  Notice,
  RefreshButton,
  Segmented,
  Spinner,
  StatusDot,
  TextField,
  Disclosure,
} from "./ui/index.ts";
import { brief, connections, memoryRows, revisionRow, stamp, type MemoryRow, type Link } from "./memory-model.ts";
import "./memory-explorer.css";

const tabs = [
  ["map", "Memory map"],
  ["reason", "Reasoning"],
  ["library", "Library"],
  ["history", "History"],
] as const;
type Tab = (typeof tabs)[number][0];
const sources = [
  ["records", "Owner records"],
  ["observations", "Observations"],
  ["shared", "Shared preview"],
] as const;
const scopeHelp = {
  records: "Latest saved wording. A correction does not automatically replace an earlier shared copy.",
  shared: "Only the exact records available through Shared Memory. Access still depends on each session’s permissions.",
  observations: "Unverified citations from agent tasks. A reference to an earlier revision can outlive a correction.",
};

type Result = { query: MemoryQuery; page?: MemorySnapshot; at: number };
function useMemory(changes: EventTarget, query: MemoryQuery) {
  const [result, update] = useState<Result>();
  const [events] = useState(() => new EventTarget());
  useEffect(() => {
    let timer: number | undefined;
    const schedule = () => {
      if (document.hidden || timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        events.dispatchEvent(new Event("change"));
      }, 900);
    };
    // Coalesce engine traffic. Revalidate folder identity periodically even
    // when no ledger event arrives. No reads continue after closing.
    const interval = window.setInterval(schedule, 15000);
    changes.addEventListener("change", schedule);
    document.addEventListener("visibilitychange", schedule);
    let focus = query.selected;
    const stop = watchQuery(
      events,
      (signal) => api.memoryViewer(focus ? { ...query, selected: focus } : query, signal),
      (page) => {
        if (page.scope !== "shared") focus ??= page.selected;
        update({ query, page, at: Date.now() });
      },
      () => update({ query, at: Date.now() }),
    );
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(timer);
      changes.removeEventListener("change", schedule);
      document.removeEventListener("visibilitychange", schedule);
      stop();
    };
  }, [changes, query, events]);
  return { result: result?.query === query ? result : undefined, refresh: () => events.dispatchEvent(new Event("change")) };
}

function RecordList({ rows, active, pick }: { rows: MemoryRow[]; active?: string; pick: (r: MemoryRow) => void }) {
  return (
    <div className="mx-list">
      {rows.map((r) => (
        <ListRow
          key={r.id}
          mark={<StatusDot tone={r.shared ? "info" : r.kind === "Observation" ? "warning" : "neutral"} />}
          label={brief(r.text, 85)}
          help={r.kind + " · " + stamp(r.at)}
          selected={active === r.id}
          onSelect={() => pick(r)}
        />
      ))}
    </div>
  );
}

function Mark({ row }: { row: MemoryRow }) {
  return (
    <Actions>
      <Badge tone="info">{row.kind}</Badge>
      {row.status && <Badge>{row.status}</Badge>}
      {row.shared && row.kind !== "Shared copy" && <Badge tone="success">Shared</Badge>}
      {row.shared === false && <Badge>{row.collection ? "In task collection" : "Not shared with sessions"}</Badge>}
      {row.collection && row.shared && <Badge>In task collection</Badge>}
      {["Observation", "Contribution", "Shared copy"].includes(row.kind) && <Badge tone="warning">Unverified</Badge>}
    </Actions>
  );
}

function MemoryMap({
  row,
  links,
  pick,
  trace,
  rows,
  open,
}: {
  row: MemoryRow;
  links: Link[];
  pick: (r: MemoryRow) => void;
  trace: () => void;
  rows: MemoryRow[];
  open: (r: MemoryRow) => void;
}) {
  const [mode, setMode] = useState<"record" | "project">("record");
  const [offset, turn] = useState(0);
  const [zoom, scale] = useState(100);
  const overview = mode === "project";
  const all: Link[] = overview ? rows.map((r) => ({ name: r.kind, text: r.text, row: r })) : links;
  const start = offset >= all.length ? 0 : offset;
  const nodes = all.slice(start, start + 4);
  return (
    <div className="mx-map">
      <div className="mx-line">
        <Segmented
          size="sm"
          label="Map scope"
          options={[
            ["record", "Linked records"],
            ["project", "Project"],
          ]}
          value={mode}
          onChange={(next) => {
            turn(0);
            setMode(next);
          }}
        />
        <span>
          {all.length} {overview ? (all.length === 1 ? "record" : "records") : all.length === 1 ? "connection" : "connections"}
        </span>
      </div>
      <div className="mx-viewport">
        <div className="mx-canvas" data-size={nodes.length} style={{ zoom: zoom / 100 }}>
          <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
            {nodes.map((node, i) => {
              const x = nodes.length === 1 ? 50 : i % 2 ? 75 : 25;
              const y = i < 2 ? 17 : 83;
              return <path key={node.citationId ?? node.row?.id ?? node.name} vectorEffect="non-scaling-stroke" d={`M 50 50 L ${x} ${y}`} />;
            })}
          </svg>
          <div className="mx-hub">
            <span className="mx-symbol">{overview ? <FolderIcon /> : <BranchIcon />}</span>
            <strong>{overview ? "Project" : row.kind}</strong>
            <span>{overview ? "Records on this page" : brief(row.text, 46)}</span>
          </div>
          {nodes.map((link) => (
            <div
              className="mx-leaf"
              key={link.citationId ?? link.row?.id ?? link.name}
              data-tone={link.row?.shared ? "shared" : link.citationId || link.row?.kind === "Observation" ? "citation" : "record"}
            >
              <Button
                wrap
                variant="quiet"
                onClick={() => {
                  if (!link.row) return trace();
                  if (!overview) return pick(link.row);
                  setMode("record");
                  turn(0);
                  open(link.row);
                }}
              >
                <span className="mx-node">
                  <span className="mx-symbol">{link.row?.shared ? <TeamIcon /> : link.citationId ? <PinIcon /> : link.row ? <ListIcon /> : <InfoIcon />}</span>
                  <strong>{link.name}</strong>
                  <span>{brief(link.text, 42)}</span>
                </span>
              </Button>
            </div>
          ))}
        </div>
      </div>
      {!nodes.length ? (
        <EmptyState>{overview ? "No matching records on this page." : "No recorded links for this selection."}</EmptyState>
      ) : (
        <div className="mx-line">
          {all.length > 4 ? (
            <Actions>
              <IconButton label="Previous map group" icon={<ChevronLeftIcon />} disabled={!start} onClick={() => turn(start - 4)} />
              <span>
                {start + 1}–{start + nodes.length} of {all.length}
              </span>
              <IconButton label="Next map group" icon={<ChevronRightIcon />} disabled={start + 4 >= all.length} onClick={() => turn(start + 4)} />
            </Actions>
          ) : (
            <span>{overview ? "Open a record to explore it." : "Select a link to inspect it."}</span>
          )}
          <Actions>
            <IconButton label="Zoom out" icon={<MinusIcon />} disabled={zoom <= 75} onClick={() => scale(zoom - 25)} />
            <Button variant="quiet" size="sm" onClick={() => scale(100)} aria-label={"Reset zoom, currently " + zoom + "%"}>
              {zoom}%
            </Button>
            <IconButton label="Zoom in" icon={<PlusIcon />} disabled={zoom >= 150} onClick={() => scale(zoom + 25)} />
          </Actions>
        </div>
      )}
    </div>
  );
}

function Reasoning({ row, links, pick }: { row: MemoryRow; links: Link[]; pick: (r: MemoryRow) => void }) {
  return (
    <div className="mx-stack">
      <h3>Reasoning</h3>
      <div className="mx-panel">
        <Mark row={row} />
        <p>{row.text}</p>
      </div>
      {links.length === 0 ? (
        <EmptyState>No supporting context was recorded.</EmptyState>
      ) : (
        <>
          <div className="mx-line">
            Recorded connections <Badge>{links.length}</Badge>
          </div>
          {links.map((link) => (
            <div key={link.citationId ?? link.name} className="mx-panel">
              <strong>{link.name}</strong>
              <p>{link.text}</p>
              {link.detail && <span className="mx-meta">{link.detail}</span>}
              {link.row && (
                <Button size="sm" onClick={() => link.row && pick(link.row)}>
                  Inspect revision
                </Button>
              )}
            </div>
          ))}
        </>
      )}
      <p className="mx-meta">A citation records where text came from. It does not establish agreement or verification.</p>
    </div>
  );
}

function History({
  rows,
  row,
  pick,
  more,
  older,
  onPage,
}: {
  rows: MemoryRow[];
  row: MemoryRow;
  pick: (r: MemoryRow) => void;
  more?: string | null;
  older?: string;
  onPage: (cursor?: string) => void;
}) {
  const [compare, setCompare] = useState(false);
  const first = rows[0],
    second = rows.find((r) => r.id !== first?.id && r.shared) ?? rows[1];
  return (
    <div className="mx-stack">
      <div className="mx-line">
        <h3>Revision history</h3>
        {second && (
          <Button size="sm" onClick={() => setCompare(!compare)}>
            {compare ? "Timeline" : "Compare revisions"}
          </Button>
        )}
      </div>
      {second && compare ? (
        <div className="mx-comparison">
          {[first, second].map((r) => (
            <div className="mx-panel" key={r.id}>
              <strong>{r === first ? (older ? "Newer on page" : "Current") : r.shared ? "Shared copy" : "Previous"}</strong>
              <span className="mx-meta">{stamp(r.at)}</span>
              <p>{r.text}</p>
              {r.reason && <p>Correction reason · {r.reason}</p>}
              <Button size="sm" onClick={() => pick(r)}>
                Inspect revision
              </Button>
            </div>
          ))}
        </div>
      ) : rows.length ? (
        <div className="mx-timeline">
          {rows.map((r, i) => (
            <div key={r.id} className="mx-event">
              <div className="mx-line">
                <span>{stamp(r.at)}</span>
                <Actions>
                  {!older && i === 0 && <Badge tone="info">Current</Badge>}
                  {r.shared && <Badge tone="success">Shared copy</Badge>}
                </Actions>
              </div>
              <ListRow
                label={r.text}
                help={r.reason ? "Correction reason · " + r.reason : "Original submission"}
                selected={row.id === r.id}
                onSelect={() => pick(r)}
              />
            </div>
          ))}
        </div>
      ) : (
        <EmptyState>No accessible revision history for this item.</EmptyState>
      )}
      <Actions>
        {older && <Button onClick={() => onPage()}>Latest revisions</Button>}
        {more && <Button onClick={() => onPage(more)}>Older revisions</Button>}
      </Actions>
    </div>
  );
}
function Inspector({
  row,
  links,
  tab,
  show,
  pick,
  shared,
}: {
  row: MemoryRow;
  links: Link[];
  tab: Tab;
  show: (t: Tab) => void;
  pick: (r: MemoryRow) => void;
  shared: boolean;
}) {
  return (
    <aside className="mx-inspect ui-inspector" aria-label="Record inspector">
      <h3>Inspector</h3>
      <Mark row={row} />
      <span className="mx-meta">{stamp(row.at)}</span>
      <p className="mx-body">{row.text}</p>
      {row.reason && (
        <div className="mx-panel">
          <strong>{row.kind === "Contribution" ? "Reported grounds" : "Correction reason"}</strong>
          <p>{row.reason}</p>
        </div>
      )}
      {row.author && (
        <p className="mx-meta">
          Reported by <bdi>{row.author}</bdi>
        </p>
      )}
      {row.kind === "Owner record" && !row.shared && links.some((l) => l.row?.shared) && <Notice tone="warning">An earlier revision is still shared.</Notice>}
      <Actions peers>
        {tab !== "map" && <Button onClick={() => show("map")}>Show on map</Button>}
        {tab !== "reason" && (
          <Button variant="primary" onClick={() => show("reason")}>
            Trace reasoning
          </Button>
        )}
        {!shared && tab === "map" && <Button onClick={() => show("history")}>History</Button>}
      </Actions>
      {links.some((l) => l.row) && (
        <div className="mx-stack">
          <strong>Related revisions</strong>
          {links.map((l) => (l.row ? <ListRow key={l.name} label={l.name} help={brief(l.text)} onSelect={() => l.row && pick(l.row)} /> : null))}
        </div>
      )}
      <Disclosure summary="Record information">
        <p className="mx-meta">
          Record ID · <bdi>{row.id}</bdi>
        </p>
        {row.citation && (
          <p className="mx-meta">
            Cited revision · <bdi>{row.citation}</bdi>
          </p>
        )}
      </Disclosure>
    </aside>
  );
}

export default function MemoryExplorer({ changes, enrollment, root }: { changes: EventTarget; enrollment: string; root: string }) {
  const [query, setQuery] = useState<MemoryQuery>({ enrollment, scope: "records" });
  const [tab, show] = useState<Tab>("map");
  const [term, search] = useState("");
  const [revision, inspect] = useState<string>();
  const [sharedKey, selectShared] = useState<string>();
  const { result, refresh } = useMemory(changes, query);
  const { scope } = query,
    shared = scope === "shared";
  const page = result?.page;
  const rows = page ? memoryRows(page) : [];
  const versions = page && page.scope !== "shared" ? page.history.rows.map((r) => revisionRow(r, true)) : [];
  const selected = page?.scope === "shared" ? sharedKey : page?.selected;
  const base = selected ? rows.find((r) => r.key === selected) : shared ? rows[0] : undefined;
  const row = base && (revision ? versions.find((r) => r.id === revision) : base);
  const links = page && row ? connections(page, row, versions) : [];
  const match = term.toLowerCase().trim();
  const visible = rows.filter((r) => !match || [r.text, r.reason, r.author].some((value) => value?.toLowerCase().includes(match)));

  function reset(next: MemoryScope, before?: string) {
    inspect(undefined);
    selectShared(undefined);
    search("");
    setQuery({ enrollment, scope: next, ...(before ? { before } : {}) });
    if (next === "shared" && tab === "history") show("map");
  }
  function pick(r: MemoryRow) {
    inspect(undefined);
    if (shared) selectShared(r.key);
    else if (selected !== r.key || query.older) setQuery({ enrollment, scope, selected: r.key, ...(query.before ? { before: query.before } : {}) });
  }
  function onPage(cursor?: string) {
    if (!base) return;
    inspect(undefined);
    setQuery({ enrollment, scope, selected: base.key, ...(query.before ? { before: query.before } : {}), ...(cursor ? { older: cursor } : {}) });
  }
  function pickRevision(r: MemoryRow) {
    inspect(r.id);
  }
  const filtered = (
    <>
      <TextField
        aria-label="Filter this page"
        placeholder="Filter this page"
        type="search"
        maxLength={200}
        value={term}
        onChange={(e) => search(e.target.value)}
      />
      {visible.length ? <RecordList rows={visible} active={base?.id} pick={pick} /> : <EmptyState>No matches on this page.</EmptyState>}
      {(page?.next || query.before) && (
        <Actions>
          {query.before && (
            <Button size="sm" onClick={() => reset(scope)}>
              Latest
            </Button>
          )}
          {page?.next && (
            <Button size="sm" onClick={() => reset(scope, page.next ?? undefined)}>
              Older records
            </Button>
          )}
        </Actions>
      )}
    </>
  );
  return (
    <div className="mx-layout">
      <div className="mx-toolbar">
        <div className="mx-project">
          <strong>
            <bdi>{root}</bdi>
          </strong>
          <div className="mx-meta">{result?.page ? "Updated " + new Date(result.at).toLocaleTimeString() : result ? "Unavailable" : "Loading memory…"}</div>
        </div>
        <Actions>
          <Badge>Read only</Badge>
          <RefreshButton label="Refresh memory" onClick={refresh} busy={!result} />
        </Actions>
      </div>
      <div className="mx-modes">
        <Segmented peers label="Memory view" value={tab} options={shared ? tabs.filter(([t]) => t !== "history") : tabs} onChange={show} />
        <Segmented peers label="Record source" value={scope} options={sources} onChange={(s) => reset(s)} />
      </div>
      <p className="mx-meta">{scopeHelp[scope]}</p>
      {!result ? (
        <Spinner label="Loading memory" />
      ) : !page ? (
        <Notice tone="danger" actions={<Button onClick={() => reset(scope)}>Return to latest</Button>}>
          Memory is unavailable. Check enrollment and try again.
        </Notice>
      ) : !rows.length ? (
        <EmptyState>
          {query.before
            ? "This page is empty."
            : scope === "observations"
              ? "No observations for this enrollment."
              : shared
                ? "No records are shared with sessions."
                : "No owner records yet. Check Observations or Shared preview for agent contributions."}
          {query.before && <Button onClick={() => reset(scope)}>Latest records</Button>}
        </EmptyState>
      ) : (
        <div className={tab === "library" ? "mx-grid mx-library" : "mx-grid"}>
          {tab !== "library" && (
            <aside className="mx-rail" aria-label="Browse records">
              <div className="mx-line">
                <h3>Records</h3>
                <Badge>
                  {rows.length}
                  {page.next ? "+" : ""}
                </Badge>
              </div>
              {filtered}
            </aside>
          )}
          <section className="mx-work" aria-label="Memory content">
            {tab === "library" ? (
              <div className="mx-stack">
                <h3>Library</h3>
                {filtered}
              </div>
            ) : !row ? (
              <EmptyState action={base ? <Button onClick={() => inspect(undefined)}>Inspect latest</Button> : undefined}>
                Selection changed or left this page. Select a record.
              </EmptyState>
            ) : tab === "map" ? (
              <MemoryMap key={row.id} rows={visible} open={pick} row={row} links={links} pick={pickRevision} trace={() => show("reason")} />
            ) : tab === "reason" ? (
              <Reasoning row={row} links={links} pick={pickRevision} />
            ) : (
              page.scope !== "shared" && (
                <History key={base?.key} row={row} rows={versions} pick={pickRevision} more={page.history.next} older={query.older} onPage={onPage} />
              )
            )}
            {page.scope === "records" && page.citations.next && (
              <p className="mx-meta">Only the latest 50 citations for this record are shown. Browse Observations for more.</p>
            )}
            {page.scope !== "shared" && tab !== "history" && (page.history.next || query.older) && (
              <Button variant="quiet" onClick={() => show("history")}>
                See other revision pages
              </Button>
            )}
          </section>
          {row ? (
            <Inspector row={row} links={links} tab={tab} show={show} pick={pickRevision} shared={shared} />
          ) : (
            <EmptyState>Choose a record to inspect.</EmptyState>
          )}
        </div>
      )}
    </div>
  );
}
