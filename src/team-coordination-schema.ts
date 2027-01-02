import type { Db } from "./db.ts";

/** Whether an authority stands at a time, as storage reads it. `p` is its row and `at` the time asked about. */
const STANDS = (p: string, at: string) => `
  ${p}.withdrawn_at IS NULL AND ${at} >= ${p}.written_at AND ${at} < ${p}.until
  AND ${p}.revision = (SELECT max(revision) FROM team_coordination n WHERE n.project = ${p}.project)
  AND EXISTS (SELECT 1 FROM work_designations d WHERE d.id = ${p}.designation AND d.state = 'live')
  AND EXISTS (SELECT 1 FROM work_project_settings s WHERE s.project = ${p}.project AND s.team <> 'off' AND s.mode <> 'off')
  AND ${p}.project IN (SELECT project FROM team_parallel)
  AND (SELECT paused FROM team_pause WHERE id = 1) = 0`;

/** The tasks of the runs led for a workstream, of one project. */
const TASKS_OF = (workstream: string, project: string) =>
  `SELECT t.task, t.run, t.agent, t.reviewer FROM team_run_tasks t JOIN team_runs r ON r.id = t.run
    WHERE r.leader_scope = ${workstream} AND r.project = ${project}`;

const APART = "A coordinator that approved a workstream''s plan takes no other part in that workstream.";

/**
 * The project coordinator's authority (docs/adr/0012-project-coordinator-and-team-conversation.md): what the owner
 * allowed one designated session to decide across a project's workstreams, until a time the owner chose. Each change
 * is a new revision, so every act names the exact terms it was allowed under. Storage holds what never changes
 * whoever writes: a revision is only ever withdrawn, once; an act is written only under the revision that stands at
 * its own time, by the designation that revision names; and a session that approved a workstream's plan takes no
 * other part in that workstream, in either order.
 */
