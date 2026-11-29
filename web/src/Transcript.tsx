// The conversation as one transcript: the user's words as compact blocks, the
// assistant's as Markdown, and the work in between as activity groups — runs
// of tool calls summed up in a line ("Ran 3 commands, edited 2 files"),
// closed once done and open while the agent works, each call a short row that
// opens to its input and output. Each turn that changed files ends with what
// it changed. Labels and icons come from toolView (one way for every agent);
// counts only from diffs.ts (exact ones). Raw logs mode shows each call on its
// own, under its own name, open.
import type { ReactNode } from "react";
import type { ConversationItem, MeasuredFile, TurnChanges } from "./api.ts";
import { countText, editDiff, type DiffLine, type EditDiff } from "./diffs.ts";
import { Markdown } from "./markdown.tsx";
import { baseName, failed, summarize, viewTool, type Category, type ToolView } from "./toolView.ts";
import type { DisplayMode } from "./viewPrefs.ts";

// ---- The model ----

export interface Step {
  item: ConversationItem;
  result?: ConversationItem;
  view: ToolView;
  failed: boolean;
  /** The agent is still on it: the last call, with no output yet, while the session works. */
  pending: boolean;
}
interface FileChange {
  path: string;
  steps: Step[];
  diffs: EditDiff[];
}
type Node =
  | { kind: "user"; item: ConversationItem }
  | { kind: "text"; item: ConversationItem }
  | { kind: "activity"; id: string; steps: Step[]; ongoing: boolean }
  | { kind: "output"; item: ConversationItem }
  | { kind: "changes"; id: string; files: FileChange[] }
  | { kind: "measured"; id: string; turn: TurnChanges };

/**
 * The transcript's nodes. Within a run of tool calls, outputs join the calls
 * they follow, in order (agents may log several calls before their outputs).
 */
export function nodesOf(items: ConversationItem[], live: boolean, mode: DisplayMode, measured: TurnChanges[] = []): Node[] {
  const out: Node[] = [];
  /** When the current turn began (your message), and which measured turns are placed already. */
  let turnStart = -Infinity;
  const placed = new Set<TurnChanges>();
  let run: Step[] = [];
  let turnEdits: Step[] = [];
  let lastPaired: Step | undefined;
  const flushRun = () => {
    if (!run.length) return;
    if (mode === "raw") for (const s of run) out.push({ kind: "activity", id: `a:${s.item.id}`, steps: [s], ongoing: false });
    else out.push({ kind: "activity", id: `a:${run[0].item.id}`, steps: run, ongoing: false });
    run = [];
  };
  /** Ends a turn at `until` (the next message's time): its measured changes, else what its edit calls show. */
  const flushTurn = (until = Infinity) => {
    flushRun();
    const mine = measured.filter((m) => !placed.has(m) && m.turnAt >= turnStart - 15_000 && m.turnAt < until - 1000);
    for (const m of mine) {
      placed.add(m);
      if (m.files.length) out.push({ kind: "measured", id: `m:${m.turnAt}`, turn: m });
    }
    if (mine.length) {
      turnEdits = [];
      return;
    }
    if (mode !== "raw" && turnEdits.length) {
      const byFile = new Map<string, FileChange>();
      for (const s of turnEdits) {
        const path = s.view.path!;
        const key = path.toLowerCase();
        const f = byFile.get(key) ?? { path, steps: [], diffs: [] };
        f.steps.push(s);
        f.diffs.push(editDiff(s.item.tool!.name, s.item.tool!.input));
        byFile.set(key, f);
      }
      const files = [...byFile.values()];
      // A lone edit is already its own row.
      if (turnEdits.length >= 2) out.push({ kind: "changes", id: `c:${turnEdits[0].item.id}`, files });
    }
    turnEdits = [];
  };
  for (let at = 0; at < items.length; at++) {
    const it = items[at];
    const prevWasResult = items[at - 1]?.role === "tool";
    if (it.role === "assistant" && it.tool) {
      const view = viewTool(it.tool.name, it.tool.input);
      const step: Step = { item: it, view, failed: false, pending: false };
      run.push(step);
      if (view.category === "edit" && view.path) turnEdits.push(step);
      continue;
    }
    if (it.role === "tool") {
      const open = run.find((s) => !s.result);
      if (open) {
        open.result = it;
        open.failed = failed(it.text);
        lastPaired = open;
      } else if (lastPaired && prevWasResult) {
        // One call's result in several parts (text, then images): one output.
        const r = lastPaired.result!;
        lastPaired.result = { ...r, text: [r.text, it.text].filter(Boolean).join("\n\n") };
        lastPaired.failed ||= failed(it.text);
      } else {
        flushRun();
        out.push({ kind: "output", item: it });
      }
      continue;
    }
    if (it.role === "user") {
      flushTurn(it.at ?? Infinity);
      if (it.at !== undefined) turnStart = it.at;
      out.push({ kind: "user", item: it });
      continue;
    }
    flushRun();
    out.push({ kind: "text", item: it });
  }
  flushTurn();
  // The work going on now stays open: the last group, while the session runs.
  if (live) {
    for (let i = out.length - 1; i >= 0; i--) {
      const n = out[i];
      if (n.kind === "changes" || n.kind === "measured") continue;
      if (n.kind === "activity") {
        n.ongoing = true;
        const last = n.steps[n.steps.length - 1];
        if (!last.result) last.pending = true;
      }
      break;
    }
  }
  return out;
}

