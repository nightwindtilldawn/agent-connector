// Migration 52: what development coordination keeps in the ledger (ADR 0010), and for how long. The deployment history
// isn't here: it has a file of its own (src/deployment/history.ts), because a restoration replaces the ledger.
import type { Db } from "../db.ts";
import { writeTransaction } from "../transaction.ts";

/** What is settled is kept this long. What is open stays, with everything that belongs to it. */
export const KEPT_MS = 90 * 24 * 60 * 60_000;

/** Removes what was settled long ago. Deployments, and what the owner approved, are never among it. */
export function tidyDevelopment(db: Db, now: number): number {
  const before = now - KEPT_MS;
  const gone = [
    "DELETE FROM development_notices WHERE settled_at < $before AND NOT EXISTS (SELECT 1 FROM development_overlaps o WHERE o.id = about AND o.closed_at IS NULL) AND NOT EXISTS (SELECT 1 FROM development_failures f WHERE f.id = about AND f.closed_at IS NULL) AND NOT EXISTS (SELECT 1 FROM development_branches b WHERE b.id = about AND b.state IN ('active', 'complete')) AND NOT EXISTS (SELECT 1 FROM development_integrations i WHERE i.id = about AND i.stale IS NULL)",
    "DELETE FROM development_overlaps WHERE closed_at < $before",
    "DELETE FROM development_failures WHERE closed_at < $before",
    "DELETE FROM development_reruns WHERE at < $before",
    "DELETE FROM development_runs WHERE at < $before AND commit_id NOT IN (SELECT commit_id FROM development_branches WHERE state IN ('active', 'complete')) AND run NOT IN (SELECT run FROM development_failures)",
    "DELETE FROM development_resolutions WHERE at < $before AND state IN ('declined', 'stale')",
    "DELETE FROM development_checks WHERE at < $before AND integration IN (SELECT id FROM development_integrations WHERE stale IS NOT NULL) AND integration NOT IN (SELECT integration FROM development_resolutions)",
    "DELETE FROM development_integrations WHERE ended_at < $before AND stale IS NOT NULL AND id NOT IN (SELECT integration FROM development_resolutions) AND id NOT IN (SELECT integration FROM development_checks)",
    "DELETE FROM development_branches WHERE seen_at < $before AND state IN ('merged', 'gone') AND id NOT IN (SELECT one FROM development_overlaps) AND id NOT IN (SELECT other FROM development_overlaps WHERE other IS NOT NULL) AND id NOT IN (SELECT branch FROM development_failures)",
  ];
  return writeTransaction(db, () => gone.reduce((n, sql) => n + Number(db.prepare(sql).run({ $before: before }).changes), 0));
}