export function teamCoordinationSchema(db: Db) {
  db.exec(`
    CREATE TABLE team_coordination (
      project TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision >= 1),
      designation TEXT NOT NULL REFERENCES work_designations(id),
      -- The owner's words.
      objective TEXT NOT NULL CHECK (length(objective) BETWEEN 1 AND 2000),
      -- The project's folder identity verified at the decision. It is kept for every authority, also one that covers
      -- no workstream yet: what the coordinator creates or names later is in that folder or refused.
      identity TEXT NOT NULL CHECK (length(identity) > 0),
      -- The workstreams it covers: [{workstream}].
      scope TEXT NOT NULL CHECK (json_type(scope) = 'array'),
      -- Each power granted by name, with its own terms. What isn't written isn't allowed.
      powers TEXT NOT NULL CHECK (json_type(powers) = 'object'),
      written_at INTEGER NOT NULL,
      until INTEGER NOT NULL CHECK (until - written_at BETWEEN 300000 AND 86400000),
      acts_max INTEGER NOT NULL CHECK (acts_max BETWEEN 1 AND 200),
      withdrawn_at INTEGER,
      PRIMARY KEY (project, revision)
    ) WITHOUT ROWID;
    CREATE TRIGGER team_coordination_new BEFORE INSERT ON team_coordination
      WHEN NEW.withdrawn_at IS NOT NULL
        OR NEW.revision IS NOT (SELECT coalesce(max(revision), 0) + 1 FROM team_coordination WHERE project = NEW.project)
        -- Only the designation that may direct, for the whole project, and live.
        OR NOT EXISTS (
          SELECT 1 FROM work_designations d WHERE d.id = NEW.designation AND d.project = NEW.project AND d.state = 'live' AND d.scope = ''
             AND EXISTS (SELECT 1 FROM json_each(d.actions) a WHERE a.atom = 'direct'))
        -- Only workstreams of this project that are active.
        OR EXISTS (
          SELECT 1 FROM json_each(NEW.scope) s WHERE json_type(s.value) IS NOT 'object'
             OR NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.id = json_extract(s.value, '$.workstream') AND w.project = NEW.project AND w.state = 'active'))
      BEGIN SELECT RAISE(ABORT, 'An authority is the next revision, for the project''s live coordinator, over its active workstreams.'); END;
    CREATE TRIGGER team_coordination_fixed BEFORE UPDATE ON team_coordination
      WHEN OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR NEW.project IS NOT OLD.project OR NEW.revision IS NOT OLD.revision
        OR NEW.designation IS NOT OLD.designation OR NEW.objective IS NOT OLD.objective OR NEW.identity IS NOT OLD.identity OR NEW.scope IS NOT OLD.scope
        OR NEW.powers IS NOT OLD.powers OR NEW.written_at IS NOT OLD.written_at OR NEW.until IS NOT OLD.until OR NEW.acts_max IS NOT OLD.acts_max
      BEGIN SELECT RAISE(ABORT, 'An authority''s revision is only withdrawn, once.'); END;
    CREATE TRIGGER team_coordination_kept BEFORE DELETE ON team_coordination
      BEGIN SELECT RAISE(ABORT, 'An authority''s revision is kept.'); END;
    -- A later revision takes the place of the one before it, in the statement that writes it.
    CREATE TRIGGER team_coordination_next AFTER INSERT ON team_coordination BEGIN
      UPDATE team_coordination SET withdrawn_at = NEW.written_at WHERE project = NEW.project AND revision < NEW.revision AND withdrawn_at IS NULL;
    END;
    -- Removing the coordinator withdraws what it was allowed, in the statement that ends its designation. Nothing it
    -- did is undone, and no run, leader, task or limit changes.
    CREATE TRIGGER team_coordination_removed AFTER UPDATE OF state ON work_designations WHEN NEW.state = 'ended' AND OLD.state <> 'ended' BEGIN
      UPDATE team_coordination SET withdrawn_at = coalesce(NEW.ended_at, written_at) WHERE designation = NEW.id AND withdrawn_at IS NULL;
    END;

    CREATE TABLE team_coordination_acts (
      seq INTEGER PRIMARY KEY, project TEXT NOT NULL, revision INTEGER NOT NULL,
      -- The caller's own id for the request, and what it asked: the same id answers what was recorded.
      request TEXT NOT NULL CHECK (length(request) BETWEEN 1 AND 100), request_hash TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('create-workstream', 'name-leader', 'start-run', 'move-turns', 'approve-plan', 'set-order', 'dependency')),
      session TEXT NOT NULL, designation TEXT NOT NULL,
      -- For a workstream the coordinator created: it is in scope for the rest of this revision.
      workstream TEXT,
      -- The runs and workstreams it touched, and what changed: ids and numbers, never an agent's text.
      detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail) AND json_type(detail) = 'object'),
      -- The coordinator's stated reason: an agent's words, shown as such and never as an instruction.
      reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
      at INTEGER NOT NULL,
      UNIQUE (project, request),
      FOREIGN KEY (project, revision) REFERENCES team_coordination(project, revision)
    );
    CREATE INDEX team_coordination_acts_project ON team_coordination_acts(project, seq);
    CREATE TRIGGER team_coordination_acts_fixed BEFORE UPDATE ON team_coordination_acts
      BEGIN SELECT RAISE(ABORT, 'What a coordinator did is only added to.'); END;
    CREATE TRIGGER team_coordination_acts_kept BEFORE DELETE ON team_coordination_acts
      BEGIN SELECT RAISE(ABORT, 'What a coordinator did is kept.'); END;
    -- An act is written only under the revision that stands at its own time, by the designation it names, and within its cap.
    CREATE TRIGGER team_coordination_acts_live BEFORE INSERT ON team_coordination_acts
      WHEN NOT EXISTS (
        SELECT 1 FROM team_coordination p JOIN work_designations d ON d.id = p.designation
         WHERE p.project = NEW.project AND p.revision = NEW.revision AND p.designation = NEW.designation AND d.session = NEW.session
           AND ${STANDS("p", "NEW.at")}
           AND (SELECT count(*) FROM team_coordination_acts a WHERE a.project = NEW.project AND a.revision = NEW.revision) < p.acts_max)
      BEGIN SELECT RAISE(ABORT, 'No authority allows this now.'); END;

    -- Who approved which workstream's plan. The bar is on the workstream, so it holds for every later run there.
    CREATE TABLE team_coordination_approvals (
      project TEXT NOT NULL, workstream TEXT NOT NULL, session TEXT NOT NULL,
      run TEXT NOT NULL, plan TEXT NOT NULL, act INTEGER NOT NULL REFERENCES team_coordination_acts(seq), at INTEGER NOT NULL,
      PRIMARY KEY (project, workstream, session, plan)
    ) WITHOUT ROWID;
    CREATE INDEX team_coordination_approvals_plan ON team_coordination_approvals(plan);
    CREATE TRIGGER team_coordination_approvals_fixed BEFORE UPDATE ON team_coordination_approvals
      BEGIN SELECT RAISE(ABORT, 'An approval is kept as it was recorded.'); END;
    CREATE TRIGGER team_coordination_approvals_kept BEFORE DELETE ON team_coordination_approvals
      BEGIN SELECT RAISE(ABORT, 'An approval is kept as it was recorded.'); END;
    -- Who has or had a role for a workstream. Housekeeping removes an ended designation that nothing else refers to
    -- once it is past retention (src/working-claims.ts, sweep), and the bar on approval must not go with it. So this
    -- one fact of it is kept, written by storage with the designation itself: the project, the workstream, the
    -- session and when. Nothing else of the designation outlives it here.
    CREATE TABLE team_coordination_parts (
      project TEXT NOT NULL, workstream TEXT NOT NULL CHECK (workstream <> ''), session TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (project, workstream, session)
    ) WITHOUT ROWID;
    CREATE TRIGGER team_coordination_parts_fixed BEFORE UPDATE ON team_coordination_parts
      BEGIN SELECT RAISE(ABORT, 'Who had a role for a workstream is kept as it was recorded.'); END;
    CREATE TRIGGER team_coordination_parts_kept BEFORE DELETE ON team_coordination_parts
      BEGIN SELECT RAISE(ABORT, 'Who had a role for a workstream is kept as it was recorded.'); END;
    CREATE TRIGGER team_coordination_parts_role AFTER INSERT ON work_designations WHEN NEW.scope <> '' BEGIN
      INSERT OR IGNORE INTO team_coordination_parts(project, workstream, session, at) VALUES (NEW.project, NEW.scope, NEW.session, NEW.created_at);
    END;
    -- Every role for a workstream the ledger still holds when this is created. One that housekeeping removed before
    -- then left nothing to read, and no coordinator could approve anything before then either.
    INSERT OR IGNORE INTO team_coordination_parts(project, workstream, session, at)
      SELECT project, scope, session, min(created_at) FROM work_designations WHERE scope <> '' GROUP BY project, scope, session;
    -- Who took part can't approve: a session that has or had a role for the workstream, leads or led a run of it, is
    -- or was named on its tasks, holds or held a claim or a review there, or has an offer waiting there.
    CREATE TRIGGER team_coordination_approvals_apart BEFORE INSERT ON team_coordination_approvals
      WHEN EXISTS (SELECT 1 FROM team_coordination_parts p WHERE p.project = NEW.project AND p.workstream = NEW.workstream AND p.session = NEW.session)
        OR EXISTS (SELECT 1 FROM work_designations d WHERE d.project = NEW.project AND d.scope = NEW.workstream AND d.session = NEW.session)
        OR EXISTS (
          SELECT 1 FROM team_runs r JOIN work_designations d ON d.id = r.leader
           WHERE r.leader_scope = NEW.workstream AND r.project = NEW.project AND d.session = NEW.session)
        OR EXISTS (
          SELECT 1 FROM team_run_events e JOIN team_runs r ON r.id = e.run
            JOIN work_designations d ON d.id IN (json_extract(e.detail, '$.leader'), json_extract(e.detail, '$.from'), json_extract(e.detail, '$.to'))
           WHERE e.action IN ('start', 'set-leader') AND r.leader_scope = NEW.workstream AND r.project = NEW.project AND d.session = NEW.session)
        OR EXISTS (
          SELECT 1 FROM team_run_events e JOIN team_runs r ON r.id = e.run
           WHERE e.action IN ('set-agent', 'set-reviewer', 'adopt-task') AND r.leader_scope = NEW.workstream AND r.project = NEW.project
             AND NEW.session IN (json_extract(e.detail, '$.from'), json_extract(e.detail, '$.to'), json_extract(e.detail, '$.agent'), json_extract(e.detail, '$.reviewer')))
        OR EXISTS (SELECT 1 FROM (${TASKS_OF("NEW.workstream", "NEW.project")}) t WHERE NEW.session IN (t.agent, t.reviewer))
        OR EXISTS (SELECT 1 FROM (${TASKS_OF("NEW.workstream", "NEW.project")}) t JOIN work_claims c ON c.task = t.task WHERE c.session = NEW.session)
        OR EXISTS (SELECT 1 FROM (${TASKS_OF("NEW.workstream", "NEW.project")}) t JOIN work_reviews v ON v.task = t.task WHERE v.session = NEW.session)
        OR EXISTS (
          SELECT 1 FROM (${TASKS_OF("NEW.workstream", "NEW.project")}) t JOIN work_offers o ON o.task = t.task
           WHERE o.session = NEW.session AND o.state IN ('held', 'pending'))
      BEGIN SELECT RAISE(ABORT, '${APART}'); END;
    -- Who approved can't take part: not with a role for the workstream, whether or not a run is open there.
    CREATE TRIGGER team_coordination_apart_role BEFORE INSERT ON work_designations
      WHEN NEW.scope <> '' AND EXISTS (
        SELECT 1 FROM team_coordination_approvals a WHERE a.project = NEW.project AND a.workstream = NEW.scope AND a.session = NEW.session)
      BEGIN SELECT RAISE(ABORT, '${APART}'); END;
    -- Not as the leader of a run of the workstream.
    CREATE TRIGGER team_coordination_apart_run BEFORE INSERT ON team_runs
      WHEN EXISTS (
        SELECT 1 FROM team_coordination_approvals a JOIN work_designations d ON d.session = a.session
         WHERE a.project = NEW.project AND a.workstream = NEW.leader_scope AND d.id = NEW.leader)
      BEGIN SELECT RAISE(ABORT, '${APART}'); END;
    CREATE TRIGGER team_coordination_apart_leader BEFORE UPDATE OF leader ON team_runs
      WHEN EXISTS (
        SELECT 1 FROM team_coordination_approvals a JOIN work_designations d ON d.session = a.session
         WHERE a.project = NEW.project AND a.workstream = NEW.leader_scope AND d.id = NEW.leader)
      BEGIN SELECT RAISE(ABORT, '${APART}'); END;
    -- Not as the worker or the reviewer a task names, nor on a task it already holds, reviews or is offered when a run takes that task.
    CREATE TRIGGER team_coordination_apart_task BEFORE INSERT ON team_run_tasks
      WHEN EXISTS (
        SELECT 1 FROM team_coordination_approvals a JOIN team_runs r ON r.id = NEW.run AND r.project = a.project AND r.leader_scope = a.workstream
         WHERE a.session IN (NEW.agent, NEW.reviewer)
            OR EXISTS (SELECT 1 FROM work_claims c WHERE c.task = NEW.task AND c.session = a.session AND c.state = 'active')
            OR EXISTS (SELECT 1 FROM work_reviews v WHERE v.task = NEW.task AND v.session = a.session AND v.state = 'active')
            OR EXISTS (SELECT 1 FROM work_offers o WHERE o.task = NEW.task AND o.session = a.session AND o.state IN ('held', 'pending')))
      BEGIN SELECT RAISE(ABORT, '${APART}'); END;
    CREATE TRIGGER team_coordination_apart_named BEFORE UPDATE OF agent, reviewer ON team_run_tasks
      WHEN EXISTS (
        SELECT 1 FROM team_coordination_approvals a JOIN team_runs r ON r.id = NEW.run AND r.project = a.project AND r.leader_scope = a.workstream
         WHERE a.session IN (NEW.agent, NEW.reviewer))
      BEGIN SELECT RAISE(ABORT, '${APART}'); END;
  `);
  // Not as the holder of a claim on its tasks (an adopted task and a handover are claims too), a reviewer of them, or
  // the session an offer for them is made to. A task that names nobody is never offered to it or claimed by it.
  for (const table of ["work_claims", "work_reviews", "work_offers"])
    db.exec(`
      CREATE TRIGGER team_coordination_apart_${table} BEFORE INSERT ON ${table}
        WHEN EXISTS (
          SELECT 1 FROM team_coordination_approvals a JOIN team_run_tasks t ON t.task = NEW.task
            JOIN team_runs r ON r.id = t.run AND r.project = a.project AND r.leader_scope = a.workstream
           WHERE a.session = NEW.session)
        BEGIN SELECT RAISE(ABORT, '${APART}'); END;
    `);
  db.exec(`
    -- The coordinator's order of the workstreams (a preference of order, never of share), and where the current
    -- rotation began in the admission journal. An edit never begins a rotation: the wake-up pass does, when no run
    -- the order names both waits and is unserved (src/team-wakes.ts).
    CREATE TABLE team_priorities (
      project TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision >= 1),
      workstreams TEXT NOT NULL CHECK (json_type(workstreams) = 'array'),
      rotation_from INTEGER NOT NULL CHECK (rotation_from >= 0),
      at INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE TRIGGER team_priorities_new BEFORE INSERT ON team_priorities WHEN NEW.revision IS NOT 1
      BEGIN SELECT RAISE(ABORT, 'An order starts at revision 1.'); END;
    CREATE TRIGGER team_priorities_next BEFORE UPDATE ON team_priorities
      WHEN NEW.project IS NOT OLD.project OR NEW.rotation_from < OLD.rotation_from
        -- An edit is the next revision and leaves the rotation where it is. A new rotation leaves the order as it is.
        OR (NEW.workstreams IS NOT OLD.workstreams AND (NEW.revision IS NOT OLD.revision + 1 OR NEW.rotation_from IS NOT OLD.rotation_from))
        OR (NEW.workstreams IS OLD.workstreams AND NEW.revision IS NOT OLD.revision)
      BEGIN SELECT RAISE(ABORT, 'An order changes by one revision, and never moves its rotation.'); END;
    CREATE TRIGGER team_priorities_kept BEFORE DELETE ON team_priorities
      BEGIN SELECT RAISE(ABORT, 'An order is kept.'); END;

    -- What the coordinator asks the owner to decide: more turns for a run, or a decision in words. It changes nothing.
    CREATE TABLE team_escalations (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, revision INTEGER NOT NULL,
      request TEXT NOT NULL CHECK (length(request) BETWEEN 1 AND 100), request_hash TEXT NOT NULL,
      session TEXT NOT NULL, designation TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('turns', 'decision')),
      -- For turns: the run, the limit the coordinator read and the limit it asks for.
      run TEXT, seen_limit INTEGER, asked_limit INTEGER,
      -- The coordinator's words: an agent's, shown as such.
      words TEXT NOT NULL CHECK (length(words) BETWEEN 1 AND 1000),
      state TEXT NOT NULL CHECK (state IN ('open', 'accepted', 'declined', 'closed')),
      created_at INTEGER NOT NULL, decided_at INTEGER,
      UNIQUE (project, request),
      CHECK ((kind = 'turns') = (run IS NOT NULL AND seen_limit IS NOT NULL AND asked_limit IS NOT NULL)),
      CHECK ((state = 'open') = (decided_at IS NULL)),
      FOREIGN KEY (project, revision) REFERENCES team_coordination(project, revision)
    ) WITHOUT ROWID;
    CREATE INDEX team_escalations_open ON team_escalations(project, created_at) WHERE state = 'open';
    CREATE TRIGGER team_escalations_live BEFORE INSERT ON team_escalations
      WHEN NEW.state IS NOT 'open'
        OR (SELECT count(*) FROM team_escalations e WHERE e.project = NEW.project AND e.state = 'open') >= 10
        OR NOT EXISTS (
          SELECT 1 FROM team_coordination p JOIN work_designations d ON d.id = p.designation
           WHERE p.project = NEW.project AND p.revision = NEW.revision AND p.designation = NEW.designation AND d.session = NEW.session
             AND ${STANDS("p", "NEW.created_at")})
      BEGIN SELECT RAISE(ABORT, 'No authority allows this now.'); END;
    CREATE TRIGGER team_escalations_fixed BEFORE UPDATE ON team_escalations
      WHEN OLD.state <> 'open' OR NEW.state = 'open' OR NEW.decided_at IS NULL OR NEW.id IS NOT OLD.id OR NEW.project IS NOT OLD.project
        OR NEW.revision IS NOT OLD.revision OR NEW.request IS NOT OLD.request OR NEW.request_hash IS NOT OLD.request_hash
        OR NEW.session IS NOT OLD.session OR NEW.designation IS NOT OLD.designation OR NEW.kind IS NOT OLD.kind OR NEW.run IS NOT OLD.run
        OR NEW.seen_limit IS NOT OLD.seen_limit OR NEW.asked_limit IS NOT OLD.asked_limit OR NEW.words IS NOT OLD.words
        OR NEW.created_at IS NOT OLD.created_at
      BEGIN SELECT RAISE(ABORT, 'An escalation is only decided, once.'); END;
    CREATE TRIGGER team_escalations_kept BEFORE DELETE ON team_escalations
      BEGIN SELECT RAISE(ABORT, 'An escalation is kept.'); END;

    -- One number a project, advanced by storage whenever one of its runs begins, ends or has its limit changed: a
    -- change to a limit names the number it read, so an edit opened before a move is never applied after it.
    CREATE TABLE team_turn_revisions (
      project TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision >= 1)
    ) WITHOUT ROWID;
    CREATE TRIGGER team_turn_revisions_kept BEFORE DELETE ON team_turn_revisions
      BEGIN SELECT RAISE(ABORT, 'A turns revision is kept.'); END;
    CREATE TRIGGER team_turn_revisions_forward BEFORE UPDATE ON team_turn_revisions
      WHEN NEW.project IS NOT OLD.project OR NEW.revision <= OLD.revision
      BEGIN SELECT RAISE(ABORT, 'A turns revision only goes up.'); END;
    CREATE TRIGGER team_turn_revisions_begin AFTER INSERT ON team_runs BEGIN
      INSERT INTO team_turn_revisions(project, revision) VALUES (NEW.project, 1)
        ON CONFLICT(project) DO UPDATE SET revision = revision + 1;
    END;
    CREATE TRIGGER team_turn_revisions_end AFTER UPDATE OF state ON team_runs WHEN NEW.state = 'ended' AND OLD.state <> 'ended' BEGIN
      INSERT INTO team_turn_revisions(project, revision) VALUES (NEW.project, 1)
        ON CONFLICT(project) DO UPDATE SET revision = revision + 1;
    END;
    CREATE TRIGGER team_turn_revisions_limit AFTER UPDATE OF turn_limit ON team_runs WHEN NEW.turn_limit IS NOT OLD.turn_limit BEGIN
      INSERT INTO team_turn_revisions(project, revision) VALUES (NEW.project, 1)
        ON CONFLICT(project) DO UPDATE SET revision = revision + 1;
    END;
  `);
}

