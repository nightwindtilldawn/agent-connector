import { createHash } from "node:crypto";
import { type GroupDraft, type GroupEvidence, TASK_SCHEMA, type WorkstreamsSnapshot } from "./api-types.ts";
import type { Db } from "./db.ts";
interface EvidenceContext {
  projects: { contactProject(folder: string): { id: string } | null };
  sessions(key: string): string;
}
import { localSource, MAX_ROWS, titleTerms, validateDraft, type SuggestionInput } from "./grouping-source.ts";

function dependencyIds(raw: string) {
  const ids: unknown = JSON.parse(raw ?? "[]");
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) throw Error("Unreadable task dependencies");
  return ids as string[];
}
interface Fact {
  review: string | null;
  proposalRevision: number | null;
  session: string;
  project: string;
  task: string;
  revision: number;
  kind: "claim" | "review";
  claim: string;
  proposal: string | null;
  accepted: number | null;
  state: string;
  at: number;
}
interface Task {
  id: string;
  title: string;
  dependencies: string;
  revision: number;
  created: number;
  consistent: number;
}
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

// Read structured fields only. A claim's activation event anchors it to a revision; a review names the proposal revision.
// Reject missing history and moves even if the task has since come back to this project.
export function groupFacts(db: Db, deps: EvidenceContext, view: WorkstreamsSnapshot, project: string, visible: string[]) {
  const tasks = db
    .prepare(`SELECT id,revision,created_at created,json_extract(body,'$.title') title,json_extract(body,'$.dependencies') dependencies,
 (SELECT count(*) FROM work_task_history h WHERE h.task=t.id AND h.schema=t.schema AND h.revision BETWEEN 1 AND t.revision
 AND json_extract(h.body,'$.project')=? AND h.at>=t.created_at)=t.revision AS consistent
 FROM work_tasks t WHERE schema=? AND json_extract(body,'$.project')=? ORDER BY id`)
    .all(project, TASK_SCHEMA, project) as unknown as Task[];
  const active = new Set(view.workstreams.filter((w) => w.project === project && w.state === "active").map((w) => w.id));
  const placed = new Map(view.tasks.filter((p) => p.applies && p.project === project).map((p) => [p.task, p.workstream]));
  // The owner board shows at most three ended claims and 200 historical reviews. Veto any truncated task.
  const truncated = new Set(
    (
      db
        .prepare(
          "SELECT task FROM work_claims WHERE state<>'active' GROUP BY task HAVING count(*)>3 UNION SELECT task FROM work_reviews GROUP BY task HAVING count(*)>200",
        )
        .all() as { task: string }[]
    ).map((x) => x.task),
  );
  const valid = tasks.filter((t) => !truncated.has(t.id) && t.consistent && (!placed.has(t.id) || active.has(placed.get(t.id)!)));
  const byId = new Map(valid.map((t, i) => [t.id, { ...t, ref: "t" + i }]));
  const locked = new Set([...view.sessions, ...view.matches].map((s) => s.session));
  for (const row of db.prepare("SELECT session FROM initiative_protected WHERE root=?").all(project)) locked.add(String(row.session));
  const facts = db
    .prepare(`WITH relevant AS (SELECT session FROM work_claims WHERE project=? UNION SELECT session FROM work_reviews WHERE project=?)
 SELECT c.session,c.project,c.task,e.revision,'claim' kind,c.id AS claim,p.id AS proposal,p.accepted_revision accepted,c.state,c.acquired_at AS at,NULL review,p.revision proposalRevision
 FROM relevant JOIN work_claims c USING(session)
 LEFT JOIN work_events e ON e.task=c.task AND e.claim=c.id AND e.action='claim' AND e.outcome='active'
 LEFT JOIN work_proposals p ON p.claim=c.id AND p.task=c.task AND p.state='confirmed'
 UNION ALL
 SELECT r.session,r.project,r.task,r.revision,'review',r.claim,p.id,p.accepted_revision,r.state,r.taken_at,r.id,p.revision
 FROM relevant JOIN work_reviews r USING(session) LEFT JOIN work_proposals p ON p.id=r.proposal AND p.claim=r.claim AND p.task=r.task AND p.revision=r.revision
 ORDER BY 1,10,3,6`)
    .all(project, project) as unknown as Fact[];
  const branches = db.prepare("SELECT key,parent,cwd,started_at AS started FROM sessions WHERE updated_at IS NOT NULL ORDER BY key").all() as unknown as {
    key: string;
    parent: string | null;
    cwd: string | null;
    started: number | null;
  }[];
  const listed = new Map(branches.map((s) => [s.key, s]));
  const children = new Map<string, string[]>();
  for (const s of branches)
    if (s.parent) {
      const list = children.get(s.parent) ?? [];
      list.push(s.key);
      children.set(s.parent, list);
    }
  const bySession = new Map<string, Fact[]>();
  for (const f of facts) {
    const rows = bySession.get(f.session) ?? [];
    rows.push(f);
    bySession.set(f.session, rows);
  }
  const blocked = new Set(
    (
      db
        .prepare("SELECT session FROM work_claims WHERE state='active' OR project<>? UNION SELECT session FROM work_reviews WHERE state='active' OR project<>?")
        .all(project, project) as { session: string }[]
    ).map((r) => r.session),
  );
  const included = new Set(visible);
  const eligible: { session: string; children: string[]; evidence: GroupEvidence[] }[] = [];
  let protectedCount = 0;
  const projects = new Map<string, string | undefined>();
  for (const [key, links] of bySession) {
    const s = listed.get(key);
    const branch = new Set([key]);
    for (const k of branch) for (const child of children.get(k) ?? []) branch.add(child);
    if ([...branch].some((id) => !included.has(id))) continue;
    const skip = () => {
      protectedCount++;
    };
    if (
      !s?.cwd ||
      s.parent !== null ||
      locked.has(key) ||
      deps.sessions(key) !== "top" ||
      [...branch].some((k) => blocked.has(k) || locked.has(k) || (k !== key && deps.projects.contactProject(listed.get(k)?.cwd ?? "")?.id !== project))
    ) {
      skip();
      continue;
    }
    if (!projects.has(s.cwd)) projects.set(s.cwd, deps.projects.contactProject(s.cwd)?.id);
    if (projects.get(s.cwd) !== project) {
      skip();
      continue;
    }
    const used = links.filter((f) => f.kind === "claim" || f.state === "approved" || f.state === "changes-requested");
    if (
      !used.length ||
      used.length > 8 ||
      used.some((f) => {
        const t = byId.get(f.task);
        return (
          !t ||
          !f.revision ||
          (f.proposal !== null && (!f.proposalRevision || f.proposalRevision > t.revision)) ||
          (f.accepted !== null && (!f.proposalRevision || f.accepted <= f.proposalRevision || f.accepted > t.revision)) ||
          f.revision > t.revision ||
          t.created > f.at ||
          (s.started !== null && s.started > f.at) ||
          (f.kind === "review" && !f.proposal)
        );
      })
    ) {
      skip();
      continue;
    }
    eligible.push({
      session: key,
      children: [...branch].slice(1),
      evidence: used.map((f) => ({
        task: f.task,
        claim: f.claim,
        kind: f.kind,
        revision: f.revision,
        ...(f.review ? { review: f.review } : {}),
        ...(f.proposal ? { proposal: f.proposal, proposalRevision: f.proposalRevision! } : {}),
        ...(f.accepted !== null ? { accepted: f.accepted } : {}),
      })),
    });
  }
  const selected = eligible.slice(0, MAX_ROWS);
  const destinations = [...active].sort();
  const terms = titleTerms(valid.map((t) => t.title));
  const neighbors = valid.map(() => new Set<string>());
  for (const [i, t] of valid.entries())
    for (const id of dependencyIds(t.dependencies)) {
      const other = byId.get(id);
      if (other) {
        neighbors[i].add(other.ref);
        neighbors[Number(other.ref.slice(1))].add("t" + i);
      }
    }
  const draft = hash([
    project,
    view.revision,
    valid,
    visible,
    selected,
    protectedCount,
    eligible.length,
    selected.map((s) => [s.session, ...s.children].map((id) => listed.get(id))),
    localSource.version,
  ]);
  const input: SuggestionInput = {
    version: 1,
    draft,
    tasks: valid.map((t, i) => ({
      ref: "t" + i,
      terms: terms[i],
      neighbors: [...neighbors[i]],
      destination: placed.has(t.id) ? "w" + destinations.indexOf(placed.get(t.id)!) : undefined,
    })),
    subjects: selected.map((s, i) => {
      const ids = (kind: string) => [...new Set(s.evidence.filter((e) => e.kind === kind).map((e) => byId.get(e.task)!.ref))];
      return { ref: "s" + i, held: ids("claim"), reviewed: ids("review") };
    }),
  };
  return { input, draft, valid, selected, protectedCount, destinations, overflow: eligible.length - selected.length };
}
export function draftFor(db: Db, deps: EvidenceContext, view: WorkstreamsSnapshot, project: string, visible: string[]): GroupDraft {
  const { input, draft, valid, selected, protectedCount, destinations, overflow } = groupFacts(db, deps, view, project, visible);
  const response = localSource.suggest(input);
  if (response instanceof Promise) throw Error("Only the local source is enabled");
  const checked = validateDraft(input, response, true);
  const target = (k: string) => (k.startsWith("w") ? destinations[Number(k.slice(1))] : k);
  return {
    id: draft,
    project,
    protected: protectedCount,
    overflow,
    groups: checked.groups.map((g) => ({ ...g, tasks: g.tasks.map((k) => valid[Number(k.slice(1))].id) })),
    rows: checked.rows.map((r) => ({
      ...selected[Number(r.ref.slice(1))],
      reason: r.reason,
      target: r.target ? target(r.target) : null,
      alternatives: r.alternatives.map(target),
    })),
  };
}