export function developmentSchema(db: Db): void {
  db.exec(`
    CREATE TABLE development_projects (
      project TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK (mode IN ('off', 'observe', 'coordinate')),
      settings TEXT NOT NULL CHECK (json_type(settings) = 'object'), revision INTEGER NOT NULL CHECK (revision >= 1), at INTEGER NOT NULL
    ) WITHOUT ROWID;

    -- What a project's branches were last compared with, written with them: a result made on another commit is out of date.
    -- chosen: the target that Settings named then. NULL: none, so it was found by itself.
    CREATE TABLE development_targets (
      project TEXT PRIMARY KEY, chosen TEXT, ref TEXT NOT NULL, commit_id TEXT NOT NULL, seen_at INTEGER NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE development_branches (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, ref TEXT NOT NULL, checkout TEXT,
      session TEXT, source TEXT NOT NULL CHECK (source IN ('registered', 'folder', 'several', 'unknown')),
      task TEXT, pull INTEGER, needs TEXT NOT NULL DEFAULT '[]' CHECK (json_type(needs) = 'array'),
      state TEXT NOT NULL CHECK (state IN ('active', 'complete', 'merged', 'gone')),
      completed TEXT, -- the commit it was reported complete at
      commit_id TEXT NOT NULL, tree TEXT NOT NULL, base TEXT, files INTEGER NOT NULL,
      work TEXT CHECK (work IS NULL OR json_type(work) = 'object'), -- its uncommitted work: how many paths, and their commit in the engine's store
      committed_at INTEGER NOT NULL, changed_at INTEGER NOT NULL, seen_at INTEGER NOT NULL,
      UNIQUE (project, ref),
      CHECK ((session IS NOT NULL) = (source IN ('registered', 'folder'))),
      CHECK (state <> 'complete' OR completed IS commit_id)
    ) WITHOUT ROWID;

    -- The answer Git gave for two commits under one set of merge rules. It never changes, so it is never asked twice. It
    -- names trees that only one of the engine's stores has, so rules begins with that store's own id.
    CREATE TABLE development_merges (
      one TEXT NOT NULL, other TEXT NOT NULL, rules TEXT NOT NULL, result TEXT NOT NULL CHECK (json_type(result) = 'object'), used_at INTEGER NOT NULL,
      PRIMARY KEY (one, other, rules)
    ) WITHOUT ROWID;

    CREATE TABLE development_overlaps (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, one TEXT NOT NULL REFERENCES development_branches(id),
      other TEXT REFERENCES development_branches(id), -- NULL: the target
      kind TEXT NOT NULL CHECK (kind IN ('overlap', 'conflict')),
      one_commit TEXT NOT NULL, other_commit TEXT NOT NULL, working INTEGER NOT NULL CHECK (working IN (0, 1)),
      paths TEXT NOT NULL CHECK (json_type(paths) = 'array'), count INTEGER NOT NULL,
      told TEXT NOT NULL DEFAULT '[]', -- every path it had since it is of this kind
      turn INTEGER NOT NULL DEFAULT 0, -- how often there was something new to tell of it: another kind, or a further path
      first TEXT, why TEXT NOT NULL, opened_at INTEGER NOT NULL, at INTEGER NOT NULL, closed_at INTEGER
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX development_overlaps_one ON development_overlaps(project, one, coalesce(other, '')) WHERE closed_at IS NULL;

    -- What a session or the owner is told. One key of one project is told to one session once.
    CREATE TABLE development_notices (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, session TEXT NOT NULL, kind TEXT NOT NULL, about TEXT NOT NULL, key TEXT NOT NULL,
      branches TEXT NOT NULL CHECK (json_type(branches) = 'array'), -- the names of those it is about: whose they are is asked again when it is handed over
      facts TEXT NOT NULL CHECK (json_type(facts) = 'object'),
      state TEXT NOT NULL CHECK (state IN ('waiting', 'sent', 'seen', 'void')), -- void: before anyone read it, it no longer held or was no longer for this session
      message TEXT, at INTEGER NOT NULL, sent_at INTEGER, settled_at INTEGER,
      UNIQUE (project, session, key), CHECK ((state IN ('waiting', 'sent')) = (settled_at IS NULL))
    ) WITHOUT ROWID;
    CREATE INDEX development_notices_open ON development_notices(session, state) WHERE settled_at IS NULL;
    CREATE TRIGGER development_notices_final BEFORE UPDATE ON development_notices WHEN OLD.settled_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'A settled notice stays settled.'); END;

    -- One check of one exact commit, from any source. A later attempt is another row, so what an earlier one said stays.
    CREATE TABLE development_runs (
      project TEXT NOT NULL, source TEXT NOT NULL, run TEXT NOT NULL, attempt INTEGER NOT NULL CHECK (attempt >= 1), name TEXT NOT NULL,
      commit_id TEXT NOT NULL, job TEXT, state TEXT NOT NULL CHECK (state IN ('pending', 'passed', 'failed', 'skipped')),
      conclusion TEXT, step TEXT, evidence TEXT CHECK (evidence IS NULL OR json_type(evidence) = 'array'), -- what its log names. NULL: not read
      repeats INTEGER NOT NULL DEFAULT 0 CHECK (repeats IN (0, 1)), -- its own command was given that another job failed
      machine TEXT, url TEXT, started_at INTEGER, ended_at INTEGER, at INTEGER NOT NULL,
      PRIMARY KEY (project, source, run, attempt, name)
    ) WITHOUT ROWID;
    CREATE INDEX development_runs_commit ON development_runs(project, commit_id, name);
    CREATE TRIGGER development_runs_final BEFORE UPDATE ON development_runs WHEN OLD.state <> 'pending' AND NEW.state IS NOT OLD.state
      BEGIN SELECT RAISE(ABORT, 'What a finished run said stays.'); END;

    -- A run that was asked for again, after which of its attempts: written before it is asked, once for all that failed in it.
    CREATE TABLE development_reruns (
      project TEXT NOT NULL, source TEXT NOT NULL, run TEXT NOT NULL, attempt INTEGER NOT NULL CHECK (attempt >= 1),
      state TEXT NOT NULL CHECK (state IN ('reserved', 'asked', 'refused')), at INTEGER NOT NULL, PRIMARY KEY (project, source, run, attempt)
    ) WITHOUT ROWID;

    -- One failing check of one branch, through its corrections.
    CREATE TABLE development_failures (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, branch TEXT NOT NULL REFERENCES development_branches(id), source TEXT NOT NULL, name TEXT NOT NULL,
      first_commit TEXT NOT NULL, commit_id TEXT NOT NULL, run TEXT NOT NULL, attempt INTEGER NOT NULL,
      class TEXT NOT NULL CHECK (class IN ('infrastructure', 'flaky', 'pre-existing', 'regression', 'unknown')), why TEXT NOT NULL,
      step TEXT, evidence TEXT NOT NULL DEFAULT '[]' CHECK (json_type(evidence) = 'array'), url TEXT,
      corrections INTEGER NOT NULL DEFAULT 0 CHECK (corrections >= 0), state TEXT NOT NULL CHECK (state IN ('open', 'correcting', 'verified', 'escalated', 'superseded', 'excused')),
      opened_at INTEGER NOT NULL, at INTEGER NOT NULL, closed_at INTEGER,
      CHECK ((state IN ('open', 'correcting', 'escalated')) = (closed_at IS NULL))
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX development_failures_one ON development_failures(branch, source, name) WHERE closed_at IS NULL;
    -- What bounds the corrections never goes back, and a settled failure stays settled.
    CREATE TRIGGER development_failures_bounded BEFORE UPDATE ON development_failures
      WHEN OLD.closed_at IS NOT NULL OR NEW.corrections < OLD.corrections
      BEGIN SELECT RAISE(ABORT, 'A failure keeps the count of its corrections.'); END;

    CREATE TABLE development_integrations (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, key TEXT NOT NULL, -- the digest of what it was made from
      state TEXT NOT NULL CHECK (state IN ('merging', 'checking', 'passed', 'failed', 'conflict', 'interrupted')),
      target TEXT NOT NULL, target_commit TEXT NOT NULL, inputs TEXT NOT NULL CHECK (json_type(inputs) = 'array'),
      commit_id TEXT, tree TEXT, failures TEXT NOT NULL DEFAULT '[]' CHECK (json_type(failures) = 'array'),
      stale TEXT, engine TEXT NOT NULL, -- the engine run that works on it
      by_session TEXT, at INTEGER NOT NULL, ended_at INTEGER,
      CHECK ((state IN ('merging', 'checking')) = (ended_at IS NULL)), CHECK (state <> 'passed' OR commit_id IS NOT NULL)
    ) WITHOUT ROWID;
    CREATE INDEX development_integrations_project ON development_integrations(project, at);
    CREATE UNIQUE INDEX development_integrations_one ON development_integrations(project) WHERE ended_at IS NULL;
    -- What a result was about never changes, and one that went stale never counts again.
    CREATE TRIGGER development_integrations_fixed BEFORE UPDATE ON development_integrations
      WHEN NEW.key IS NOT OLD.key OR NEW.target_commit IS NOT OLD.target_commit OR (OLD.stale IS NOT NULL AND NEW.stale IS NOT OLD.stale)
        OR (OLD.ended_at IS NOT NULL AND (NEW.state IS NOT OLD.state OR NEW.commit_id IS NOT OLD.commit_id OR NEW.failures IS NOT OLD.failures))
      BEGIN SELECT RAISE(ABORT, 'A finished integration keeps its result.'); END;
    CREATE TABLE development_checks (
      integration TEXT NOT NULL REFERENCES development_integrations(id), seq INTEGER NOT NULL, name TEXT NOT NULL, label TEXT NOT NULL,
      command TEXT NOT NULL, -- the digest of the setup and the check
      tree TEXT NOT NULL, parts TEXT NOT NULL CHECK (json_type(parts) = 'array'), passed INTEGER CHECK (passed IN (0, 1)), code INTEGER,
      ms INTEGER, tail TEXT NOT NULL DEFAULT '', reused INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, PRIMARY KEY (integration, seq)
    ) WITHOUT ROWID;
    CREATE INDEX development_checks_tree ON development_checks(tree, command, passed);
    -- A commit that brings branches together which conflict. It counts only with the owner's approval, for these commits.
    CREATE TABLE development_resolutions (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, integration TEXT NOT NULL REFERENCES development_integrations(id),
      parts TEXT NOT NULL CHECK (json_type(parts) = 'object'), -- ref to the commit it was made for
      commit_id TEXT NOT NULL, tree TEXT NOT NULL, files TEXT NOT NULL DEFAULT '[]', by_session TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('proposed', 'approved', 'declined', 'stale')), at INTEGER NOT NULL, decided_at INTEGER,
      UNIQUE (integration, commit_id)
    ) WITHOUT ROWID;
    CREATE TRIGGER development_resolutions_fixed BEFORE UPDATE ON development_resolutions
      WHEN NEW.parts IS NOT OLD.parts OR NEW.commit_id IS NOT OLD.commit_id OR NEW.tree IS NOT OLD.tree
        OR (OLD.state IN ('declined', 'stale') AND NEW.state IS NOT OLD.state)
        OR (OLD.state = 'approved' AND NEW.state NOT IN ('approved', 'stale'))
      BEGIN SELECT RAISE(ABORT, 'An approval is for the exact commit the owner was shown.'); END;
  `);
}

/**
 * Version 60: the branch a run was for, by its service's own word. NULL: the service didn't say, or the run was recorded
 * before this version, or it is one of the owner's own checks, which are of a commit and of no branch. Nothing of
 * development coordination's own reads it: a commit's checks are every run of the commit, as before. It is kept for
 * what waits on one branch's checks (CiMonitor.found, src/team-waits.ts), where two branches at one commit are two things.
 */
export function developmentRunBranchSchema(db: Db): void {
  db.exec("ALTER TABLE development_runs ADD COLUMN branch TEXT");
}
