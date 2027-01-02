import { useEffect, useState, useRef, useMemo, type ReactNode } from "react";
import type { MemoryQuery, MemoryScope, MemorySnapshot, ProjectMemoryGraph } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import {
  Actions,
  Button,
  Badge,
  BranchIcon,
  FolderIcon,
  CloseIcon,
  PinIcon,
  ListIcon,
  TeamIcon,
  InfoHelp,
  IconButton,
  ChevronLeftIcon,
  ChevronRightIcon,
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
import { Mark as HistoryMark } from "./SettingsLinks.tsx";
import { MemoryMap, Reasoning } from "./MemoryGraph.tsx";
import { ProjectGraph } from "./ProjectGraph.tsx";
import { networkOf, related } from "./memory-network.ts";
import "./memory-explorer.css";

const tabs = [
  ["map", "Memory map"],
  ["graph", "Universal graph"],
  ["reason", "Reasoning"],
  ["library", "Library"],
  ["history", "History"],
] as const;
type Tab = (typeof tabs)[number][0];
const sources = [
  ["shared", "Shared preview"],
  ["records", "Owner records"],
  ["observations", "Observations"],
] as const;
const scopeHelp = {
  records: "Latest saved wording. A correction does not automatically replace an earlier shared copy.",
  shared: "Only the exact records available through Shared Memory. Access still depends on each session’s permissions.",
  observations: "Unverified citations from agent tasks. A reference to an earlier revision can outlive a correction.",
};

type ViewQuery = MemoryQuery | { scope: "graph"; enrollment: string; selected?: never; before?: never };
type Result = { query: ViewQuery; page?: MemorySnapshot | ProjectMemoryGraph; at: number; checking?: boolean };
function useMemory(changes: EventTarget, query: ViewQuery) {
  const [result, update] = useState<Result>();
  const [events] = useState(() => new EventTarget());
  useEffect(() => {
    let timer: number | undefined;
    let generation = 0;
    const invalidate = () => {
      generation++;
    };
    // Unrelated changes queue the next read without invalidating this one.
    // An actual memory change must also fence off the in-flight response.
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
    const changed = () => {
      invalidate();
      schedule();
    };
    changes.addEventListener("change", schedule);
    changes.addEventListener("memory", changed);
    document.addEventListener("visibilitychange", changed);
    let focus = query.selected;
    events.addEventListener("invalidate", invalidate);
    const stop = watchQuery(
      events,
      async (signal) => {
        const started = generation,
          at = Date.now();
        try {
          const page =
            query.scope === "graph"
              ? await api.projectMemoryGraph(query.enrollment, signal)
              : await api.memoryViewer(focus ? { ...query, selected: focus } : query, signal);
          if (page.scope !== query.scope) throw new Error("Memory source changed");
          return { page, started, at };
        } catch (error) {
          if (started === generation) throw error;
          return { started, at };
        }
      },
      ({ page, started, at }) => {
        // Only publish a read that began after the last invalidation. The
        // coalescer schedules another read even for repeated identical replies.
        if (started !== generation || !page) {
          update((old) => (old?.page && !old.checking ? { ...old, checking: true } : old));
          return;
        }
        if (page.scope !== "shared" && page.scope !== "graph") focus ??= page.selected;
        // Keep the settled graph and drag positions across unchanged background reads.
        update((old) => ({
          query,
          page: page.scope === "graph" && old?.query === query && JSON.stringify(old.page) === JSON.stringify(page) ? old.page : page,
          at,
        }));
      },
      () => {
        update({ query, at: Date.now() });
      },
    );
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(timer);
      changes.removeEventListener("change", schedule);
      changes.removeEventListener("memory", changed);
      document.removeEventListener("visibilitychange", changed);
      events.removeEventListener("invalidate", invalidate);
      stop();
    };
  }, [changes, query, events]);
  // Keep the same rows mounted during a selection read so focus and scroll
  // survive. Never carry the previous detail, page or source into another.
  const sameList = result?.page && result.query.scope === query.scope && result.query.enrollment === query.enrollment && result.query.before === query.before;
  return {
    result: result?.query === query || sameList ? result : undefined,
    pending: result?.query !== query,
    refresh: () => {
      events.dispatchEvent(new Event("invalidate"));
      events.dispatchEvent(new Event("change"));
    },
  };
}

