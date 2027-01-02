# Universal graph

Open **Settings → Knowledge → Memory viewer → Universal graph** in the desktop app. This is the enrolled project's owner view. It combines private and shared information, so take care when sharing your screen. Switch back to **Memory map → Shared preview** to check what has been shared.

## Explore

- Choose a topic or type in **Search graph**. Ctrl+K focuses search. Search covers wording, reported grounds, author, record type, visibility and topic within the loaded graph.
- Hover a dot to highlight direct links. Use the record list or tab to the selected node, use the arrow keys to explore, then Enter or Space to select. The inspector shows the source, visibility, verification and connections. Shared copies of the same owner revision appear once.
- Select **Neighbors** to see a record and its direct links across all topics. **Show all** returns to the full graph. Following a link in the inspector clears filters to reveal its target.
- Roll the mouse wheel over a point to zoom toward or away from it. The plus and minus buttons zoom around the center. Drag empty space to pan, or use Shift with an arrow key while a dot has focus.
- **Fit graph** centers all filtered records and keeps your selection and manual positions. When the view needs less than 100% zoom, the entire overview becomes one zoom target. Click a location to explore it at 100%, or use the record list. The percentage button resets zoom and manual positions.
- Drag a dot to rearrange it. Positions are temporary. Changes to the data, filtering or resizing can rearrange records.

## Read the lines

| Line | Meaning |
| --- | --- |
| Solid | A visible observation cites the exact revision of its item, or an earlier shared revision belongs to the current item. |
| Dashed | A suggestion based on the same cited file or overlapping terms. The inspector explains the match. |
| Dash and dot | A contribution reporting a correction names the original shared revision and its digest. This is an author's claim. Only the owner can decide which wording to trust. |

A bigger dot has more visible connections. Topic colors repeat and carry no permission or confidence level. A record's inspector and list entry show its visibility. A common author creates no links. Neither similarity nor a correction changes the original record, its authority, its search ranking or who can read it.

## Scope and limits

The viewer uses the existing read-only, automatically refreshed desktop snapshot of up to 500 entries per source. A warning appears when more are available. An unavailable source cannot produce a citation. Missing observations and revisions may be outside that window.

The layout runs locally. A bounded force simulation uses topic centers, link attraction and short-range repulsion. The same unchanged snapshot keeps its positions while the viewer is open. There is no background animation, model request, embedding service, new persistent index or added dependency.

Topics come from historical category headings and recurring title words, with unmatched records under **Other**. The viewer uses a short sample of wording and cited file paths, ignores common boilerplate and limits suggested connections to three per record, including at most one across topics. Some relationships will be missed. Names and terms can coincide, particularly across languages or projects that use different folder roots. Use the source evidence when deciding whether two records belong together.

## Synthetic checks

Run `npm run build:web`, then `node experiments/knowledge-workbench/check.mjs --viewer` for the mixed-source workflow and `node experiments/knowledge-workbench/check.mjs --viewer --dense` for the 164-record graph. These use disposable data and hidden Electron windows. The dense run writes screenshots to `dist/dense` and checks topic filtering, reported corrections, direct links, keyboard selection, cursor anchoring, background panning, node dragging, fitting and reset. The ordinary run checks draft survival, automatic refresh and return navigation. Both reject unexpected memory writes.