/** An authority that stands at a time, has the power to be asked, and covers a workstream at its revision. */
export const ATTENDS = (p: string, at: string, workstream: string) => `
  ${STANDS(p, at)}
  AND json_type(${p}.powers, '$.attention') IS NOT NULL
  AND (EXISTS (SELECT 1 FROM json_each(${p}.scope) s WHERE json_extract(s.value, '$.workstream') = ${workstream})
    OR EXISTS (SELECT 1 FROM team_coordination_acts a WHERE a.project = ${p}.project AND a.revision = ${p}.revision AND a.workstream = ${workstream}))`;

/**
 * Whether an act is about a run or its workstream: by the exact values the act recorded, each where that kind of act
 * records it, never by a match of text. A move names its two runs. A started run names its workstream, itself and the
 * run that gave its turns. An approval names its run and workstream. A created workstream and a named leader name
 * the workstream. An order names the workstreams it lists. A dependency names two tasks, and is about a run that has
 * one of them. `a` is the act's row; `run` and `workstream` are SQL expressions.
 */
export const CONCERNS = (a: string, run: string, workstream: string) => `(
  (${a}.kind IN ('create-workstream', 'name-leader', 'start-run', 'approve-plan') AND json_extract(${a}.detail, '$.workstream') IS ${workstream})
  OR (${a}.kind IN ('start-run', 'approve-plan') AND json_extract(${a}.detail, '$.run') IS ${run})
  OR (${a}.kind IN ('start-run', 'move-turns') AND json_extract(${a}.detail, '$.from') IS ${run})
  OR (${a}.kind = 'move-turns' AND json_extract(${a}.detail, '$.to') IS ${run})
  OR (${a}.kind = 'set-order' AND EXISTS (SELECT 1 FROM json_each(${a}.detail, '$.to') e WHERE e.type = 'text' AND e.value IS ${workstream}))
  OR (${a}.kind = 'dependency' AND EXISTS (SELECT 1 FROM team_run_tasks t WHERE t.run = ${run}
        AND (t.task IS json_extract(${a}.detail, '$.task') OR t.task IS json_extract(${a}.detail, '$.on')))))`;

