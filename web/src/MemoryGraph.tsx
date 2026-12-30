import { useState } from "react";
import {
  Actions,
  Badge,
  BranchIcon,
  Button,
  ChevronLeftIcon,
  ChevronRightIcon,
  EmptyState,
  FolderIcon,
  IconButton,
  InfoIcon,
  ListIcon,
  MinusIcon,
  PinIcon,
  PlusIcon,
  Segmented,
  TeamIcon,
} from "./ui/index.ts";
import { brief, stamp, type MemoryRow, type Link } from "./memory-model.ts";

function nodeType(link: Link) {
  if (link.row?.shared || link.name === "Shared copy") return "shared";
  if (link.citationId || link.row?.kind === "Observation") return "observation";
  return link.row ? "record" : "context";
}
function SymbolFor({ link }: { link: Link }) {
  const kind = nodeType(link);
  return (
    <span className="mx-symbol">
      {kind === "shared" ? <TeamIcon /> : kind === "observation" ? <PinIcon /> : kind === "record" ? <ListIcon /> : <InfoIcon />}
    </span>
  );
}
function detail(link: Link) {
  if (link.row) return link.row.reason ?? stamp(link.row.at);
  return link.detail;
}
function verb(link: Link, overview: boolean) {
  if (overview) return "contains";
  if (link.citationId) return "cited by";
  if (link.name.startsWith("Revise")) return link.name.startsWith("Revises") ? "revises" : "revised by";
  if (link.row?.shared) return "linked to";
  if (link.row) return "cites";
  if (link.name === "Correction reason") return "explained by";
  return "context";
}
type Navigation = { row: MemoryRow; links: Link[]; pick: (r: MemoryRow) => void };
export function MemoryMap({ row, links, pick, trace, rows, open }: Navigation & { trace: () => void; rows: MemoryRow[]; open: (r: MemoryRow) => void }) {
  const [mode, setMode] = useState<"record" | "project">(links.length ? "record" : "project");
  const [offset, turn] = useState(0);
  const [zoom, scale] = useState(100);
  const overview = mode === "project";
  const all: Link[] = overview ? rows.map((r) => ({ name: r.kind, text: r.text, row: r })) : links;
  const start = offset >= all.length ? 0 : offset;
  const nodes = all.slice(start, start + 4);
  function choose(link: Link) {
    if (!link.row) return trace();
    if (!overview) return pick(link.row);
    setMode("record");
    turn(0);
    open(link.row);
  }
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
        <span className="mx-meta">
          {all.length} {overview ? "on this page" : all.length === 1 ? "connection" : "connections"}
        </span>
      </div>
      {nodes.length ? (
        <div className="mx-viewport">
          <div className="mx-plot" data-count={nodes.length} style={{ zoom: zoom / 100 }}>
            <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
              {nodes.map((link, i) => {
                const x = (100 * (i + 0.5)) / nodes.length;
                return (
                  <g key={link.citationId ?? link.row?.id ?? link.name} data-tone={nodeType(link)}>
                    <path vectorEffect="non-scaling-stroke" d={`M50 12 L${x} 45`} />
                    {detail(link) && <path vectorEffect="non-scaling-stroke" strokeDasharray="4 4" d={`M${x} 45 V80`} />}
                  </g>
                );
              })}
            </svg>
            <div className="mx-hub">
              <span className="mx-symbol">{overview ? <FolderIcon /> : <BranchIcon />}</span>
              <strong>{overview ? "Project" : row.kind}</strong>
              <span>{overview ? "Records on this page" : brief(row.text, 52)}</span>
            </div>
            {nodes.map((link, i) => (
              <div key={link.citationId ?? link.row?.id ?? link.name} data-tone={nodeType(link)} className="mx-limb">
                <span className="mx-verb" style={{ left: 25 + (50 * (i + 0.5)) / nodes.length + "%" }}>
                  {verb(link, overview)}
                </span>
                <div className="mx-leaf">
                  <Button wrap variant="quiet" onClick={() => choose(link)} title={link.text}>
                    <span className="mx-node">
                      <SymbolFor link={link} />
                      <strong>{link.name}</strong>
                      <span>{brief(link.text, 34)}</span>
                    </span>
                  </Button>
                </div>
                {detail(link) && (
                  <div className="mx-origin">
                    <span className="mx-symbol">
                      <InfoIcon />
                    </span>
                    <strong>
                      {link.row?.reason
                        ? link.row.kind === "Contribution"
                          ? "Reported grounds"
                          : "Correction reason"
                        : link.row
                          ? "Recorded"
                          : link.citationId
                            ? "Reporting task"
                            : "Reference"}
                    </strong>
                    <span>{brief(detail(link) ?? "", 36)}</span>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <EmptyState>{overview ? "No matching records on this page." : "No recorded links for this selection."}</EmptyState>
      )}
      <div className="mx-line mx-tools">
        {all.length > 4 ? (
          <Actions>
            <IconButton label="Previous map group" icon={<ChevronLeftIcon />} disabled={!start} onClick={() => turn(start - 4)} />
            <span className="mx-meta">
              {start + 1}–{start + nodes.length} of {all.length}
            </span>
            <IconButton label="Next map group" icon={<ChevronRightIcon />} disabled={start + 4 >= all.length} onClick={() => turn(start + 4)} />
          </Actions>
        ) : (
          <div className="mx-legend">
            {[
              ["record", "Record"],
              ["shared", "Shared"],
              ["observation", "Observation"],
              ["context", "Context"],
            ].map(([tone, label]) => (
              <span key={tone} data-tone={tone}>
                {label}
              </span>
            ))}
          </div>
        )}
        <Actions>
          <IconButton label="Zoom out" icon={<MinusIcon />} disabled={zoom <= 75} onClick={() => scale(zoom - 25)} />
          <Button variant="quiet" size="sm" onClick={() => scale(100)} aria-label={"Reset zoom, currently " + zoom + "%"}>
            {zoom}%
          </Button>
          <IconButton label="Zoom in" icon={<PlusIcon />} disabled={zoom >= 150} onClick={() => scale(zoom + 25)} />
        </Actions>
      </div>
    </div>
  );
}

export function Reasoning({ row, links, pick }: Navigation) {
  const [expanded, expand] = useState(true);
  return (
    <div className="mx-stack mx-reason">
      <div className="mx-line">
        <span className="mx-kicker">Recorded connections · {links.length}</span>
        {links.length > 0 && (
          <Button size="sm" onClick={() => expand(!expanded)}>
            {expanded ? "Hide details" : "Show details"}
          </Button>
        )}
      </div>
      <div className="mx-anchor mx-panel">
        <span className="mx-tag">
          <BranchIcon />
          {row.kind}
        </span>
        <strong>{row.text}</strong>
        <span className="mx-meta">{stamp(row.at)}</span>
      </div>
      {links.length ? (
        <div className="mx-links">
          {links.map((link) => (
            <div className="mx-link" key={link.citationId ?? link.name} data-tone={nodeType(link)}>
              <span className="mx-relation">{verb(link, false)}</span>
              <div className="mx-panel">
                <span className="mx-tag">
                  <SymbolFor link={link} />
                  {link.name}
                </span>
                <p>{link.text}</p>
                {expanded && detail(link) && <div className="mx-meta">{detail(link)}</div>}
                {link.citationId && <Badge tone="warning">Unverified</Badge>}
                {link.row && (
                  <Button size="sm" onClick={() => link.row && pick(link.row)}>
                    Inspect revision
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <EmptyState>No supporting context was recorded.</EmptyState>
      )}
      <p className="mx-meta">A citation records where text came from. It does not establish agreement or verification.</p>
    </div>
  );
}
