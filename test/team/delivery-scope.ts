// Only the delivery fixtures: synthetic scoped leaders on the real ledger, with membership maintained by storage.
// No plan, offer, worker launch or permissions are needed to exercise a native handoff.
import "./homes.ts";
import { randomUUID } from "node:crypto";
import type { Db } from "../../src/db.ts";

export function deliveryRun(db: Db, project: string, session: string, limit = 10) {
  if (!db.prepare("SELECT 1 FROM team_execution WHERE project = ?").get(project)) {
    db.prepare("INSERT INTO team_execution(project, mode, revision) VALUES (?, 'workstreams', 1)").run(project);
  }
  const scope = randomUUID();
  const leader = randomUUID();
  db.prepare(`INSERT INTO workstreams(id, project, name, position, state, revision, created_at, updated_at)
              VALUES (?, ?, ?, (SELECT count(*) FROM workstreams), 'active', 1, 1, 1)`).run(scope, project, scope);
  db.prepare(`INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions,
              exclusive, state, created_at, scope, scope_identity)
              SELECT ?, ?, ?, ?, id, label, schema, actions, exclusive, 'live', 1, ?, 'test'
              FROM work_roles WHERE id='leader-2'`).run(leader, project, session, session.split(":")[0], scope);
  const start = () => {
    const id = randomUUID();
    db.prepare(`INSERT INTO team_runs(id, project, leader, leader_scope, goal, state, turn_limit, turns_used, started_at)
                VALUES (?, ?, ?, ?, ?, 'running', ?, 0, 1)`).run(id, project, leader, scope, session, limit);
    return id;
  };
  return { id: start(), leader, start, scope };
}