function RecordList({ rows, active, pick, rich }: { rich: boolean; rows: MemoryRow[]; active?: string; pick: (r: MemoryRow) => void }) {
  return (
    <div className="mx-list">
      {rows.map((r) => (
        <ListRow
          key={r.id}
          mark={<StatusDot tone={r.shared ? "info" : r.kind === "Observation" ? "warning" : "neutral"} />}
          label={brief(r.text, rich ? 175 : 45)}
          title={r.text}
          help={rich ? r.kind + " · " + stamp(r.at) : undefined}
          end={rich ? <ChevronRightIcon /> : undefined}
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
  graphTopic,
  row,
  links,
  tab,
  show,
  pick,
  shared,
  navigation,
  hasEarlierShare,
}: {
  graphTopic?: string;
  hasEarlierShare: boolean;
  navigation: ReactNode;
  row: MemoryRow;
  links: Link[];
  tab: Tab;
  show: (t: Tab) => void;
  pick: (r: MemoryRow) => void;
  shared: boolean;
}) {
  return (
    <aside className="mx-inspect ui-inspector" aria-label="Record inspector">
      <div className="mx-line">
        <strong className="mx-kicker">{graphTopic ? "Topic · " + graphTopic : "Inspector"}</strong>
        {navigation}
      </div>
      <Mark row={row} />
      {graphTopic && row.text.includes("\n") ? (
        <div className="mx-stack">
          <h3>{row.text.split("\n")[0]}</h3>
          <p className="mx-body">{row.text.slice(row.text.indexOf("\n") + 1)}</p>
        </div>
      ) : (
        <p className="mx-body">{row.text}</p>
      )}
      <span className="mx-meta">{stamp(row.at)}</span>
      {row.reason && (
        <div className="mx-panel">
          <strong>{row.kind === "Contribution" ? "Reported grounds" : "Correction reason · Owner only"}</strong>
          <p>{row.reason}</p>
        </div>
      )}
      {row.author && (
        <p className="mx-meta">
          Reported by <bdi>{row.author}</bdi>
        </p>
      )}
      {hasEarlierShare && !row.shared && <Notice tone="warning">A previous version of the owner record is still shared.</Notice>}
      {tab !== "graph" && (
        <Actions peers>
          {tab !== "map" && <Button onClick={() => show("map")}>Show on map</Button>}
          {tab !== "reason" && (
            <Button variant="primary" onClick={() => show("reason")}>
              Trace reasoning
            </Button>
          )}
          {!shared && tab === "map" && <Button onClick={() => show("history")}>History</Button>}
        </Actions>
      )}
      {links.some((l) => l.row) && (
        <div className="mx-stack">
          <strong>{tab === "graph" ? "Connections" : "Related revisions"}</strong>
          {links.map((l) =>
            l.row ? (
              <ListRow
                key={l.name + l.row.key}
                label={tab === "graph" && l.detail ? "Suggested · " + l.name : l.name}
                help={l.detail && tab === "graph" ? l.detail + " · " + brief(l.text) : brief(l.text)}
                onSelect={() => l.row && pick(l.row)}
              />
            ) : null,
          )}
        </div>
      )}
      {links.some((l) => l.citationId) && (
        <div className="mx-stack">
          <strong>Observations</strong>
          {links
            .filter((l) => l.citationId)
            .slice(0, 3)
            .map((l) => (
              <ListRow key={l.citationId} mark={<PinIcon />} label={brief(l.text)} help={l.detail} onSelect={() => show("reason")} />
            ))}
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

export default function MemoryExplorer({ changes, enrollment, root, close }: { close: () => void; changes: EventTarget; enrollment: string; root: string }) {
  const [query, setQuery] = useState<MemoryQuery>({ enrollment, scope: "shared" });
  const [tab, show] = useState<Tab>("map");
  const [term, search] = useState("");
  const [revision, inspect] = useState<string>();
  const [sharedKey, selectShared] = useState<string>();
  const universal = tab === "graph";
  const graphQuery = useMemo(() => ({ enrollment, scope: "graph" as const }), [enrollment]);
  const [topic, filterTopic] = useState("");
  const [focus, focusOn] = useState("");
  const [graphSelection, selectNode] = useState<{ key: string }>();
  const { result, refresh, pending } = useMemory(changes, universal ? graphQuery : query);
  const { scope } = query,
    shared = scope === "shared";
  const page = result?.page?.scope === "graph" ? undefined : result?.page;
  const graph = useMemo(() => (result?.page?.scope === "graph" ? networkOf(result.page) : undefined), [result?.page]);
  const rows = page ? memoryRows(page) : [];
  const versions = page && page.scope !== "shared" ? page.history.rows.map((r) => revisionRow(r, true)) : [];
  const selected = pending ? query.selected : page?.scope === "shared" ? sharedKey : page?.selected;
  const base = selected ? rows.find((r) => r.key === selected) : shared ? rows[0] : undefined;
  const row = !pending && base ? (revision ? versions.find((r) => r.id === revision) : base) : undefined;
  const links = page && row ? connections(page, row, versions) : [];
  const match = term.toLowerCase().trim();
  const topics = useMemo(() => [...new Set(graph?.nodes.map((n) => n.topic))].sort(), [graph]);
  const focused = graph?.nodes.find((n) => n.key === focus);
  const currentTopic = topics.includes(topic) ? topic : "";
  const matches = useMemo(() => {
    if (!graph) return [];
    if (focused) {
      const near = new Set(related(graph.edges, focused).map((l) => l.row));
      return [focused, ...graph.nodes.filter((n) => near.has(n))];
    }
    return graph.nodes.filter(
      (n) =>
        (!currentTopic || n.topic === currentTopic) &&
        (!match || [n.text, n.reason, n.author, n.kind, n.visibility, n.topic].some((v) => v?.toLowerCase().includes(match))),
    );
  }, [graph, focused, currentTopic, match]);
  function filter(name: string, key = "") {
    search("");
    filterTopic(name);
    focusOn(key);
  }
  const active = matches.find((r) => r.key === graphSelection?.key) ?? matches[0];
  function selectGraph(r: MemoryRow) {
    jump.current = "inspect";
    // Reselecting the same node should reveal its details again on a small screen.
    selectNode({ key: r.key });
  }
  const visible = rows.filter((r) => !match || [r.text, r.reason, r.author].some((value) => value?.toLowerCase().includes(match)));

  function reset(next: MemoryScope, before?: string) {
    inspect(undefined);
    selectShared(undefined);
    search("");
    setQuery({ enrollment, scope: next, ...(before ? { before } : {}) });
    if (next === "shared" && tab === "history") show("map");
  }
  function pick(r: MemoryRow) {
    jump.current = tab === "library" ? "inspect" : "work";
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
    jump.current = "inspect";
    inspect(r.id);
  }
  const project = root.split(/[\\/]/).filter(Boolean).at(-1) ?? root;
  const fields = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  const jump = useRef<"work" | "inspect" | null>(null);
  useEffect(() => {
    const target = jump.current;
    if (!target || (!page && !graph) || pending) return;
    jump.current = null;
    const panel = layout.current;
    if (panel && panel.clientWidth <= 720) panel.querySelector(target === "inspect" ? ".mx-inspect" : ".mx-work")?.scrollIntoView({ block: "start" });
  });
  useEffect(() => {
    const find = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        event.stopPropagation();
        const field = fields.current?.querySelector("input");
        field?.focus();
        field?.select();
      }
    };
    window.addEventListener("keydown", find, true);
    return () => window.removeEventListener("keydown", find, true);
  }, []);
  const pager = (page?.next || query.before) && (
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
  );
  const index = visible.findIndex((r) => r.id === base?.id);
  const list = visible.length ? (
    <RecordList rows={visible} active={base?.id} pick={pick} rich={tab === "library"} />
  ) : (
    <EmptyState>No matches on this page.</EmptyState>
  );
  const marks = { map: <BranchIcon />, graph: <TeamIcon />, reason: <PinIcon />, library: <ListIcon />, history: <HistoryMark name="reset" /> };
  const viewTitle = tabs.find(([id]) => tab === id)?.[1];
  return (
    <div className="mx-layout" ref={layout}>
      <header className="mx-toolbar">
        <div className="mx-brand">
          <HistoryMark name="brand" />
          Agent Connector
        </div>
        <div className="mx-breadcrumb">
          <bdi>{project}</bdi>
          <ChevronRightIcon />
          Memory
        </div>
        <div className="mx-search" ref={fields}>
          <TextField
            aria-label={universal ? "Search graph" : "Filter this page"}
            placeholder={universal ? "Search graph" : "Search this page"}
            type="search"
            maxLength={200}
            value={term}
            onChange={(e) => {
              focusOn("");
              search(e.target.value);
            }}
          />
        </div>
        <div
          className="mx-live"
          title={pending || result?.checking ? "Checking for updates…" : result?.page ? "Read at " + new Date(result.at).toLocaleTimeString() : undefined}
        >
          <StatusDot tone={result?.page ? "success" : "neutral"} />
          Read only
        </div>
        <RefreshButton label="Refresh memory" onClick={refresh} busy={pending || result?.checking} />
        <InfoHelp label="About the memory viewer">
          This desktop view refreshes automatically. Press Ctrl+K to search.{" "}
          {universal
            ? "Only you can see this combined graph. Scroll over a point to zoom. Drag the background or use Shift with arrow keys to pan. Fit graph shows all filtered records. Topics come from category headings or recurring words. Larger dots have more links. Solid lines show citations and versions. Dashed lines suggest connections from shared sources or words. A reported correction refers to an exact revision and digest. No link verifies a claim."
            : scopeHelp[scope]}
        </InfoHelp>
        <IconButton label="Close memory viewer" icon={<CloseIcon />} onClick={close} />
      </header>
      <div className="mx-grid">
        <aside className="mx-rail" aria-label="Browse records">
          <div className="mx-project" title={root}>
            <span>
              <FolderIcon />
            </span>
            <div>
              <strong>
                <bdi>{project}</bdi>
              </strong>
              <span className="mx-meta">Enrolled project</span>
            </div>
          </div>
          <nav className="mx-modes mx-nav" aria-label="Memory view">
            {tabs.map(([id, name]) =>
              shared && id === "history" ? null : (
                <ListRow
                  key={id}
                  label={name}
                  mark={marks[id]}
                  selected={tab === id}
                  onSelect={() => {
                    jump.current = null;
                    if (universal !== (id === "graph")) {
                      search("");
                      filterTopic("");
                      focusOn("");
                      selectNode(undefined);
                    }
                    show(id);
                  }}
                />
              ),
            )}
          </nav>
          {graph && matches.length > 0 && (
            <div className="mx-browse">
              <div className="mx-line">
                <span className="mx-kicker">All sources</span>
                <span className="mx-meta">{matches.length}</span>
              </div>
              <div className="mx-list">
                {matches.map((r) => (
                  <ListRow
                    key={r.key}
                    label={brief(r.text, 45)}
                    help={r.kind + " · " + r.visibility}
                    selected={r.key === active?.key}
                    onSelect={() => selectGraph(r)}
                  />
                ))}
              </div>
            </div>
          )}
          {tab !== "library" && !!page && rows.length > 0 && (
            <div className="mx-browse">
              <div className="mx-line">
                <span className="mx-kicker">Records</span>
                <span className="mx-meta">
                  {visible.length}
                  {page.next ? "+" : ""}
                </span>
              </div>
              {list}
              {pager}
            </div>
          )}
          <div className="mx-foot">
            <strong>Memory viewer</strong>
            <div className="mx-meta">
              {pending || result?.checking
                ? "Checking for updates…"
                : result?.page
                  ? "Read at " + new Date(result.at).toLocaleTimeString()
                  : result
                    ? "Unavailable"
                    : "Loading memory…"}
            </div>
            <span className="mx-meta">Read only · Auto refresh</span>
          </div>
        </aside>
        <div className="mx-heading">
          <div>
            <h2>{viewTitle}</h2>
            <span className="mx-meta">
              <StatusDot tone="info" />
              {universal ? "All sources" : sources.find(([id]) => scope === id)?.[1]}
              {base && (
                <>
                  {" "}
                  <ChevronRightIcon /> {brief(base.text, 37)}
                </>
              )}
            </span>
          </div>
          {universal ? (
            <Badge tone="info">Owner view · Includes private records</Badge>
          ) : (
            <div className="mx-modes mx-sources">
              <Segmented peers label="Record source" value={scope} options={sources} onChange={(s) => reset(s)} />
            </div>
          )}
        </div>
        {!result ? (
          <div className="mx-fallback">
            <Spinner label="Loading memory" />
          </div>
        ) : graph ? (
          !graph.nodes.length ? (
            <div className="mx-fallback">
              <EmptyState>No records in this enrolled project yet.</EmptyState>
            </div>
          ) : (
            <>
              <ProjectGraph
                topics={topics}
                topic={currentTopic}
                focused={focused}
                filter={filter}
                network={graph}
                rows={matches}
                active={active}
                select={selectGraph}
              />
              {active && (
                <Inspector
                  row={active}
                  graphTopic={active.topic}
                  links={related(graph.edges, active)}
                  tab="graph"
                  show={show}
                  pick={(r) => {
                    filter("");
                    selectGraph(r);
                  }}
                  shared={!!active.shared}
                  hasEarlierShare={!active.shared && graph.edges.some((e) => e.relation === "Earlier version of" && e.to === active)}
                  navigation={active.kind === "Observation" || active.kind === "Shared copy" ? <Badge>{active.visibility}</Badge> : undefined}
                />
              )}
            </>
          )
        ) : !page ? (
          <div className="mx-fallback">
            <Notice tone="danger" actions={<Button onClick={() => (universal ? refresh() : reset(scope))}>Return to latest</Button>}>
              Memory is unavailable. Check enrollment and try again.
            </Notice>
          </div>
        ) : !rows.length ? (
          <div className="mx-fallback">
            <EmptyState>
              {query.before
                ? "This page is empty."
                : scope === "observations"
                  ? "No task citations yet. Direct agent contributions appear in Shared preview."
                  : shared
                    ? "Nothing is shared yet. Open Universal graph to check the other sources."
                    : "No owner records yet. Check Observations or Shared preview for agent contributions."}
              {query.before && <Button onClick={() => reset(scope)}>Latest records</Button>}
            </EmptyState>
          </div>
        ) : (
          <>
            <section className={"mx-work mx-view-" + tab} aria-label="Memory content">
              {tab === "library" ? (
                <div className="mx-stack">
                  <div className="mx-line">
                    <span className="mx-kicker">{visible.length} on this page</span>
                    {pager}
                  </div>
                  <p className="mx-meta">{scopeHelp[scope]}</p>
                  {list}
                </div>
              ) : pending ? (
                <Spinner label="Loading selection" />
              ) : !row ? (
                <EmptyState action={base ? <Button onClick={() => inspect(undefined)}>Inspect latest</Button> : undefined}>
                  Selection changed or left this page. Select a record.
                </EmptyState>
              ) : tab === "map" ? (
                <MemoryMap
                  key={row.id}
                  rows={visible}
                  open={pick}
                  row={row}
                  links={links}
                  pick={pickRevision}
                  trace={() => {
                    jump.current = "work";
                    show("reason");
                  }}
                />
              ) : tab === "reason" ? (
                <Reasoning key={row.id} row={row} links={links} pick={pickRevision} />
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
              <Inspector
                row={row}
                links={links}
                tab={tab}
                show={(t) => {
                  jump.current = "work";
                  show(t);
                }}
                pick={pickRevision}
                hasEarlierShare={page.scope !== "shared" && page.hasEarlierShare}
                shared={shared}
                navigation={
                  <Actions>
                    <IconButton label="Previous record" icon={<ChevronLeftIcon />} disabled={index <= 0} onClick={() => pick(visible[index - 1])} />
                    <IconButton
                      label="Next record"
                      icon={<ChevronRightIcon />}
                      disabled={index < 0 || index + 1 >= visible.length}
                      onClick={() => pick(visible[index + 1])}
                    />
                  </Actions>
                }
              />
            ) : pending ? (
              <Spinner label="Loading inspector" />
            ) : (
              <EmptyState>Choose a record to inspect.</EmptyState>
            )}
          </>
        )}
      </div>
    </div>
  );
}