/**
 * What a workstream's leader asks the project's coordinator (ADR 0012, "Asking the coordinator").
 * A request is words and a kind. It changes nothing by itself: turns move, an order changes and a dependency is
 * recorded only by the coordinator's own acts under its authority. Storage holds what never changes whoever writes:
 * a request is made by the designation that leads its run, under the authority revision that stands then and covers
 * its workstream with the power to be asked, at most three open for a run; it is settled once; an answer is the word
 * of the designation that very revision names, while it stands, and the act it cites is that revision's own and about
 * the request's work; and it lapses with its run or with the revision it was made under, so that a later authority
 * begins with none.
 */
export function teamCoordinationRequestsSchema(db: Db) {
  db.exec(`
    CREATE TABLE team_coordination_requests (
      id TEXT PRIMARY KEY, project TEXT NOT NULL,
      -- A run is named and not referenced, as in the approvals: a restoration keeps this record whatever becomes of
      -- the run (src/deployment/reconcile.ts). That the run is there and open is asked when the request is made.
      run TEXT NOT NULL, workstream TEXT NOT NULL CHECK (workstream <> ''),
      -- The authority it was made under. Only that revision's coordinator answers it, and it lapses with it.
      revision INTEGER NOT NULL,
      -- The caller's own id for the request, and what it asked: the same id answers what was recorded.
      request TEXT NOT NULL CHECK (length(request) BETWEEN 1 AND 100), request_hash TEXT NOT NULL,
      -- Who asked: the designation that led the run then, and its session.
      session TEXT NOT NULL, designation TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('turns', 'order', 'dependency', 'decision')),
      -- The leader's words: an agent's, shown as such and never as an instruction.
      words TEXT NOT NULL CHECK (length(words) BETWEEN 1 AND 1000),
      state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'withdrawn', 'lapsed')),
      -- The coordinator's words, its designation and the session it was then (a designation that ended is removed in
      -- time, and an answer stays its author's), and the act of its own it names for the request, if any.
      answer TEXT CHECK (answer IS NULL OR length(answer) BETWEEN 1 AND 1000),
      answered_by TEXT, answered_session TEXT, answer_act INTEGER REFERENCES team_coordination_acts(seq),
      -- The coordinator's own id for its answer and what it said: one namespace with its acts and escalations, so the
      -- same id answers what was recorded and is never an act as well.
      answer_request TEXT CHECK (answer_request IS NULL OR length(answer_request) BETWEEN 1 AND 100), answer_hash TEXT,
      created_at INTEGER NOT NULL, settled_at INTEGER,
      UNIQUE (run, request),
      FOREIGN KEY (project, revision) REFERENCES team_coordination(project, revision),
      CHECK ((state = 'open') = (settled_at IS NULL)),
      CHECK ((state = 'answered') = (answer IS NOT NULL)),
      CHECK ((answer IS NULL) = (answered_by IS NULL) AND (answer IS NULL) = (answered_session IS NULL)
        AND (answer IS NULL) = (answer_request IS NULL) AND (answer IS NULL) = (answer_hash IS NULL)),
      CHECK (answer_act IS NULL OR state = 'answered')
    ) WITHOUT ROWID;
    CREATE INDEX team_coordination_requests_open ON team_coordination_requests(project, created_at) WHERE state = 'open';
    CREATE INDEX team_coordination_requests_run ON team_coordination_requests(run, state);
    CREATE UNIQUE INDEX team_coordination_requests_answer ON team_coordination_requests(project, answer_request) WHERE answer_request IS NOT NULL;
    -- One id is one thing the coordinator did in a project: an act, an escalation or an answer, whichever came first.
    CREATE TRIGGER team_coordination_requests_id BEFORE UPDATE OF answer_request ON team_coordination_requests
      WHEN NEW.answer_request IS NOT NULL AND (
        EXISTS (SELECT 1 FROM team_coordination_acts a WHERE a.project = NEW.project AND a.request = NEW.answer_request)
        OR EXISTS (SELECT 1 FROM team_escalations e WHERE e.project = NEW.project AND e.request = NEW.answer_request))
      BEGIN SELECT RAISE(ABORT, 'That request id was used for something else.'); END;
    CREATE TRIGGER team_coordination_acts_id BEFORE INSERT ON team_coordination_acts
      WHEN EXISTS (SELECT 1 FROM team_coordination_requests q WHERE q.project = NEW.project AND q.answer_request = NEW.request)
      BEGIN SELECT RAISE(ABORT, 'That request id was used for something else.'); END;
    CREATE TRIGGER team_escalations_id BEFORE INSERT ON team_escalations
      WHEN EXISTS (SELECT 1 FROM team_coordination_requests q WHERE q.project = NEW.project AND q.answer_request = NEW.request)
      BEGIN SELECT RAISE(ABORT, 'That request id was used for something else.'); END;
    CREATE TRIGGER team_coordination_requests_live BEFORE INSERT ON team_coordination_requests
      WHEN NEW.state IS NOT 'open'
        OR (SELECT count(*) FROM team_coordination_requests q WHERE q.run = NEW.run AND q.state = 'open') >= 3
        OR NOT EXISTS (
          SELECT 1 FROM team_runs r JOIN work_designations d ON d.id = r.leader
           WHERE r.id = NEW.run AND r.project = NEW.project AND r.leader_scope = NEW.workstream AND r.state <> 'ended'
             AND r.leader = NEW.designation AND d.session = NEW.session AND d.state = 'live')
        OR NOT EXISTS (
          SELECT 1 FROM team_coordination p WHERE p.project = NEW.project AND p.revision = NEW.revision
             AND ${ATTENDS("p", "NEW.created_at", "NEW.workstream")})
      BEGIN SELECT RAISE(ABORT, 'Nobody can be asked for this run now.'); END;
    CREATE TRIGGER team_coordination_requests_fixed BEFORE UPDATE ON team_coordination_requests
      WHEN OLD.state <> 'open' OR NEW.state = 'open' OR NEW.settled_at IS NULL OR NEW.id IS NOT OLD.id OR NEW.project IS NOT OLD.project
        OR NEW.run IS NOT OLD.run OR NEW.workstream IS NOT OLD.workstream OR NEW.revision IS NOT OLD.revision OR NEW.request IS NOT OLD.request
        OR NEW.request_hash IS NOT OLD.request_hash OR NEW.session IS NOT OLD.session OR NEW.designation IS NOT OLD.designation
        OR NEW.kind IS NOT OLD.kind OR NEW.words IS NOT OLD.words OR NEW.created_at IS NOT OLD.created_at
      BEGIN SELECT RAISE(ABORT, 'A request is only settled, once.'); END;
    -- An answer is the word of the designation that the request's own revision names, as the session it is, while
    -- that revision stands and covers the workstream. The act it cites is that revision's and designation's own, and
    -- about the request's work (CONCERNS).
    CREATE TRIGGER team_coordination_requests_answered BEFORE UPDATE ON team_coordination_requests
      WHEN NEW.state = 'answered' AND (
        NOT EXISTS (
          SELECT 1 FROM team_coordination p JOIN work_designations d ON d.id = p.designation
           WHERE p.project = NEW.project AND p.revision = NEW.revision AND p.designation = NEW.answered_by AND d.session = NEW.answered_session
             AND ${ATTENDS("p", "NEW.settled_at", "NEW.workstream")})
        OR (NEW.answer_act IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM team_coordination_acts a
           WHERE a.seq = NEW.answer_act AND a.project = NEW.project AND a.revision = NEW.revision AND a.designation = NEW.answered_by
             AND ${CONCERNS("a", "NEW.run", "NEW.workstream")})))
      BEGIN SELECT RAISE(ABORT, 'No authority allows this answer now.'); END;
    CREATE TRIGGER team_coordination_requests_kept BEFORE DELETE ON team_coordination_requests
      BEGIN SELECT RAISE(ABORT, 'A request is kept.'); END;
    -- A request lapses with its run: nobody leads it any more.
    CREATE TRIGGER team_coordination_requests_lapse AFTER UPDATE OF state ON team_runs WHEN NEW.state = 'ended' AND OLD.state <> 'ended' BEGIN
      UPDATE team_coordination_requests SET state = 'lapsed', settled_at = coalesce(NEW.ended_at, created_at) WHERE run = NEW.id AND state = 'open';
    END;
    -- And with the revision it was made under, in the statement that withdraws it: the owner's withdrawal, a later
    -- revision, or the coordinator's removal. A later authority begins with no request of an earlier one.
    CREATE TRIGGER team_coordination_requests_over AFTER UPDATE OF withdrawn_at ON team_coordination
      WHEN NEW.withdrawn_at IS NOT NULL AND OLD.withdrawn_at IS NULL BEGIN
      UPDATE team_coordination_requests SET state = 'lapsed', settled_at = max(NEW.withdrawn_at, created_at)
       WHERE project = NEW.project AND revision = NEW.revision AND state = 'open';
    END;
  `);
}