// ---- Icons: one quiet mark per kind of work ----

const PATHS: Record<Category, ReactNode> = {
  command: <path d="M4 7l4 4-4 4M11 16h7" />,
  test: <path d="M5 11.5l3.5 3.5L17 6.5" />,
  mcp: <path d="M8 3v4M14 3v4M6 7h10v4a5 5 0 0 1-10 0zM11 16v3" />,
  edit: <path d="M14.5 4.5l3 3L8 17H5v-3z" />,
  read: <path d="M6 3h7l4 4v12H6zM13 3v4h4" />,
  search: (
    <>
      <circle cx="10" cy="10" r="5" />
      <path d="M14 14l4 4" />
    </>
  ),
  browser: (
    <>
      <rect x="3" y="5" width="16" height="13" rx="2" />
      <path d="M3 9h16" />
    </>
  ),
  web: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M4 11h14M11 4c2.5 2.5 2.5 11.5 0 14M11 4c-2.5 2.5-2.5 11.5 0 14" />
    </>
  ),
  question: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M9 9a2 2 0 1 1 3 1.7c-.7.4-1 .8-1 1.6M11 15h.01" />
    </>
  ),
  agent: <path d="M11 3l1.8 4.7L17 9l-4.2 1.3L11 15l-1.8-4.7L5 9l4.2-1.3z" />,
  wait: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M11 7v4l3 2" />
    </>
  ),
  other: (
    <>
      <circle cx="11" cy="11" r="1.5" />
      <circle cx="6" cy="11" r="1.5" />
      <circle cx="16" cy="11" r="1.5" />
    </>
  ),
};
const ERROR = (
  <>
    <circle cx="11" cy="11" r="7" />
    <path d="M8.5 8.5l5 5M13.5 8.5l-5 5" />
  </>
);
function Icon({ category, error }: { category: Category; error?: boolean }) {
  return (
    <svg
      className={`t-icon ${error ? "error" : ""}`}
      width="14"
      height="14"
      viewBox="0 0 22 22"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {error ? ERROR : PATHS[category]}
    </svg>
  );
}

// ---- Pieces ----

