// What the transcript shows, worked out from the conversation's items: runs of
// tool calls grouped into activity, each call paired with its output, and each
// turn's file changes (measured when the engine measured it, otherwise from its
// edit calls). No JSX and no page APIs, so tests run it with plain Node;
// Transcript.tsx draws the result.
import type { ConversationItem, TurnChanges } from "./api.ts";
import { editDiff, type EditDiff } from "./diffs.ts";
import { failed, viewTool, type ToolView } from "./toolView.ts";
import type { DisplayMode } from "./viewPrefs.ts";

export interface Step {
  item: ConversationItem;
  result?: ConversationItem;
  view: ToolView;
  failed: boolean;
  /** The agent is still on it: the last call, with no output yet, while the session works. */
  pending: boolean;
}
export interface FileChange {
  path: string;
  steps: Step[];
  diffs: EditDiff[];
}
export type Node =
  | { kind: "user"; item: ConversationItem }
  | { kind: "text"; item: ConversationItem }
  | { kind: "planEvent"; item: ConversationItem }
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
    // A lone edit is already its own row.
    if (mode !== "raw" && turnEdits.length >= 2) {
      const byFile = new Map<string, FileChange>();
      for (const s of turnEdits) {
        const path = s.view.path!;
        const key = path.toLowerCase();
        const f = byFile.get(key) ?? { path, steps: [], diffs: [] };
        f.steps.push(s);
        f.diffs.push(editDiff(s.item.tool!.name, s.item.tool!.input));
        byFile.set(key, f);
      }
      out.push({ kind: "changes", id: `c:${turnEdits[0].item.id}`, files: [...byFile.values()] });
    }
    turnEdits = [];
  };
  for (let at = 0; at < items.length; at++) {
    const it = items[at];
    const prevWasResult = items[at - 1]?.role === "tool" && !items[at - 1].tool;
    if (it.planEvent) {
      flushRun();
      out.push({ kind: "planEvent", item: it });
      continue;
    }
    // A managed session records each action it allowed as a tool row with no text: a call, and no call's output.
    if (it.tool && (it.role === "assistant" || (it.role === "tool" && it.text === undefined))) {
      const view = viewTool(it.tool.name, it.tool.input);
      const step: Step = { item: it, view, failed: false, pending: false };
      run.push(step);
      if (view.category === "edit" && view.path) turnEdits.push(step);
      continue;
    }
    if (it.role === "tool") {
      // Those sessions keep no output. Their other rows are Connector's own notes, never a call's result.
      const open = run.find((s) => !s.result && s.item.role === "assistant");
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