function DiffView({ lines }: { lines: DiffLine[] }) {
  return (
    <pre className="t-pre t-diff">
      {lines.map((l, i) => (
        <span key={i} className={`d-${l.kind}`}>
          {l.kind === "add" ? "+ " : l.kind === "del" ? "− " : l.kind === "head" ? "" : "  "}
          {l.text}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}

/** One call's details: what went in (as a diff for edits, when it reads as one), what came out, and its own name. */
function StepDetails({ step }: { step: Step }) {
  const tool = step.item.tool!;
  const diff = step.view.category === "edit" ? editDiff(tool.name, tool.input) : undefined;
  return (
    <>
      {diff?.lines?.length ? <DiffView lines={diff.lines} /> : tool.input ? <pre className="t-pre">{tool.input}</pre> : null}
      {step.result ? (
        <>
          <div className="t-sub">{step.failed ? "Output · failed" : "Output"}</div>
          <pre className={`t-pre ${step.failed ? "failed" : ""}`}>{step.result.text ?? ""}</pre>
        </>
      ) : step.pending ? (
        <div className="t-sub">Running…</div>
      ) : null}
      <div className="t-meta">
        {[tool.name, step.item.at ? new Date(step.item.at).toLocaleTimeString() : null, step.view.detail, step.view.path].filter(Boolean).join(" · ")}
      </div>
    </>
  );
}

interface Disclosure {
  /** Whether `id` is open; `byDefault` is how it starts. */
  isOpen: (id: string, byDefault: boolean) => boolean;
  toggle: (id: string, byDefault: boolean) => void;
}

function StepRow({ step, mode, d }: { step: Step; mode: DisplayMode; d: Disclosure }) {
  const id = step.item.id;
  const byDefault = mode === "raw";
  const open = d.isOpen(id, byDefault);
  const tool = step.item.tool!;
  const label = mode === "raw" ? tool.name : step.view.label;
  const target = mode === "raw" ? (tool.input ?? "").split("\n")[0].slice(0, 200) : step.view.target;
  return (
    <div className={`t-step ${open ? "open" : ""} ${step.failed ? "failed" : ""}`}>
      <button
        type="button"
        className={`t-row ${step.pending ? "pending" : ""}`}
        aria-expanded={open}
        onClick={() => d.toggle(id, byDefault)}
        title={step.view.detail ?? step.view.path}
      >
        <Icon category={step.view.category} error={step.failed} />
        <span className="t-label">{label}</span>
        {target && <span className="t-target">{target}</span>}
        {step.failed && <span className="t-flag failed">Failed</span>}
      </button>
      {open && (
        <div className="t-panel">
          <StepDetails step={step} />
        </div>
      )}
    </div>
  );
}

function Activity({ node, mode, d }: { node: Extract<Node, { kind: "activity" }>; mode: DisplayMode; d: Disclosure }) {
  if (node.steps.length === 1) return <StepRow step={node.steps[0]} mode={mode} d={d} />;
  const open = d.isOpen(node.id, node.ongoing);
  const failures = node.steps.filter((s) => s.failed);
  const summary = summarize(node.steps.map((s) => s.view));
  return (
    <section className={`t-group ${open ? "open" : ""}`} aria-label={summary}>
      <button type="button" className="t-row t-group-head" aria-expanded={open} onClick={() => d.toggle(node.id, node.ongoing)}>
        <span className="t-chev" aria-hidden="true">
          ▸
        </span>
        <span className="t-label">{summary}</span>
        <span className="t-count">{node.steps.length} steps</span>
        {failures.length > 0 && <span className="t-flag failed">{failures.length} failed</span>}
      </button>
      {/* Open: every step. Closed: still the ones that failed. */}
      {(open ? node.steps : failures).map((s) => (
        <div key={s.item.id} className="t-group-step">
          <StepRow step={s} mode={mode} d={d} />
        </div>
      ))}
    </section>
  );
}

/**
 * A turn that wasn't measured (it ran before tracking, or its folder isn't
 * tracked): what its edit tool calls show. Commands and scripts may have
 * changed more, so it's labelled partial and shows no totals or counts.
 */
function Changes({ node, d }: { node: Extract<Node, { kind: "changes" }>; d: Disclosure }) {
  const n = node.files.length;
  return (
    <section className="t-changes partial" aria-label={`Observed file changes, partial: ${n} file${n === 1 ? "" : "s"}`}>
      <div
        className="t-changes-head"
        title="From this turn's edit tool calls. Files changed by commands or scripts aren't included, so this list may be incomplete."
      >
        <Icon category="edit" />
        <span>Observed file changes</span>
        <span className="t-badge">partial</span>
        <span className="t-count">
          {n} file{n === 1 ? "" : "s"}
        </span>
      </div>
      {node.files.map((f) => {
        const id = `${node.id}:${f.path}`;
        const open = d.isOpen(id, false);
        const lines = f.diffs.flatMap((x, i) => [...(i && x.lines ? [{ kind: "head" as const, text: "⋯" }] : []), ...(x.lines ?? [])]);
        return (
          <div key={f.path} className={`t-step ${open ? "open" : ""}`}>
            <button type="button" className="t-row" aria-expanded={open} onClick={() => d.toggle(id, false)} title={f.path}>
              <span className="t-file">{baseName(f.path)}</span>
            </button>
            {open && (
              <div className="t-panel">
                {lines.length ? (
                  <DiffView lines={lines} />
                ) : (
                  f.steps.map((s) => (
                    <pre key={s.item.id} className="t-pre">
                      {s.item.tool!.input}
                    </pre>
                  ))
                )}
                <div className="t-meta">{f.path}</div>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

const STATUS: Record<MeasuredFile["status"], string> = { A: "Added", M: "Modified", D: "Deleted", R: "Renamed" };

/** A measured file's diff, colored by its own +/- lines. */
function PatchView({ file }: { file: MeasuredFile }) {
  if (file.binary) return <p className="t-note">Binary file: no line diff.</p>;
  if (!file.patch) return <p className="t-note">{file.clipped ? "Diff too large to keep." : "No text changes (e.g. permissions only)."}</p>;
  const lines: DiffLine[] = file.patch
    .split("\n")
    .map((l) =>
      l.startsWith("@@") || l.startsWith("\\")
        ? { kind: "head", text: l }
        : l.startsWith("+")
          ? { kind: "add", text: l.slice(1) }
          : l.startsWith("-")
            ? { kind: "del", text: l.slice(1) }
            : { kind: "ctx", text: l.slice(1) },
    );
  return (
    <>
      <DiffView lines={lines} />
      {file.clipped && <p className="t-note">Diff shortened; the counts above are complete.</p>}
    </>
  );
}

function MeasuredRow({ id, file, showCounts, d }: { id: string; file: MeasuredFile; showCounts: boolean; d: Disclosure }) {
  const open = d.isOpen(id, false);
  return (
    <div className={`t-step ${open ? "open" : ""}`}>
      <button
        type="button"
        className="t-row"
        aria-expanded={open}
        onClick={() => d.toggle(id, false)}
        title={file.old ? `${file.old} → ${file.path}` : file.path}
      >
        <span className={`t-status s-${file.status}`} title={STATUS[file.status]} aria-label={STATUS[file.status]}>
          {file.status}
        </span>
        <span className="t-file">{baseName(file.path)}</span>
        {file.old && <span className="t-target">from {baseName(file.old)}</span>}
        {file.binary ? <span className="t-count">binary</span> : showCounts && <Counts text={countText(file)} />}
      </button>
      {open && (
        <div className="t-panel">
          <PatchView file={file} />
          <div className="t-meta">{file.old ? `${file.old} → ${file.path}` : file.path}</div>
        </div>
      )}
    </div>
  );
}

/**
 * What a turn changed in its workspace, measured before and after it:
 * complete (totals and per-file counts), partial (the first look came late:
 * files only, no counts), or shared (another session worked in the folder:
 * files its own tool calls named, then the rest as not attributed).
 */
function Measured({ node, d }: { node: Extract<Node, { kind: "measured" }>; d: Disclosure }) {
  const { turn } = node;
  const mine = turn.files.filter((f) => f.attributed);
  const rest = turn.files.filter((f) => !f.attributed);
  const partial = turn.status === "partial";
  const text = mine.filter((f) => !f.binary);
  const total = { added: text.reduce((n, f) => n + (f.added ?? 0), 0), removed: text.reduce((n, f) => n + (f.removed ?? 0), 0) };
  const n = mine.length;
  return (
    <section className={`t-changes ${turn.status}`} aria-label={partial ? "Observed file changes, partial" : `${n} file${n === 1 ? "" : "s"} changed`}>
      {n > 0 && (
        <div className="t-changes-head" title={turn.note ?? "Measured from the workspace before and after this turn (changes from any source during it)."}>
          <Icon category="edit" />
          {partial ? (
            <>
              <span>Observed file changes</span>
              <span className="t-badge">partial</span>
              <span className="t-count">
                {n} file{n === 1 ? "" : "s"}
              </span>
            </>
          ) : (
            <>
              <span>
                {n} file{n === 1 ? "" : "s"} changed
              </span>
              <Counts text={countText(total)} />
            </>
          )}
        </div>
      )}
      {mine.map((f) => (
        <MeasuredRow key={f.path} id={`${node.id}:${f.path}`} file={f} showCounts={!partial} d={d} />
      ))}
      {partial && turn.note && <p className="t-note">{turn.note}</p>}
      {rest.length > 0 && (
        <>
          <div className="t-changes-sub" title={turn.note}>
            Also changed in this folder during this turn · not attributed (another session was working here)
          </div>
          {rest.map((f) => (
            <MeasuredRow key={f.path} id={`${node.id}:${f.path}`} file={f} showCounts={!partial} d={d} />
          ))}
        </>
      )}
    </section>
  );
}

/** "+12 −4", the + in green and the − in red, each with its sign (color isn't the only signal). */
function Counts({ text }: { text: string }) {
  const [add, del] = text.split(" ");
  return (
    <span className="t-counts">
      <span className="c-add">{add}</span> <span className="c-del">{del}</span>
    </span>
  );
}

export function Transcript({
  items,
  live,
  mode,
  d,
  measured,
}: {
  items: ConversationItem[];
  live: boolean;
  mode: DisplayMode;
  d: Disclosure;
  measured?: TurnChanges[];
}) {
  return (
    <>
      {nodesOf(items, live, mode, measured).map((n) => {
        switch (n.kind) {
          case "user":
            return (
              <div key={n.item.id} className="t-user">
                {n.item.text}
              </div>
            );
          case "text":
            return (
              <div key={n.item.id} className="t-assistant">
                <Markdown text={n.item.text ?? ""} />
              </div>
            );
          case "activity":
            return <Activity key={n.id} node={n} mode={mode} d={d} />;
          case "output": {
            const open = d.isOpen(n.item.id, mode === "raw");
            return (
              <div key={n.item.id} className={`t-step ${open ? "open" : ""}`}>
                <button type="button" className="t-row" aria-expanded={open} onClick={() => d.toggle(n.item.id, mode === "raw")}>
                  <Icon category="other" />
                  <span className="t-label">Tool output</span>
                </button>
                {open && (
                  <div className="t-panel">
                    <pre className="t-pre">{n.item.text ?? ""}</pre>
                  </div>
                )}
              </div>
            );
          }
          case "changes":
            return <Changes key={n.id} node={n} d={d} />;
          case "measured":
            return <Measured key={n.id} node={n} d={d} />;
        }
      })}
    </>
  );
}
export type { Disclosure };
