// The ledger's schema versions (docs/stage-7-design.md §7.9). The tables that
// existed before versioning (files, sessions, events, turn_changes) are made
// by openDb itself and count as version 1; every later change is one entry
// here, applied once, in order, inside a transaction, and recorded in
// `PRAGMA user_version`. A database from a newer Agent Connector (a higher
// version than this list knows) is refused rather than written to.
import { createHash } from "node:crypto";
import type { Db } from "./db.ts";
import { writeTransaction } from "./transaction.ts";
import { teamArbiterWakesSchema } from "./team-arbiter-wakes-schema.ts";
import { teamAdoptionSchema, teamAutonomySchema, teamSuccessionSchema } from "./team-autonomy-schema.ts";
import { teamCirclesSchema } from "./team-circles-schema.ts";
import { teamCoordinationRequestsSchema, teamCoordinationSchema } from "./team-coordination-schema.ts";
import { teamCoordinatorWakesSchema } from "./team-coordinator-wakes-schema.ts";
import { teamHandoffsSchema } from "./team-handoffs-schema.ts";
import { teamProviderResetsSchema, teamProviderStopsSchema } from "./team-provider-stops-schema.ts";
import { teamQuietTurnsSchema } from "./team-quiet-turns-schema.ts";
import { teamReviewRoundsSchema } from "./team-review-rounds-schema.ts";
import { teamWaitChecksSchema, teamWaitsSchema } from "./team-waits.ts";
import { sessionAccessSchema } from "./session-access.ts";
import { teamWorkerPassingSchema, teamWorkerRecoverySchema, teamWorkerSchema } from "./team-worker-schema.ts";
import { teamExecutionSchema } from "./team-execution-schema.ts";
import { teamDeliverySchema } from "./team-delivery-schema.ts";
import { developmentRunBranchSchema, developmentSchema } from "./development/schema.ts";
import { seedUnverifiedNames } from "./workstream-reservations.ts";

export interface Migration {
  version: number;
  description: string;
  up(db: Db): void;
  /**
   * Tables only this migration makes. Named where another line of development is known to have given the same
   * version number to something else, or where a draft of this version made fewer: a ledger that says it has this
   * version and lacks one of them was made there. It is refused as it stands (supportedVersion), never run with
   * parts it doesn't have.
   */
  makes?: string[];
  /**
   * A column a draft of this version gave one of its tables before the version was first merged, and the merged one
   * doesn't have. A ledger that has it was made by that draft: its rows aren't what this version writes, and it is
   * refused as it stands like any ledger of another line.
   */
  draft?: { table: string; column: string };
}

/**
 * Working state's revocation trigger (docs/working-state-claiming.md rule 8). However a revocation is recorded, in the
 * revocation's own statement: first what was already due for its subject happens, as the engine's act (claims past
 * their lapse time lapse, requests past their expiry expire); then the subject's remaining active claims end as
 * revoked, their pending proposals go stale, and its pending requests close as stale, as the owner's act. Each
 * change writes the same work_events row and audit_log entry the engine would. Restoring access revives nothing.
 *
 * It is one trigger, because SQLite promises no order between two triggers on one event, and these records are
 * ordered: what was due comes before what the revocation ends. Migration 18 creates it with `claims` as its body.
 * Migration 20 replaces it with the same body followed by the designation endings (WORK_DESIGNATIONS_ENDED_BY), so
 * the statements of migration 18 are never written twice and can't drift apart.
 */
const WORK_REVOCATION = (() => {
  const of = (alias: string) =>
    `NEW.subject IN ('session:' || ${alias}.session, 'integration:' || ${alias}.integration, 'integration:' || substr(${alias}.session, 1, instr(${alias}.session, ':') - 1))`;
  // The lapse limit in force for a claim's project. 86400000 is DEFAULT_CLAIM_LIMITS.lapseAfterMs (a test ties them).
  const lapseDue = `c.renewed_at + coalesce((SELECT json_extract(s.limits, '$.lapseAfterMs') FROM work_project_settings s WHERE s.project = c.project), 86400000) <= NEW.revoked_at`;
  const OWNER = `'{"kind":"owner"}'`;
  const USER = `'{"kind":"user"}'`;
  const ENGINE = `'{"kind":"engine","component":"working-claims"}'`;
  const SYSTEM = `'{"kind":"system","component":"working-claims"}'`;
  /** Ends the subject's active claims matching `which`, staling their pending proposals first. */
  const endClaims = (which: string, state: string, reason: string, actor: string, auditActor: string) => `
          INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, claim, proposal)
            SELECT NEW.revoked_at, 'proposal-close', 'stale', 'claim-${state}', ${actor}, p.task, p.revision, p.claim, p.id
            FROM work_proposals p JOIN work_claims c ON c.id = p.claim WHERE p.state = 'pending' AND c.state = 'active' AND ${of("c")} AND ${which};
          INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
            SELECT NEW.revoked_at, ${auditActor}, 'work-proposal-close', p.task, 'stale', 'claim-${state}'
            FROM work_proposals p JOIN work_claims c ON c.id = p.claim WHERE p.state = 'pending' AND c.state = 'active' AND ${of("c")} AND ${which};
          UPDATE work_proposals SET state = 'stale', reason = 'claim-${state}', decided_at = NEW.revoked_at
            WHERE state = 'pending' AND claim IN (SELECT c.id FROM work_claims c WHERE c.state = 'active' AND ${of("c")} AND ${which});
          INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, claim)
            SELECT NEW.revoked_at, 'claim-end', '${state}', '${reason}', ${actor}, c.task, (SELECT revision FROM work_tasks WHERE id = c.task), c.id
            FROM work_claims c WHERE c.state = 'active' AND ${of("c")} AND ${which};
          INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
            SELECT NEW.revoked_at, ${auditActor}, 'work-claim-end', c.task, '${state}', '${reason}'
            FROM work_claims c WHERE c.state = 'active' AND ${of("c")} AND ${which};
          UPDATE work_claims SET state = '${state}', reason = '${reason}', ended_at = NEW.revoked_at
            WHERE id IN (SELECT c.id FROM work_claims c WHERE c.state = 'active' AND ${of("c")} AND ${which});`;
  /** Closes the subject's pending requests matching `which`. */
  const closeCards = (which: string, state: string, reason: string, actor: string, auditActor: string) => `
          INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, card)
            SELECT NEW.revoked_at, 'claim-request-close', '${state}', '${reason}', ${actor}, r.task, r.revision, r.id
            FROM work_claim_requests r WHERE r.state = 'pending' AND ${of("r")} AND ${which};
          INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
            SELECT NEW.revoked_at, ${auditActor}, 'work-claim-request-close', r.task, '${state}', '${reason}'
            FROM work_claim_requests r WHERE r.state = 'pending' AND ${of("r")} AND ${which};
          UPDATE work_claim_requests SET state = '${state}', reason = '${reason}', decided_at = NEW.revoked_at
            WHERE id IN (SELECT r.id FROM work_claim_requests r WHERE r.state = 'pending' AND ${of("r")} AND ${which});`;
  /** What was already due when the revocation is recorded: due requests expire and due claims lapse, as the engine's act. */
  const dueClaims = `${closeCards("r.expires_at <= NEW.revoked_at", "expired", "expired", ENGINE, SYSTEM)}${endClaims(lapseDue, "lapsed", "no-progress", ENGINE, SYSTEM)}`;
  /** What the revocation itself ends: the subject's claims, and its requests still pending. */
  const revokedClaims = `${endClaims("1", "revoked", "access-revoked", OWNER, USER)}${closeCards("1", "stale", "access-revoked", OWNER, USER)}`;
  /** Migration 18's statements, in their order: due requests expire, due claims lapse, then the revoked claims and stale requests. */
  const claims = dueClaims + revokedClaims;
  /** The trigger with `body` as its statements. */
  const trigger = (body: string) => `CREATE TRIGGER work_access_revoked AFTER INSERT ON agent_access_revocations BEGIN${body}
        END;`;
  return { claims, dueClaims, revokedClaims, trigger };
})();
/** As migration 18 creates it. This text is what ledgers at versions 18 and 19 hold: it must not change. */
const WORK_ACCESS_REVOKED = WORK_REVOCATION.trigger(WORK_REVOCATION.claims);

/**
 * Migration 20's triggers that end a subject's live designations inside the statement that takes their footing away
 * (docs/working-state-teams.md §2), however that statement is made. Each ends them as the owner's act, with the
 * work_events row and audit_log entry the engine would write. Nothing here revives one: the owner designates again,
 * which is a new id. A revocation ends them in the one working-state revocation trigger, after everything migration
 * 18 has it do: what was due, then the claims and requests the revocation ends, then the designations.
 */
const WORK_DESIGNATION_ENDINGS = (() => {
  /** Ends the live designations `which` selects, at `at`, for `reason`. Each takes the prefix of a designation's columns. */
  const end = (which: (d: string) => string, at: (d: string) => string, reason: string) => `
          INSERT INTO work_events(at, action, outcome, reason, actor, designation)
            SELECT ${at("d.")}, 'designation-end', 'ended', '${reason}', '{"kind":"owner"}', d.id
            FROM work_designations d WHERE d.state = 'live' AND ${which("d.")};
          INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
            SELECT ${at("d.")}, '{"kind":"user"}', 'work-designation-end', d.id, 'ended', '${reason}'
            FROM work_designations d WHERE d.state = 'live' AND ${which("d.")};
          UPDATE work_designations SET state = 'ended', reason = '${reason}', ended_at = ${at("")}
            WHERE state = 'live' AND ${which("")};`;
  // A designation matches a revocation as a claim does (WORK_ACCESS_REVOKED): by its session, by its integration, or
  // by the agent its session key names.
  const revoked = (d: string) =>
    `NEW.subject IN ('session:' || ${d}session, 'integration:' || ${d}integration, 'integration:' || substr(${d}session, 1, instr(${d}session, ':') - 1))`;
  // The setting's own time, or the designation's if that is later: an end is never before its beginning.
  const off = end(
    (d) => `${d}project = NEW.project`,
    (d) => `max(NEW.updated_at, ${d}created_at)`,
    "project-off",
  );
  const whenRevoked = end(revoked, () => "NEW.revoked_at", "revoked");
  /** Migration 20's statements. This text is what ledgers at versions 20 to 23 hold: it must not change. */
  const sql = `
        DROP TRIGGER work_access_revoked;
        ${WORK_REVOCATION.trigger(WORK_REVOCATION.claims + whenRevoked)}
        -- The owner's own path (WorkClaims.setSettings) ends them first, linked to its policy decision; these are for
        -- every other way a project's setting can come to say Off.
        CREATE TRIGGER work_designations_project_off AFTER UPDATE ON work_project_settings WHEN NEW.mode = 'off' BEGIN${off}
        END;
        CREATE TRIGGER work_designations_project_set_off AFTER INSERT ON work_project_settings WHEN NEW.mode = 'off' BEGIN${off}
        END;`;
  return { sql, whenRevoked, off };
})();
const WORK_DESIGNATIONS_ENDED_BY = WORK_DESIGNATION_ENDINGS.sql;

/**
 * Migration 24's statements that end offers in storage (docs/working-state-teams-specs.md, M4 "Storage"), inside the
 * statement of their cause, however that statement is made. Each end writes the work_events row and audit_log entry
 * the engine would. A pending offer may have a claim request bound to it: that request closes as stale first, by the
 * same actor, so no request outlives the offer it named. Nothing here revives an offer: a new offer is a new id.
 *
 * The triggers that already act on a revocation and on a project's setting becoming Off are replaced by ones that do
 * what they did and end offers too, each in one trigger, because SQLite promises no order between two triggers on one
 * event and these records are ordered: a revocation settles what was due, then ends claims and requests, then the
 * offers made to its subject, then its designations, whose own trigger ends the offers made under them; a project
 * going Off ends its offers, then its designations.
 */
const WORK_OFFER_ENDINGS = (() => {
  const OWNER = `'{"kind":"owner"}'`;
  const USER = `'{"kind":"user"}'`;
  const ENGINE = `'{"kind":"engine","component":"working-claims"}'`;
  const SYSTEM = `'{"kind":"system","component":"working-claims"}'`;
  const who = { owner: [OWNER, USER], engine: [ENGINE, SYSTEM] } as const;
  /**
   * Ends the open offers `which` selects, at `at`, as `state` for `reason`. `which` and `at` take the prefix of an
   * offer's columns. `decision` is the policy decision to link, as SQL.
   */
  const end = (
    which: (o: string) => string,
    at: (o: string) => string,
    state: "ended" | "expired",
    reason: string,
    by: keyof typeof who,
    decision = "NULL",
  ) => {
    const [actor, auditActor] = who[by];
    const bound = `FROM work_claim_requests r JOIN work_offers o ON o.id = r.offer WHERE r.state = 'pending' AND o.state = 'pending' AND ${which("o.")}`;
    const open = `FROM work_offers o WHERE o.state IN ('held', 'pending') AND ${which("o.")}`;
    return `
          INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, card, offer, decision)
            SELECT ${at("o.")}, 'claim-request-close', 'stale', 'offer-ended', ${actor}, r.task, r.revision, r.id, o.id, ${decision} ${bound};
          INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
            SELECT ${at("o.")}, ${auditActor}, 'work-claim-request-close', r.task, 'stale', 'offer-ended' ${bound};
          UPDATE work_claim_requests SET state = 'stale', reason = 'offer-ended',
              decided_at = (SELECT ${at("o.")} FROM work_offers o WHERE o.id = work_claim_requests.offer)
            WHERE state = 'pending' AND offer IN (SELECT o.id FROM work_offers o WHERE o.state = 'pending' AND ${which("o.")});
          INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, offer, designation, decision)
            SELECT ${at("o.")}, 'offer-end', '${state}', '${reason}', ${actor}, o.task, o.revision, o.id, o.designation, ${decision} ${open};
          INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
            SELECT ${at("o.")}, ${auditActor}, 'work-offer-end', o.task, '${state}', '${reason}' ${open};
          UPDATE work_offers SET state = '${state}', reason = '${reason}', ended_at = ${at("")}, decision = ${decision}
            WHERE state IN ('held', 'pending') AND ${which("")};`;
  };
  // An offer matches a revocation by the session it was made to, as a claim does; `madeBy`, by the leader who made it.
  const subject = (session: string, integration: string) =>
    `NEW.subject IN ('session:' || ${session}, 'integration:' || ${integration}, 'integration:' || substr(${session}, 1, instr(${session}, ':') - 1))`;
  const to = (o: string) => subject(`${o}session`, `${o}integration`);
  const madeBy = (o: string) => subject(`${o}maker_session`, `${o}maker_integration`);
  const revokedAt = () => "NEW.revoked_at";
  /** Already due when the revocation is recorded: the engine's act, before anything the revocation ends. */
  const due = end(
    (o) =>
      `(${to(o)} OR coalesce(${madeBy(o)}, 0)) AND ((${o}state = 'pending' AND ${o}expires_at <= NEW.revoked_at) OR (${o}state = 'held' AND ${o}held_until <= NEW.revoked_at))`,
    revokedAt,
    "expired",
    "expired",
    "engine",
  );
  // The setting's own time, or the offer's if that is later: an end is never before its beginning.
  const settingAt = (o: string) => `max(NEW.updated_at, ${o}created_at)`;
  const off = end((o) => `${o}project = NEW.project`, settingAt, "ended", "project-off", "owner");
  /** What a revocation does to claims, requests and offers, in order: everything before its designations end. */
  const whenRevoked = WORK_REVOCATION.dueClaims + due + end(to, revokedAt, "ended", "revoked", "owner") + WORK_REVOCATION.revokedClaims;
  /** Migration 24's statements. This text is what ledgers at version 24 hold: it must not change. */
  const sql = `
        DROP TRIGGER work_access_revoked;
        -- In order: what was already due (requests, claims, then offers); the revoked session's offers, each closing the
        -- request bound to it as stale for the reason offer-ended, with the offer on the record; then its claims and the
        -- requests still pending, which are those bound to no offer; then its designations.
        ${WORK_REVOCATION.trigger(whenRevoked + WORK_DESIGNATION_ENDINGS.whenRevoked)}
        -- A designation's end is always the owner's act (removed, replaced, revoked, or the project turned Off). The
        -- engine's own path ends its offers first, with the same records; this is for every other way one can end.
        CREATE TRIGGER work_offers_designation_ended AFTER UPDATE OF state ON work_designations WHEN OLD.state = 'live' AND NEW.state = 'ended' BEGIN${end(
          (o) => `${o}designation = NEW.id`,
          (o) => `max(NEW.ended_at, ${o}created_at)`,
          "ended",
          "designation-ended",
          "owner",
          "NEW.decision",
        )}
        END;
        -- A project with no setting is Off. Its setting can't be deleted while a task in it is offered, as it can't
        -- while a session is designated in it: an offer never outlives the setting it was made under.
        CREATE TRIGGER work_project_settings_kept_offers BEFORE DELETE ON work_project_settings
          WHEN EXISTS (SELECT 1 FROM work_offers WHERE project = OLD.project AND state IN ('held', 'pending'))
          BEGIN SELECT RAISE(ABORT, 'A project''s setting is kept while a task in it is offered.'); END;
        DROP TRIGGER work_designations_project_off;
        DROP TRIGGER work_designations_project_set_off;
        CREATE TRIGGER work_designations_project_off AFTER UPDATE ON work_project_settings WHEN NEW.mode = 'off' BEGIN${off}${WORK_DESIGNATION_ENDINGS.off}
        END;
        CREATE TRIGGER work_designations_project_set_off AFTER INSERT ON work_project_settings WHEN NEW.mode = 'off' BEGIN${off}${WORK_DESIGNATION_ENDINGS.off}
        END;
        -- Who may offer changed to the owner alone: the offers a leader made end. Not when the same statement turns the
        -- project Off: then every offer ends for that reason, as the engine's own path records it.
        CREATE TRIGGER work_offers_owner_only AFTER UPDATE OF offers ON work_project_settings
          WHEN NEW.offers = 'owner' AND OLD.offers IS NOT 'owner' AND NEW.mode IS NOT 'off' BEGIN${end(
            (o) => `${o}project = NEW.project AND ${o}maker = 'designated'`,
            settingAt,
            "ended",
            "owner-only",
            "owner",
          )}
        END;
        -- An offer is valid for one revision of its task: every owner edit ends the task's open offers.
        CREATE TRIGGER work_offers_task_edited AFTER UPDATE ON work_tasks WHEN NEW.revision IS NOT OLD.revision BEGIN${end(
          (o) => `${o}task = NEW.id`,
          (o) => `max(NEW.updated_at, ${o}created_at)`,
          "ended",
          "task-edited",
          "owner",
        )}
        END;`;
  return { sql, whenRevoked };
})();

/**
 * Migration 25's statements that end reviews in storage (docs/working-state-teams-specs.md, M5 "Storage"), inside the
 * statement of their cause, however that statement is made. Each end writes the work_events row and audit_log entry
 * the engine would. The engine's own paths end them first, with the actor and decision of the cause; these are for
 * every other way. Nothing here revives a review: another review is a new id.
 *
 * A revocation: the one working-state revocation trigger is replaced again by one that does all it did and, before
 * the subject's designations end, lapses the subject's reviews that were already due (the engine's act) and ends its
 * other active reviews as revoked (the owner's act). The reviews of a proposal that the same revocation makes stale
 * have by then ended as stale, by the proposal's own trigger.
 */
const WORK_REVIEW_ENDINGS = (() => {
  const OWNER = `'{"kind":"owner"}'`;
  const USER = `'{"kind":"user"}'`;
  const ENGINE = `'{"kind":"engine","component":"working-claims"}'`;
  const SYSTEM = `'{"kind":"system","component":"working-claims"}'`;
  const who = { owner: [OWNER, USER], engine: [ENGINE, SYSTEM] } as const;
  /** Ends the active reviews `which` selects, at `at`, as `state` for `reason` (SQL). Each takes the prefix of a review's columns. */
  const end = (
    which: (r: string) => string,
    at: (r: string) => string,
    state: "lapsed" | "stale" | "ended",
    reason: string,
    by: keyof typeof who,
    decision = "NULL",
  ) => {
    const [actor, auditActor] = who[by];
    const active = `FROM work_reviews r WHERE r.state = 'active' AND ${which("r.")}`;
    return `
          INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, proposal, review, designation, decision)
            SELECT ${at("r.")}, 'review-end', '${state}', ${reason}, ${actor}, r.task, r.revision, r.proposal, r.id, r.designation, ${decision} ${active};
          INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
            SELECT ${at("r.")}, ${auditActor}, 'work-review-end', r.task, '${state}', ${reason} ${active};
          UPDATE work_reviews SET state = '${state}', reason = ${reason}, ended_at = ${at("")}, decision = ${decision}
            WHERE state = 'active' AND ${which("")};`;
  };
  // A review matches a revocation by its reviewer, as a claim matches by its holder.
  const reviewer = (r: string) =>
    `NEW.subject IN ('session:' || ${r}session, 'integration:' || ${r}integration, 'integration:' || substr(${r}session, 1, instr(${r}session, ':') - 1))`;
  // A cause's own time, or the review's if that is later: an end is never before its beginning.
  const since = (time: string) => (r: string) => `max(${time}, ${r}taken_at)`;
  const whenRevoked =
    end((r) => `${reviewer(r)} AND ${r}lapses_at <= NEW.revoked_at`, since("NEW.revoked_at"), "lapsed", "'no-verdict'", "engine") +
    end(reviewer, since("NEW.revoked_at"), "ended", "'revoked'", "owner");
  return `
        DROP TRIGGER work_access_revoked;
        ${WORK_REVOCATION.trigger(WORK_OFFER_ENDINGS.whenRevoked + whenRevoked + WORK_DESIGNATION_ENDINGS.whenRevoked)}
        -- A proposal that leaves pending, for any reason, takes its active reviews with it.
        CREATE TRIGGER work_reviews_proposal_closed AFTER UPDATE OF state ON work_proposals WHEN OLD.state = 'pending' AND NEW.state IS NOT 'pending' BEGIN${end(
          (r) => `${r}proposal = NEW.id`,
          since("coalesce(NEW.decided_at, 0)"),
          "stale",
          "'proposal-' || NEW.state",
          "engine",
        )}
        END;
        -- A designation's end is always the owner's act: the reviews taken under it end with it.
        CREATE TRIGGER work_reviews_designation_ended AFTER UPDATE OF state ON work_designations WHEN OLD.state = 'live' AND NEW.state = 'ended' BEGIN${end(
          (r) => `${r}designation = NEW.id`,
          since("NEW.ended_at"),
          "ended",
          "'designation-ended'",
          "owner",
          "NEW.decision",
        )}
        END;`;
})();

export const MIGRATIONS: Migration[] = [
  {
    version: 2,
    description: "Agent messages journal (Stage 7)",
    up(db) {
      db.exec(`
        CREATE TABLE agent_messages (
          id TEXT PRIMARY KEY,
          schema TEXT NOT NULL,
          exchange_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          grant_session TEXT NOT NULL,
          from_principal TEXT NOT NULL,
          from_agent TEXT,
          from_session TEXT,
          to_agent TEXT NOT NULL,
          to_session TEXT NOT NULL,
          text TEXT,
          reply_to TEXT,
          resend_of TEXT,
          require_reply INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL,
          reason TEXT,
          receipt TEXT,
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (grant_session, idempotency_key)
        );
        CREATE INDEX agent_messages_state ON agent_messages(state);
        CREATE INDEX agent_messages_to ON agent_messages(to_agent, to_session);
      `);
    },
  },
  {
    version: 3,
    description: "Agent access, projects, directions and pair approvals (Stage 7, milestone 2)",
    up(db) {
      db.exec(`
        -- The user's revocations of a session's or an integration's access: kept until the user restores it,
        -- across grant expiry, engine restarts and rebinding.
        CREATE TABLE agent_access_revocations (
          subject TEXT PRIMARY KEY,              -- "session:<agent>:<id>" or "integration:<id>"
          revoked_at INTEGER NOT NULL,
          reason TEXT
        );
        -- Folders the user registered as projects; root is the canonical path (§7.3), display as entered.
        CREATE TABLE agent_project_folders (
          root TEXT PRIMARY KEY,
          display TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        -- A direction lets sessions in from_project start messages to sessions in to_project.
        CREATE TABLE agent_project_directions (
          from_project TEXT NOT NULL,
          to_project TEXT NOT NULL,
          replies INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (from_project, to_project)
        );
        -- An unordered pair of sessions ("<agent>:<id>"), stored with session_a < session_b.
        CREATE TABLE agent_pair_approvals (
          session_a TEXT NOT NULL,
          session_b TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (session_a, session_b),
          CHECK (session_a < session_b)
        );
      `);
    },
  },
  {
    version: 4,
    description: "Exchanges, participants and the audit log (Stage 7, milestone 3)",
    up(db) {
      db.exec(`
        -- An exchange: a message and the replies that join it. used counts agent sends against budget.
        CREATE TABLE agent_exchanges (
          id TEXT PRIMARY KEY,
          budget INTEGER NOT NULL,
          used INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL,                   -- open | capped | stopped
          correlation_id TEXT,                   -- reserved: no Stage 7 producer
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          CHECK (used <= budget)
        );
        -- Sessions that sent or received in an exchange (not assumed to be two).
        CREATE TABLE agent_exchange_participants (
          exchange_id TEXT NOT NULL,
          agent TEXT NOT NULL,
          session_id TEXT NOT NULL,
          PRIMARY KEY (exchange_id, agent, session_id)
        );
        -- Who did what, and the outcome; never message text. Reused by Stage 8.
        CREATE TABLE audit_log (
          id INTEGER PRIMARY KEY,
          at INTEGER NOT NULL,
          actor TEXT NOT NULL,                   -- Principal as JSON
          action TEXT NOT NULL,
          subject TEXT,
          outcome TEXT NOT NULL,
          reason TEXT
        );
        CREATE INDEX audit_log_at ON audit_log(at);
        -- When a send passed its guards and limiters (a held message: when it was released). The session rate counts these.
        ALTER TABLE agent_messages ADD COLUMN accepted_at INTEGER;
        CREATE INDEX agent_messages_sender ON agent_messages(from_agent, from_session, accepted_at);
        CREATE INDEX agent_messages_attempts ON agent_messages(from_agent, from_session, created_at);
        CREATE INDEX agent_messages_created ON agent_messages(created_at);
      `);
    },
  },
  {
    version: 5,
    description: "Retryable local message cleanup",
    up(db) {
      db.exec(`CREATE TABLE message_purge_cleanup (
        message_id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL
      )`);
    },
  },
  {
    version: 6,
    description: "Retain the admitting integration for workbench resend authorization",
    up(db) {
      db.exec("ALTER TABLE agent_messages ADD COLUMN origin_integration TEXT");
    },
  },
  {
    version: 7,
    description: "Session hierarchy: the owner of a subordinate agent session",
    up(db) {
      db.exec(`
        -- The owning session's key ("<agent>:<id>"), or '' when the session is subordinate to an unknown owner.
        -- NULL: not a subordinate session. Set from the agent's own log (src/session-hierarchy.ts).
        ALTER TABLE sessions ADD COLUMN parent TEXT;
        -- A subordinate session's role as its harness names it (each NULL when not said).
        ALTER TABLE sessions ADD COLUMN role_task TEXT;
        ALTER TABLE sessions ADD COLUMN role_nickname TEXT;
        CREATE INDEX sessions_parent ON sessions(parent);
        -- Codex names a spawned thread's owner in the rollout's first line, already read: read those files again.
        -- Usage is keyed per call, so nothing is counted twice; turn marks from history are ignored.
        UPDATE files SET offset = 0, size = 0, mtime = 0, state = '{}' WHERE agent = 'codex';
      `);
    },
  },
  {
    // Separate from 7 so a ledger already at 7 (from this branch before it merged) gets it too.
    version: 8,
    description: "Session hierarchy: whether a session's log has said if it's subordinate",
    up(db) {
      // 1 once the agent's log has said whether the session is subordinate (only some agents say:
      // Agent.reportsOwnership). Until then messaging treats it as not classified (src/session-hierarchy.ts).
      // A development ledger may have it already (an earlier commit of this branch added it under 7).
      const columns = db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[];
      if (!columns.some((c) => c.name === "classified")) db.exec("ALTER TABLE sessions ADD COLUMN classified INTEGER NOT NULL DEFAULT 0");
      db.exec(`
        -- Codex says it in each rollout's first line: read them again. The first poll after upgrading reads every
        -- Codex rollout (archived ones too) before the engine answers requests; nothing is counted twice.
        UPDATE files SET offset = 0, size = 0, mtime = 0, state = '{}' WHERE agent = 'codex';
      `);
    },
  },
  {
    version: 9,
    description: "Pull replies: how a request's replies come back (docs/pull-replies-design.md)",
    up(db) {
      // 'pull': direct replies wait as 'retrievable' while the requester's turn is active. NULL: native. The bump
      // also makes an older Agent Connector refuse this ledger instead of stranding retrievable replies.
      const columns = db.prepare("PRAGMA table_info(agent_messages)").all() as { name: string }[];
      if (!columns.some((c) => c.name === "reply_delivery")) db.exec("ALTER TABLE agent_messages ADD COLUMN reply_delivery TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS agent_messages_reply_to ON agent_messages(reply_to)");
    },
  },
  {
    version: 10,
    description: "Owner enrollment for project knowledge",
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS knowledge_enrollments (
          id TEXT PRIMARY KEY,
          root TEXT,
          directory_identity TEXT,
          enrolled_at INTEGER NOT NULL,
          withdrawn_at INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS knowledge_one_active ON knowledge_enrollments((1)) WHERE withdrawn_at IS NULL;
        CREATE TABLE IF NOT EXISTS knowledge_revisions (
          id TEXT PRIMARY KEY,
          enrollment TEXT NOT NULL,
          item TEXT NOT NULL,
          predecessor TEXT,
          digest TEXT,
          body TEXT,
          grounds TEXT,
          observed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS knowledge_item_history ON knowledge_revisions(enrollment, item, observed_at);
        CREATE TRIGGER IF NOT EXISTS knowledge_registration_removed AFTER DELETE ON agent_project_folders BEGIN
          UPDATE knowledge_enrollments SET withdrawn_at = CAST(unixepoch('subsec') * 1000 AS INTEGER), root = NULL, directory_identity = NULL
          WHERE root = OLD.root AND withdrawn_at IS NULL;
        END;
      `);
    },
  },
  {
    version: 11,
    description: "Audit registration withdrawal and identify retained project content",
    up(db) {
      db.exec(`
        ALTER TABLE knowledge_enrollments ADD COLUMN display_label TEXT;
        UPDATE knowledge_enrollments SET display_label=root WHERE withdrawn_at IS NULL;
        CREATE INDEX knowledge_successors ON knowledge_revisions(enrollment, predecessor);
        DROP TRIGGER knowledge_registration_removed;
        CREATE TRIGGER knowledge_registration_removed AFTER DELETE ON agent_project_folders BEGIN
          INSERT INTO audit_log(at,actor,action,subject,outcome,reason)
          SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER), '{"kind":"system","component":"project-registry"}',
                 'knowledge-withdraw', id, 'withdrawn', 'registration removed'
          FROM knowledge_enrollments WHERE root=OLD.root AND withdrawn_at IS NULL;
          UPDATE knowledge_enrollments SET withdrawn_at=CAST(unixepoch('subsec') * 1000 AS INTEGER), root=NULL, directory_identity=NULL,
            display_label=CASE WHEN EXISTS(SELECT 1 FROM knowledge_revisions WHERE enrollment=knowledge_enrollments.id AND body IS NOT NULL) THEN display_label END
          WHERE root=OLD.root AND withdrawn_at IS NULL;
        END;
      `);
    },
  },
  {
    version: 12,
    description: "Opt-in Claude task reads, private-by-default evidence and shared accounting",
    up(db) {
      db.exec(`
        CREATE TABLE knowledge_read_settings (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), profile TEXT, epoch TEXT, engine TEXT, accounting_key BLOB NOT NULL
        );
        INSERT INTO knowledge_read_settings VALUES(1,NULL,NULL,NULL,randomblob(32));
        CREATE TABLE knowledge_read_collections (
          enrollment TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, audience TEXT NOT NULL, include_new INTEGER NOT NULL
        );
        CREATE TABLE knowledge_read_items (enrollment TEXT NOT NULL, item TEXT NOT NULL, PRIMARY KEY(enrollment,item));
        ALTER TABLE knowledge_revisions ADD COLUMN intake_collection TEXT;
        CREATE TABLE knowledge_read_units (unit TEXT PRIMARY KEY, revoked INTEGER NOT NULL);
        CREATE TABLE knowledge_access_epochs (subject TEXT PRIMARY KEY, generation INTEGER NOT NULL);
        INSERT INTO knowledge_access_epochs SELECT subject,1 FROM agent_access_revocations;
        CREATE TRIGGER knowledge_access_revoked AFTER INSERT ON agent_access_revocations BEGIN
          INSERT INTO knowledge_access_epochs(subject,generation) VALUES(NEW.subject,1)
          ON CONFLICT(subject) DO UPDATE SET generation=generation+1;
        END;
        CREATE TABLE knowledge_read_debits (
          unit TEXT NOT NULL, request TEXT NOT NULL, project TEXT NOT NULL, fingerprint TEXT NOT NULL,
          at INTEGER NOT NULL, items INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(unit, request)
        );
        CREATE INDEX knowledge_read_unit_time ON knowledge_read_debits(unit,at);
        CREATE INDEX knowledge_read_project_time ON knowledge_read_debits(project,at);
        CREATE INDEX knowledge_read_debit_time ON knowledge_read_debits(at);
        CREATE TRIGGER knowledge_read_enrollment_ended AFTER UPDATE OF withdrawn_at ON knowledge_enrollments
        WHEN NEW.withdrawn_at IS NOT NULL BEGIN
          DELETE FROM knowledge_read_items WHERE enrollment=NEW.id;
          DELETE FROM knowledge_read_collections WHERE enrollment=NEW.id;
        END;
      `);
    },
  },
  {
    version: 13,
    description: "Unverified agent observation candidates that reference an exact evidence span",
    up(db) {
      // A candidate stores references only. Its text is always resolved from the cited revision,
      // so deleting or withdrawing the source leaves no derived copy behind.
      db.exec(`
        CREATE TABLE knowledge_candidates (
          id TEXT PRIMARY KEY, enrollment TEXT NOT NULL, collection TEXT NOT NULL, audience TEXT NOT NULL,
          item TEXT NOT NULL, revision TEXT NOT NULL, digest TEXT,
          span_start INTEGER NOT NULL, span_end INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind='observation'),
          author_unit TEXT NOT NULL, proposed_at INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'candidate' CHECK(status IN ('candidate','dismissed')),
          UNIQUE(enrollment, audience, revision, span_start, span_end)
        );
        CREATE INDEX knowledge_candidate_order ON knowledge_candidates(enrollment, proposed_at);
        CREATE TABLE knowledge_candidate_requests (
          unit TEXT NOT NULL, request TEXT NOT NULL, candidate TEXT NOT NULL, project TEXT NOT NULL,
          created INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(unit, request)
        );
        CREATE INDEX knowledge_candidate_project_time ON knowledge_candidate_requests(project, at);
      `);
    },
  },
  {
    version: 14,
    description: "Plans agents publish through Agent Connector for the owner's Plan panel (src/plan-reports.ts)",
    up(db) {
      // One row per published checklist. `session` is the ledger's session key; `body` follows `schema`.
      db.exec(`
        CREATE TABLE plan_reports (
          id INTEGER PRIMARY KEY, session TEXT NOT NULL, at INTEGER NOT NULL, schema TEXT NOT NULL,
          body TEXT NOT NULL, request TEXT NOT NULL, UNIQUE(session, request)
        );
        CREATE INDEX plan_report_order ON plan_reports(session, at);
        CREATE INDEX plan_report_time ON plan_reports(at);
      `);
    },
  },
  {
    version: 15,
    description: "Shared Working State task records and their revisions (src/working-state.ts)",
    up(db) {
      // `body` follows `schema`, in both tables: every revision keeps the schema it was written in.
      db.exec(`
        CREATE TABLE work_tasks (
          id TEXT PRIMARY KEY, schema TEXT NOT NULL, body TEXT NOT NULL, revision INTEGER NOT NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
        CREATE TABLE work_task_history (
          task TEXT NOT NULL, revision INTEGER NOT NULL, at INTEGER NOT NULL, schema TEXT NOT NULL, body TEXT NOT NULL,
          PRIMARY KEY(task, revision)
        );
      `);
    },
  },
  {
    version: 16,
    description: "Post-admission context packets: one slot per task unit and its delivery stages (src/knowledge/task-reads.ts)",
    up(db) {
      // Content-free. `position` counts the unit's earlier distinct tool calls at the authenticated boundary (null when
      // not observed there). `entries` (revision ids) is set only once the response was handed to the transport. Each
      // released attempt has its own transport stage; the slot's is the packet's (handed if any attempt was).
      // A unit's records are kept and pruned together.
      db.exec(`
        CREATE TABLE knowledge_context_offers (unit TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE knowledge_context_slots (
          unit TEXT PRIMARY KEY, request TEXT NOT NULL, fingerprint TEXT NOT NULL, at INTEGER NOT NULL, position INTEGER,
          items INTEGER NOT NULL, bytes INTEGER NOT NULL,
          transport TEXT NOT NULL CHECK (transport IN ('pending', 'handed', 'unknown')), entries TEXT
        );
        CREATE TABLE knowledge_context_attempts (
          unit TEXT NOT NULL, request TEXT NOT NULL, attempt INTEGER NOT NULL, at INTEGER NOT NULL, position INTEGER,
          outcome TEXT NOT NULL CHECK (outcome IN ('released', 'released-empty', 'refused', 'rejected-arguments')),
          transport TEXT CHECK (transport IS NULL OR transport IN ('pending', 'handed', 'unknown')),
          PRIMARY KEY(unit, request, attempt)
        );
        CREATE INDEX knowledge_context_offer_time ON knowledge_context_offers(at);
        CREATE INDEX knowledge_context_slot_time ON knowledge_context_slots(at);
        CREATE INDEX knowledge_context_attempt_time ON knowledge_context_attempts(at);
      `);
    },
  },
  {
    version: 17,
    description:
      "Citation references: released entry identities with each context slot, and attempt facts for delivery classification (src/knowledge/task-reads.ts)",
    up(db) {
      // Content-free. `released` is the ordered mapping of each entry's reference to its source, revision and digest,
      // committed with the slot and debit at release. `initiator` says whether the agent called for the packet or its
      // adapter released it for a push; `grant_live` whether the unit's grant was live and unrevoked at that attempt.
      db.exec(`
        ALTER TABLE knowledge_context_slots ADD COLUMN released TEXT;
        ALTER TABLE knowledge_context_attempts ADD COLUMN initiator TEXT CHECK (initiator IS NULL OR initiator IN ('agent', 'adapter'));
        ALTER TABLE knowledge_context_attempts ADD COLUMN grant_live INTEGER CHECK (grant_live IS NULL OR grant_live IN (0, 1));
      `);
    },
  },
  {
    version: 18,
    description:
      "Shared Working State, increment 2: per-project agent settings, claim requests, claims, notes, completion proposals, decision events and idempotency records (src/working-claims.ts)",
    up(db) {
      // Agent writes stay apart from the owner's task records. Storage enforces what no code path may skip
      // (docs/working-state-claiming.md rules 6, 12 and 15): at most one active claim per task; an ended claim, a
      // decided request or a decided proposal never changes again, and no id is reused, so a replacing insert can't
      // recreate one; identities never change; notes and proposals are added only to an active claim; notes and events
      // are append-only; a revocation ends its subject's claims however it is recorded; and a task's records are deleted
      // only with the task. A replacing write's implicit deletes meet these guards because openDb turns on
      // recursive_triggers (src/db.ts).
      db.exec(`
        CREATE TABLE work_project_settings (
          project TEXT PRIMARY KEY,
          mode TEXT NOT NULL CHECK (mode IN ('off', 'ask', 'allow')),
          acceptance TEXT NOT NULL CHECK (acceptance IN ('owner')),
          limits TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE work_policy_decisions (
          id TEXT PRIMARY KEY, project TEXT NOT NULL, old_mode TEXT NOT NULL, new_mode TEXT NOT NULL, at INTEGER NOT NULL
        );
        CREATE TABLE work_claim_requests (
          id TEXT PRIMARY KEY, task TEXT NOT NULL, project TEXT NOT NULL, revision INTEGER NOT NULL, terms TEXT NOT NULL,
          session TEXT NOT NULL, integration TEXT NOT NULL, principal TEXT NOT NULL, trust TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'declined', 'stale', 'expired', 'withdrawn')),
          reason TEXT, claim TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER
        );
        CREATE UNIQUE INDEX work_claim_requests_one_pending ON work_claim_requests(session, task) WHERE state = 'pending';
        CREATE INDEX work_claim_requests_task ON work_claim_requests(task, state);
        CREATE TRIGGER work_claim_requests_final BEFORE UPDATE ON work_claim_requests WHEN OLD.state <> 'pending'
          BEGIN SELECT RAISE(ABORT, 'A decided claim request stays decided.'); END;
        CREATE TABLE work_claims (
          id TEXT PRIMARY KEY, task TEXT NOT NULL, project TEXT NOT NULL,
          session TEXT NOT NULL, integration TEXT NOT NULL, principal TEXT NOT NULL, trust TEXT NOT NULL,
          basis TEXT NOT NULL CHECK (basis IN ('allow-corroborated', 'owner-approved')), card TEXT,
          state TEXT NOT NULL CHECK (state IN ('active', 'released', 'lapsed', 'revoked', 'policy-ended', 'superseded', 'completed')),
          progress TEXT NOT NULL CHECK (progress IN ('in_progress', 'blocked')), blocker TEXT, reason TEXT, release_reason TEXT,
          notes INTEGER NOT NULL DEFAULT 0,
          acquired_at INTEGER NOT NULL, renewed_at INTEGER NOT NULL, ended_at INTEGER, decision TEXT
        );
        CREATE UNIQUE INDEX work_claims_one_holder ON work_claims(task) WHERE state = 'active';
        CREATE INDEX work_claims_session ON work_claims(session, state);
        CREATE INDEX work_claims_project ON work_claims(project, state);
        CREATE TRIGGER work_claims_final BEFORE UPDATE ON work_claims WHEN OLD.state <> 'active'
          BEGIN SELECT RAISE(ABORT, 'An ended claim stays ended.'); END;
        CREATE TABLE work_claim_notes (
          claim TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, text TEXT,
          progress TEXT CHECK (progress IS NULL OR progress IN ('in_progress', 'blocked')), blocker TEXT,
          PRIMARY KEY (claim, seq)
        );
        CREATE TRIGGER work_claim_notes_live BEFORE INSERT ON work_claim_notes
          WHEN (SELECT state FROM work_claims WHERE id = NEW.claim) IS NOT 'active'
          BEGIN SELECT RAISE(ABORT, 'Notes are added only to an active claim.'); END;
        CREATE TABLE work_proposals (
          id TEXT PRIMARY KEY, claim TEXT NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL, evidence TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'declined', 'stale', 'superseded')),
          reason TEXT, at INTEGER NOT NULL, decided_at INTEGER,
          accepted_revision INTEGER -- the task revision that recorded its evidence, when confirmed
        );
        CREATE UNIQUE INDEX work_proposals_one_pending ON work_proposals(claim) WHERE state = 'pending';
        CREATE TRIGGER work_proposals_live BEFORE INSERT ON work_proposals
          WHEN (SELECT state FROM work_claims WHERE id = NEW.claim) IS NOT 'active'
          BEGIN SELECT RAISE(ABORT, 'A proposal is made only on an active claim.'); END;
        CREATE TRIGGER work_proposals_final BEFORE UPDATE ON work_proposals WHEN OLD.state <> 'pending'
          BEGIN SELECT RAISE(ABORT, 'A decided proposal stays decided.'); END;
        CREATE TABLE work_agent_requests (
          session TEXT NOT NULL, request TEXT NOT NULL, operation TEXT NOT NULL, digest TEXT NOT NULL,
          task TEXT, outcome TEXT NOT NULL, at INTEGER NOT NULL,
          PRIMARY KEY (session, request)
        ) WITHOUT ROWID; -- no rowid, so no replacing write can delete a record by rowid
        CREATE TABLE work_agent_writes (seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TRIGGER work_agent_writes_new BEFORE INSERT ON work_agent_writes WHEN NEW.seq IS NOT NULL AND EXISTS (SELECT 1 FROM work_agent_writes WHERE seq = NEW.seq)
          BEGIN SELECT RAISE(ABORT, 'A charge is never replaced.'); END;
        CREATE TRIGGER work_agent_writes_fixed BEFORE UPDATE ON work_agent_writes
          BEGIN SELECT RAISE(ABORT, 'A charge is never replaced.'); END;
        CREATE INDEX work_agent_writes_session ON work_agent_writes(session, at);
        CREATE TABLE work_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
          action TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT, actor TEXT NOT NULL,
          request TEXT, task TEXT, revision INTEGER, claim TEXT, card TEXT, proposal TEXT, decision TEXT
        );
        CREATE INDEX work_events_task ON work_events(task, seq);

        CREATE TRIGGER work_claims_new_id BEFORE INSERT ON work_claims WHEN EXISTS (SELECT 1 FROM work_claims WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'A claim id is never reused.'); END;
        CREATE TRIGGER work_claims_fixed_id BEFORE UPDATE OF id, task, project, session, integration, principal, trust, basis, card, acquired_at ON work_claims
          BEGIN SELECT RAISE(ABORT, 'A claim''s identity never changes.'); END;
        CREATE TRIGGER work_claim_requests_fixed_id BEFORE UPDATE OF id, task, project, revision, terms, session, integration, principal, trust, created_at, expires_at ON work_claim_requests
          BEGIN SELECT RAISE(ABORT, 'A claim request''s identity never changes.'); END;
        CREATE TRIGGER work_proposals_fixed_id BEFORE UPDATE OF id, claim, task, revision, evidence, at ON work_proposals
          BEGIN SELECT RAISE(ABORT, 'A proposal''s identity never changes.'); END;
        CREATE TRIGGER work_events_new BEFORE INSERT ON work_events WHEN NEW.seq IS NOT NULL AND EXISTS (SELECT 1 FROM work_events WHERE seq = NEW.seq)
          BEGIN SELECT RAISE(ABORT, 'Events are append-only.'); END;
        CREATE TRIGGER work_claim_requests_new_id BEFORE INSERT ON work_claim_requests WHEN EXISTS (SELECT 1 FROM work_claim_requests WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'A claim request id is never reused.'); END;
        CREATE TRIGGER work_proposals_new_id BEFORE INSERT ON work_proposals WHEN EXISTS (SELECT 1 FROM work_proposals WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'A proposal id is never reused.'); END;
        CREATE TRIGGER work_claim_notes_new BEFORE INSERT ON work_claim_notes WHEN EXISTS (SELECT 1 FROM work_claim_notes WHERE claim = NEW.claim AND seq = NEW.seq)
          BEGIN SELECT RAISE(ABORT, 'Notes are append-only.'); END;
        CREATE TRIGGER work_claim_notes_append_only BEFORE UPDATE ON work_claim_notes
          BEGIN SELECT RAISE(ABORT, 'Notes are append-only.'); END;
        CREATE TRIGGER work_events_append_only BEFORE UPDATE ON work_events
          BEGIN SELECT RAISE(ABORT, 'Events are append-only.'); END;

        CREATE TRIGGER work_claims_kept BEFORE DELETE ON work_claims WHEN EXISTS (SELECT 1 FROM work_tasks WHERE id = OLD.task)
          BEGIN SELECT RAISE(ABORT, 'A claim is kept as long as its task.'); END;
        CREATE TRIGGER work_claim_requests_kept BEFORE DELETE ON work_claim_requests WHEN EXISTS (SELECT 1 FROM work_tasks WHERE id = OLD.task)
          BEGIN SELECT RAISE(ABORT, 'A claim request is kept as long as its task.'); END;
        CREATE TRIGGER work_proposals_kept BEFORE DELETE ON work_proposals WHEN EXISTS (SELECT 1 FROM work_tasks WHERE id = OLD.task)
          BEGIN SELECT RAISE(ABORT, 'A proposal is kept as long as its task.'); END;
        CREATE TRIGGER work_claim_notes_kept BEFORE DELETE ON work_claim_notes
          WHEN EXISTS (SELECT 1 FROM work_claims c JOIN work_tasks t ON t.id = c.task WHERE c.id = OLD.claim)
          BEGIN SELECT RAISE(ABORT, 'A note is kept as long as its task.'); END;
        CREATE TRIGGER work_events_kept BEFORE DELETE ON work_events WHEN EXISTS (SELECT 1 FROM work_tasks WHERE id = OLD.task)
          BEGIN SELECT RAISE(ABORT, 'A task''s events are kept as long as the task.'); END;
        CREATE TRIGGER work_agent_requests_fixed BEFORE UPDATE ON work_agent_requests
          BEGIN SELECT RAISE(ABORT, 'A request record never changes.'); END;
        CREATE TRIGGER work_agent_requests_new BEFORE INSERT ON work_agent_requests
          WHEN EXISTS (SELECT 1 FROM work_agent_requests WHERE session = NEW.session AND request = NEW.request)
          BEGIN SELECT RAISE(ABORT, 'A request record never changes.'); END;
        CREATE TRIGGER work_agent_requests_kept BEFORE DELETE ON work_agent_requests WHEN EXISTS (SELECT 1 FROM work_tasks WHERE id = OLD.task)
          BEGIN SELECT RAISE(ABORT, 'A task''s request records are kept as long as the task.'); END;

        ${WORK_ACCESS_REVOKED}

        -- A deleted task takes its records with it: its owner history and its agent records (rule 12's retention).
        CREATE TRIGGER work_tasks_cleanup AFTER DELETE ON work_tasks BEGIN
          DELETE FROM work_task_history WHERE task = OLD.id;
          DELETE FROM work_claim_notes WHERE claim IN (SELECT id FROM work_claims WHERE task = OLD.id);
          DELETE FROM work_proposals WHERE task = OLD.id;
          DELETE FROM work_claims WHERE task = OLD.id;
          DELETE FROM work_claim_requests WHERE task = OLD.id;
          DELETE FROM work_events WHERE task = OLD.id;
          DELETE FROM work_agent_requests WHERE task = OLD.id;
        END;
      `);
    },
  },
  {
    version: 19,
    description: "The owner's authorization of operations: requests and the steps recorded under them (src/operations.ts)",
    up(db) {
      // Storage enforces what no code path may skip (docs/operation-authorization.md). A request arrives undecided, with
      // its plan (every use and step it names) and its approval's length; those, and all it asked for, never change. An
      // approval is given while the request waits, at most 30 minutes, and ends exactly that length later. Only the listed changes of state
      // exist, and a closed request stays closed. One request per operation is open. A step is added only under a live
      // approval whose plan names it; each step exists once, ever; a use belongs to the request that began it. Nothing is
      // deleted. Comparisons are NULL-safe, because a CHECK or a trigger's condition that is NULL doesn't refuse.
      db.exec(`
        CREATE TABLE operation_requests (
          id TEXT NOT NULL PRIMARY KEY, operation TEXT NOT NULL, scope TEXT NOT NULL, digest TEXT NOT NULL,
          plan TEXT NOT NULL CHECK (json_type(plan) = 'array' AND json_array_length(plan) > 0),
          approval_ms INTEGER NOT NULL CHECK (typeof(approval_ms) = 'integer' AND approval_ms BETWEEN 1 AND 14400000),
          secret_hash TEXT NOT NULL CHECK (length(secret_hash) = 64),
          state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'declined', 'withdrawn', 'ended', 'revoked', 'expired')),
          created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer'),
          expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at = created_at + 1800000),
          decided_at INTEGER, valid_until INTEGER, ended_at INTEGER,
          CHECK ((state = 'pending') = (decided_at IS NULL)),
          CHECK ((state IN ('pending', 'approved')) = (ended_at IS NULL)),
          CHECK (decided_at IS NULL OR (typeof(decided_at) = 'integer' AND decided_at >= created_at)),
          CHECK (ended_at IS NULL OR (typeof(ended_at) = 'integer' AND ended_at >= decided_at)),
          CHECK (state NOT IN ('approved', 'ended', 'revoked') OR valid_until IS NOT NULL),
          CHECK (valid_until IS NULL OR (decided_at IS NOT NULL AND decided_at < expires_at AND valid_until = decided_at + approval_ms))
        );
        CREATE UNIQUE INDEX operation_requests_one_open ON operation_requests(operation) WHERE state IN ('pending', 'approved');
        CREATE INDEX operation_requests_recent ON operation_requests(created_at);
        CREATE TABLE operation_steps (
          operation TEXT NOT NULL, use TEXT NOT NULL, step TEXT NOT NULL, request TEXT NOT NULL,
          at INTEGER NOT NULL CHECK (typeof(at) = 'integer'),
          UNIQUE (operation, use, step)
        );
        CREATE INDEX operation_steps_request ON operation_steps(request);

        CREATE TRIGGER operation_requests_new BEFORE INSERT ON operation_requests
          WHEN NEW.state IS NOT 'pending' OR EXISTS (SELECT 1 FROM operation_requests WHERE id = NEW.id OR rowid = NEW.rowid)
          BEGIN SELECT RAISE(ABORT, 'A new operation request is undecided.'); END;
        CREATE TRIGGER operation_requests_moves BEFORE UPDATE ON operation_requests
          WHEN NOT ((OLD.state = 'pending' AND NEW.state IS NOT NULL AND NEW.state IN ('approved', 'declined', 'withdrawn', 'expired'))
            OR (OLD.state = 'approved' AND NEW.state IS NOT NULL AND NEW.state IN ('ended', 'revoked', 'expired')))
          BEGIN SELECT RAISE(ABORT, 'A closed operation request stays closed.'); END;
        CREATE TRIGGER operation_requests_fixed BEFORE UPDATE ON operation_requests
          WHEN NEW.rowid IS NOT OLD.rowid OR NEW.id IS NOT OLD.id OR NEW.operation IS NOT OLD.operation OR NEW.scope IS NOT OLD.scope
            OR NEW.digest IS NOT OLD.digest OR NEW.plan IS NOT OLD.plan OR NEW.approval_ms IS NOT OLD.approval_ms
            OR NEW.secret_hash IS NOT OLD.secret_hash OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at
            OR (OLD.state = 'approved' AND (NEW.valid_until IS NOT OLD.valid_until OR NEW.decided_at IS NOT OLD.decided_at))
            OR (OLD.state = 'pending' AND NEW.state <> 'approved' AND NEW.valid_until IS NOT NULL)
            OR NEW.ended_at < (SELECT max(at) FROM operation_steps WHERE request = OLD.id)
          BEGIN SELECT RAISE(ABORT, 'What an operation request asked for never changes.'); END;
        CREATE TRIGGER operation_requests_kept BEFORE DELETE ON operation_requests
          BEGIN SELECT RAISE(ABORT, 'Operation requests are kept.'); END;
        CREATE TRIGGER operation_steps_live BEFORE INSERT ON operation_steps
          WHEN NOT EXISTS (
            SELECT 1 FROM operation_requests r WHERE r.id = NEW.request AND r.operation = NEW.operation AND r.state = 'approved'
              AND NEW.at >= r.decided_at AND NEW.at < r.valid_until
              AND EXISTS (SELECT 1 FROM json_each(r.plan) WHERE json_extract(value, '$.use') = NEW.use AND json_extract(value, '$.step') = NEW.step))
          BEGIN SELECT RAISE(ABORT, 'A step needs a live approval that names it.'); END;
        CREATE TRIGGER operation_steps_once BEFORE INSERT ON operation_steps
          WHEN EXISTS (SELECT 1 FROM operation_steps WHERE rowid = NEW.rowid
            OR (operation = NEW.operation AND use = NEW.use AND (step = NEW.step OR request <> NEW.request)))
          BEGIN SELECT RAISE(ABORT, 'A step is recorded once, and a use belongs to the request that began it.'); END;
        CREATE TRIGGER operation_steps_fixed BEFORE UPDATE ON operation_steps
          BEGIN SELECT RAISE(ABORT, 'A recorded step never changes.'); END;
        CREATE TRIGGER operation_steps_kept BEFORE DELETE ON operation_steps
          BEGIN SELECT RAISE(ABORT, 'Recorded steps are kept.'); END;
      `);
    },
  },
  {
    version: 20,
    description:
      "Shared Working State, increment 3: designations, the owner's grants of working-state actions to a session in a project (src/working-claims.ts, src/working-roles.ts)",
    up(db) {
      // Designations are kept apart from the owner's task records. Each row is one grant: `role` names the role it was
      // made from, and `schema`, `label`, `actions` and `exclusive` are copied from that role when it is made; the
      // engine decides from the copy. `integration` is the integration that lists the session: with `session`, what
      // a revocation is matched on. `seen_at` and `seen_trust` are when the session last called list_tasks in the
      // project, to the minute, and its trust then.
      //
      // work_roles is the catalogue of every role a designation was ever made from. A row is written once and never
      // changes or goes, so what a role's name stands for can't be redefined: a changed role needs a new id. This
      // migration names no role: the engine records its templates when it starts (WorkClaims, src/working-roles.ts)
      // and refuses to start if a recorded role differs from its template. A designation is accepted only if it
      // copies its role's row exactly, so no write can make a designation of a role with other actions, or without
      // the exclusive flag that role carries. work_designation_ids keeps every id a designation ever had, after the
      // designation itself is gone.
      //
      // Storage enforces what no code path may skip (docs/working-state-teams.md §2 and §3): a designation is live
      // when it is made, in a project that isn't Off, for a session whose access isn't revoked, and grants exactly
      // what its role does; its id is never used again, even after it is deleted; what it grants, and to whom, never
      // changes; ended is final; a session holds a role at most once per project; whether an action is exclusive is the
      // same in every role ever recorded that grants it, and an exclusive action has at most one live holder in a
      // project, whatever roles grant it; a revocation (in the one trigger that also ends claims, after them), or a
      // project's setting becoming Off, ends the live designations it covers inside its own statement, however it is
      // written; a revocation can't be moved onto
      // another subject, nor a project's setting onto another project or deleted from under a live designation; and a
      // designation is never deleted while it is live or a kept task's event refers to it, nor its own events while it
      // is kept. A replacing write's implicit deletes meet these guards (recursive_triggers, src/db.ts), and these
      // tables have no rowid to replace a row by. Comparisons that guard are NULL-safe.
      db.exec(`
        CREATE TABLE work_roles (
          id TEXT PRIMARY KEY CHECK (typeof(id) = 'text' AND id <> ''),
          schema TEXT NOT NULL CHECK (typeof(schema) = 'text'),
          label TEXT NOT NULL CHECK (typeof(label) = 'text'),
          actions TEXT NOT NULL CHECK (typeof(actions) = 'text' AND json_valid(actions) AND json_type(actions) = 'array'),
          exclusive INTEGER NOT NULL CHECK (typeof(exclusive) = 'integer' AND exclusive IN (0, 1))
        ) WITHOUT ROWID;
        CREATE TRIGGER work_roles_new BEFORE INSERT ON work_roles WHEN EXISTS (SELECT 1 FROM work_roles WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'A recorded role never changes: a changed role needs a new id.'); END;
        CREATE TRIGGER work_roles_actions BEFORE INSERT ON work_roles
          WHEN EXISTS (SELECT 1 FROM json_each(NEW.actions) WHERE type IS NOT 'text' OR atom IS '')
          BEGIN SELECT RAISE(ABORT, 'A role''s actions are non-empty strings.'); END;
        -- Exclusivity belongs to the action: no role is recorded that disagrees with a recorded role about an action
        -- they both grant. So no role can be added to hold, beside its holder or without the limit, an action that
        -- has one holder in a project, and a role can't mix such an action with one that many may hold.
        CREATE TRIGGER work_roles_agree BEFORE INSERT ON work_roles
          WHEN EXISTS (SELECT 1 FROM work_roles r, json_each(r.actions) granted
            WHERE r.exclusive IS NOT NEW.exclusive AND granted.atom IN (SELECT atom FROM json_each(NEW.actions)))
          BEGIN SELECT RAISE(ABORT, 'Every role that grants an action agrees on whether it is exclusive.'); END;
        CREATE TRIGGER work_roles_fixed BEFORE UPDATE ON work_roles
          BEGIN SELECT RAISE(ABORT, 'A recorded role never changes: a changed role needs a new id.'); END;
        CREATE TRIGGER work_roles_kept BEFORE DELETE ON work_roles
          BEGIN SELECT RAISE(ABORT, 'A recorded role is kept.'); END;

        CREATE TABLE work_designation_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TRIGGER work_designation_ids_new BEFORE INSERT ON work_designation_ids WHEN EXISTS (SELECT 1 FROM work_designation_ids WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'A designation id is never reused.'); END;
        CREATE TRIGGER work_designation_ids_fixed BEFORE UPDATE ON work_designation_ids
          BEGIN SELECT RAISE(ABORT, 'A designation id, once used, is kept.'); END;
        CREATE TRIGGER work_designation_ids_kept BEFORE DELETE ON work_designation_ids
          BEGIN SELECT RAISE(ABORT, 'A designation id, once used, is kept.'); END;

        CREATE TABLE work_designations (
          id TEXT PRIMARY KEY, project TEXT NOT NULL, session TEXT NOT NULL, integration TEXT NOT NULL,
          role TEXT NOT NULL, label TEXT NOT NULL, schema TEXT NOT NULL,
          actions TEXT NOT NULL CHECK (json_type(actions) = 'array'),
          exclusive INTEGER NOT NULL CHECK (exclusive IN (0, 1)),
          state TEXT NOT NULL CHECK (state IN ('live', 'ended')),
          reason TEXT CHECK (reason IS NULL OR reason IN ('removed', 'replaced', 'revoked', 'project-off')),
          decision TEXT, -- the policy decision that ended it, if one did
          created_at INTEGER NOT NULL, ended_at INTEGER, seen_at INTEGER, seen_trust TEXT,
          CHECK ((state = 'live') = (reason IS NULL)),
          CHECK ((state = 'live') = (ended_at IS NULL)),
          CHECK (decision IS NULL OR state = 'ended')
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX work_designations_one_live ON work_designations(project, session, role) WHERE state = 'live';
        CREATE UNIQUE INDEX work_designations_one_exclusive ON work_designations(project, role) WHERE state = 'live' AND exclusive = 1;
        CREATE INDEX work_designations_project ON work_designations(project, state);
        CREATE TRIGGER work_designations_new_id BEFORE INSERT ON work_designations
          WHEN EXISTS (SELECT 1 FROM work_designations WHERE id = NEW.id) OR EXISTS (SELECT 1 FROM work_designation_ids WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'A designation id is never reused.'); END;
        CREATE TRIGGER work_designations_new_live BEFORE INSERT ON work_designations WHEN NEW.state IS NOT 'live'
          BEGIN SELECT RAISE(ABORT, 'A designation is live when it is made.'); END;
        CREATE TRIGGER work_designations_as_role BEFORE INSERT ON work_designations
          WHEN NOT EXISTS (SELECT 1 FROM work_roles r WHERE r.id IS NEW.role AND r.schema IS NEW.schema AND r.label IS NEW.label
            AND r.actions IS NEW.actions AND r.exclusive IS NEW.exclusive)
          BEGIN SELECT RAISE(ABORT, 'A designation grants exactly what its recorded role does.'); END;
        -- One live holder of an exclusive action in a project, whatever role each designation was made from. What the
        -- new designation grants, and whether that is exclusive, is read from its role's record, which it must copy.
        CREATE TRIGGER work_designations_one_holder BEFORE INSERT ON work_designations
          WHEN EXISTS (SELECT 1 FROM work_designations d, json_each(d.actions) held, work_roles r
            WHERE r.id IS NEW.role AND d.project IS NEW.project AND d.state = 'live' AND (r.exclusive = 1 OR d.exclusive = 1)
              AND held.atom IN (SELECT atom FROM json_each(r.actions)))
          BEGIN SELECT RAISE(ABORT, 'An exclusive action has one live holder in a project.'); END;
        CREATE TRIGGER work_designations_project_on BEFORE INSERT ON work_designations
          WHEN coalesce((SELECT mode FROM work_project_settings WHERE project = NEW.project), 'off') = 'off'
          BEGIN SELECT RAISE(ABORT, 'A designation is made only in a project where agents aren''t Off.'); END;
        CREATE TRIGGER work_designations_not_revoked BEFORE INSERT ON work_designations
          WHEN EXISTS (SELECT 1 FROM agent_access_revocations WHERE subject IN
            ('session:' || NEW.session, 'integration:' || NEW.integration, 'integration:' || substr(NEW.session, 1, instr(NEW.session, ':') - 1)))
          BEGIN SELECT RAISE(ABORT, 'A designation is made only for a session whose access isn''t revoked.'); END;
        CREATE TRIGGER work_designations_id_used AFTER INSERT ON work_designations
          BEGIN INSERT INTO work_designation_ids(id) VALUES (NEW.id); END;
        CREATE TRIGGER work_designations_final BEFORE UPDATE ON work_designations WHEN OLD.state <> 'live'
          BEGIN SELECT RAISE(ABORT, 'An ended designation stays ended.'); END;
        CREATE TRIGGER work_designations_fixed BEFORE UPDATE OF id, project, session, integration, role, label, schema, actions, exclusive, created_at ON work_designations
          BEGIN SELECT RAISE(ABORT, 'A designation''s identity never changes.'); END;

        ALTER TABLE work_events ADD COLUMN designation TEXT;
        CREATE INDEX work_events_designation ON work_events(designation) WHERE designation IS NOT NULL;
        CREATE TRIGGER work_designations_kept BEFORE DELETE ON work_designations
          WHEN OLD.state = 'live' OR EXISTS (SELECT 1 FROM work_events WHERE designation = OLD.id AND task IS NOT NULL)
          BEGIN SELECT RAISE(ABORT, 'A designation is kept while it is live, and while a task''s history refers to it.'); END;
        CREATE TRIGGER work_events_designation_kept BEFORE DELETE ON work_events
          WHEN OLD.task IS NULL AND OLD.designation IS NOT NULL AND EXISTS (SELECT 1 FROM work_designations WHERE id = OLD.designation)
          BEGIN SELECT RAISE(ABORT, 'A designation''s events are kept as long as the designation.'); END;

        -- No code changes a revocation's subject (src/messaging/access.ts inserts and deletes). Moving a revocation
        -- onto another subject would revoke that subject with no insert for the triggers to act on: this guards
        -- designations and, as much, increment 2's claims and requests (work_access_revoked, migration 18).
        CREATE TRIGGER agent_access_revocations_subject_fixed BEFORE UPDATE OF subject ON agent_access_revocations
          BEGIN SELECT RAISE(ABORT, 'A revocation''s subject never changes.'); END;
        -- A project's setting stays with its project, and stays while a session is designated there: no setting is Off.
        CREATE TRIGGER work_project_settings_fixed BEFORE UPDATE OF project ON work_project_settings
          BEGIN SELECT RAISE(ABORT, 'A project''s setting stays with its project.'); END;
        CREATE TRIGGER work_project_settings_kept BEFORE DELETE ON work_project_settings
          WHEN EXISTS (SELECT 1 FROM work_designations WHERE project = OLD.project AND state = 'live')
          BEGIN SELECT RAISE(ABORT, 'A project''s setting is kept while a session is designated in it.'); END;
        ${WORK_DESIGNATIONS_ENDED_BY}
      `);
    },
  },
  {
    version: 21,
    description: "Shared Working State, increment 3: the owner's versioned guidelines for each project (src/working-guidelines.ts)",
    up(db) {
      // The owner's advice to agents, kept apart from everything the engine enforces: no other table refers to this
      // one, and no decision reads it (docs/working-state-teams.md §8). Storage enforces what no code path may skip.
      // A project's versions are numbered from 1 in order, and a number is never used twice: a new row must be the
      // next number, and the newest row is never deleted, so the next number only ever grows. A version's project,
      // number, schema, text, length and creation time never change. A new version has not been served; its first
      // served time is set once, and its last served time never moves back. `last_served_at` is kept to the minute:
      // the engine writes it again only once the recorded time is a minute old. The table has no rowid, so no replacing
      // write can remove a row by one. `chars` is the text's length as the limit counts it (UTF-16 units, which
      // SQLite's length() doesn't count). Comparisons are NULL-safe, because a condition that is NULL doesn't refuse.
      db.exec(`
        CREATE TABLE work_guidelines (
          project TEXT NOT NULL,
          version INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version >= 1),
          schema TEXT NOT NULL,
          text TEXT NOT NULL CHECK (typeof(text) = 'text'),
          chars INTEGER NOT NULL CHECK (typeof(chars) = 'integer' AND chars >= 0),
          created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer'),
          first_served_at INTEGER CHECK (first_served_at IS NULL OR typeof(first_served_at) = 'integer'),
          last_served_at INTEGER CHECK (last_served_at IS NULL OR typeof(last_served_at) = 'integer'),
          CHECK ((first_served_at IS NULL) = (last_served_at IS NULL)),
          CHECK (last_served_at IS NULL OR last_served_at >= first_served_at),
          PRIMARY KEY (project, version)
        ) WITHOUT ROWID;
        CREATE TRIGGER work_guidelines_next BEFORE INSERT ON work_guidelines
          WHEN NEW.version IS NOT (SELECT coalesce(max(version), 0) + 1 FROM work_guidelines WHERE project = NEW.project)
          BEGIN SELECT RAISE(ABORT, 'A guidelines version is the next number, and a number is never reused.'); END;
        CREATE TRIGGER work_guidelines_unserved BEFORE INSERT ON work_guidelines
          WHEN NEW.first_served_at IS NOT NULL OR NEW.last_served_at IS NOT NULL
          BEGIN SELECT RAISE(ABORT, 'A new guidelines version has not been served.'); END;
        CREATE TRIGGER work_guidelines_fixed BEFORE UPDATE OF project, version, schema, text, chars, created_at ON work_guidelines
          BEGIN SELECT RAISE(ABORT, 'A guidelines version never changes.'); END;
        CREATE TRIGGER work_guidelines_served BEFORE UPDATE OF first_served_at, last_served_at ON work_guidelines
          WHEN (OLD.first_served_at IS NOT NULL AND NEW.first_served_at IS NOT OLD.first_served_at)
            OR (OLD.last_served_at IS NOT NULL AND (NEW.last_served_at IS NULL OR NEW.last_served_at < OLD.last_served_at))
          BEGIN SELECT RAISE(ABORT, 'A guidelines version''s served times only move forward.'); END;
        CREATE TRIGGER work_guidelines_current_kept BEFORE DELETE ON work_guidelines
          WHEN OLD.version = (SELECT max(version) FROM work_guidelines WHERE project = OLD.project)
          BEGIN SELECT RAISE(ABORT, 'A project''s current guidelines are kept.'); END;
      `);
    },
  },
  {
    version: 22,
    description: "Shared Working State, increment 3: a structured report (report/1) on a progress note and on a completion proposal (src/working-reports.ts)",
    up(db) {
      // A report is kept with the note or proposal it came with, as the JSON the engine checked, and never changes
      // (docs/working-state-teams.md §6). Notes are append-only already (migration 18). A proposal's report joins what
      // its fixed-identity rule keeps, by a trigger of its own: migration 18's triggers stay as they are. Storage
      // takes only a JSON object, so no stored report can fail to read. Rows written before this have no report.
      db.exec(`
        ALTER TABLE work_claim_notes ADD COLUMN report TEXT CHECK (report IS NULL OR (json_valid(report) AND json_type(report) = 'object'));
        ALTER TABLE work_proposals ADD COLUMN report TEXT CHECK (report IS NULL OR (json_valid(report) AND json_type(report) = 'object'));
        CREATE TRIGGER work_proposals_fixed_report BEFORE UPDATE OF report ON work_proposals
          BEGIN SELECT RAISE(ABORT, 'A proposal''s report never changes.'); END;
      `);
    },
  },
  {
    version: 23,
    description: "Owner billing rules and Connector-managed task charges",
    up(db) {
      db.exec(`
        CREATE TABLE billing_policy (
          provider TEXT PRIMARY KEY NOT NULL,
          revision INTEGER NOT NULL,
          settings TEXT NOT NULL
        ) STRICT;
        INSERT INTO billing_policy VALUES ('',0,'{"mode":"subscription","monthlyCents":0,"taskCents":0,"stopPercent":80,"sources":[]}');
        CREATE TABLE billing_tasks (
          id TEXT PRIMARY KEY NOT NULL,
          provider TEXT NOT NULL,
          integration TEXT NOT NULL,
          source TEXT NOT NULL CHECK(source IN ('credits','overage','api')),
          month TEXT NOT NULL,
          mode TEXT NOT NULL CHECK(mode IN ('strict','monitored')),
          reserved INTEGER NOT NULL CHECK(reserved>0),
          stop_at INTEGER NOT NULL CHECK(stop_at>0),
          opened INTEGER NOT NULL,
          observed INTEGER NOT NULL,
          estimate INTEGER NOT NULL DEFAULT 0 CHECK(estimate>=0),
          stopping INTEGER NOT NULL DEFAULT 0 CHECK(stopping IN (0,1)),
          charged INTEGER CHECK(charged>=0)
        ) STRICT;
        CREATE INDEX billing_totals ON billing_tasks(provider,month,charged);
      `);
    },
  },
  {
    version: 24,
    description:
      "Shared Working State, increment 3: offers of a task to a session, the reservation they make, and a blocker's task (src/working-offers.ts, src/working-claims.ts)",
    up(db) {
      // One row per offer (docs/working-state-teams.md §4, docs/working-state-teams-specs.md M4). `session` and
      // `integration` are the session it was made to, and what a revocation is matched on. `maker` is the owner, or
      // `designated` for a session the owner designated to offer (a leader); a leader's offer keeps the leader's session, its integration, the identity its call was made with
      // (`maker_principal`) and the designation it acted under. An offer is made `pending`, or `held` when the owner
      // is asked first: `held_until` is when an unanswered held offer expires. `pending_at` and `expires_at` are set
      // once, when it becomes pending, and its expiry runs from then. `claim` is the claim that accepted it.
      //
      // Storage enforces what no code path may skip. An offer is open when it is made: for an open task of its
      // project at the task's current revision, with no active claim, in a project that isn't Off, to a session whose
      // access isn't revoked; and a leader's, under a live designation of its own in that project that grants offers,
      // where the project lets a leader offer. Its id is never reused, who it is from and to never changes, a final
      // state never changes, and it is kept as long as its task. A task has at most one pending offer, and a leader
      // at most one open offer of a task to a session. A held offer becomes pending or ends; a pending one only ends;
      // it becomes pending only while its designation is live and the project lets a leader offer. It is accepted
      // only by a claim that named it, of its task, for its session. A claim is created on a task with a pending
      // offer only for that offer's session. A request or a claim names only a pending offer made to its own session
      // for its own task, and never changes which. When a pending offer ends in any state but accepted, the pending
      // requests bound to it close as stale in that statement. A revocation, a designation's end, a project's
      // setting and an owner edit end the offers they cover in their own statement (WORK_OFFER_ENDINGS).
      // Comparisons that guard are NULL-safe, and the table has no rowid to replace a row by.
      db.exec(`
        CREATE TABLE work_offers (
          id TEXT PRIMARY KEY, task TEXT NOT NULL, project TEXT NOT NULL, revision INTEGER NOT NULL,
          session TEXT NOT NULL, integration TEXT NOT NULL,
          maker TEXT NOT NULL CHECK (maker IN ('owner', 'designated')),
          maker_session TEXT, maker_integration TEXT, maker_principal TEXT, designation TEXT,
          state TEXT NOT NULL CHECK (state IN ('held', 'pending', 'accepted', 'declined', 'withdrawn', 'expired', 'ended')),
          reason TEXT, claim TEXT,
          decision TEXT, -- the policy decision that ended it, if one did
          created_at INTEGER NOT NULL, held_until INTEGER, pending_at INTEGER, expires_at INTEGER, ended_at INTEGER,
          CHECK ((maker = 'designated') = (designation IS NOT NULL)),
          CHECK ((maker = 'designated') = (maker_session IS NOT NULL)),
          CHECK ((maker = 'designated') = (maker_integration IS NOT NULL)),
          CHECK ((maker = 'designated') = (maker_principal IS NOT NULL)),
          CHECK (held_until IS NULL OR maker = 'designated'),
          CHECK (state <> 'held' OR (held_until IS NOT NULL AND pending_at IS NULL)),
          CHECK ((pending_at IS NULL) = (expires_at IS NULL)),
          CHECK (state NOT IN ('pending', 'accepted') OR pending_at IS NOT NULL),
          CHECK ((state IN ('held', 'pending')) = (ended_at IS NULL)),
          CHECK ((state IN ('held', 'pending')) = (reason IS NULL)),
          CHECK ((state = 'accepted') = (claim IS NOT NULL)),
          CHECK (decision IS NULL OR state NOT IN ('held', 'pending'))
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX work_offers_one_pending ON work_offers(task) WHERE state = 'pending';
        CREATE UNIQUE INDEX work_offers_one_open ON work_offers(designation, task, session) WHERE state IN ('held', 'pending') AND designation IS NOT NULL;
        CREATE INDEX work_offers_task ON work_offers(task, state);
        CREATE INDEX work_offers_session ON work_offers(session, state);
        CREATE INDEX work_offers_designation ON work_offers(designation, state) WHERE designation IS NOT NULL;

        -- Every id an offer ever had, kept after the offer is deleted with its task, as work_designation_ids keeps a
        -- designation's: a later offer can't take the id of an earlier one, so a call that names an old offer can
        -- never speak for a new one.
        CREATE TABLE work_offer_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TRIGGER work_offer_ids_new BEFORE INSERT ON work_offer_ids WHEN EXISTS (SELECT 1 FROM work_offer_ids WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'An offer id is never reused.'); END;
        CREATE TRIGGER work_offer_ids_fixed BEFORE UPDATE ON work_offer_ids
          BEGIN SELECT RAISE(ABORT, 'An offer id, once used, is kept.'); END;
        CREATE TRIGGER work_offer_ids_kept BEFORE DELETE ON work_offer_ids
          BEGIN SELECT RAISE(ABORT, 'An offer id, once used, is kept.'); END;
        CREATE TRIGGER work_offers_new_id BEFORE INSERT ON work_offers
          WHEN EXISTS (SELECT 1 FROM work_offers WHERE id = NEW.id) OR EXISTS (SELECT 1 FROM work_offer_ids WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'An offer id is never reused.'); END;
        CREATE TRIGGER work_offers_id_used AFTER INSERT ON work_offers
          BEGIN INSERT INTO work_offer_ids(id) VALUES (NEW.id); END;
        CREATE TRIGGER work_offers_new_open BEFORE INSERT ON work_offers
          WHEN NEW.state NOT IN ('held', 'pending') OR (NEW.state = 'held') IS NOT (NEW.held_until IS NOT NULL)
          BEGIN SELECT RAISE(ABORT, 'An offer is pending or held when it is made.'); END;
        CREATE TRIGGER work_offers_task_ready BEFORE INSERT ON work_offers
          WHEN NOT EXISTS (SELECT 1 FROM work_tasks t WHERE t.id IS NEW.task AND t.revision IS NEW.revision
              AND json_extract(t.body, '$.project') IS NEW.project AND json_extract(t.body, '$.status') IS 'open')
            OR EXISTS (SELECT 1 FROM work_claims c WHERE c.task IS NEW.task AND c.state = 'active')
          BEGIN SELECT RAISE(ABORT, 'An offer names an open, unclaimed task of its project at the task''s current revision.'); END;
        CREATE TRIGGER work_offers_project_on BEFORE INSERT ON work_offers
          WHEN coalesce((SELECT mode FROM work_project_settings WHERE project = NEW.project), 'off') = 'off'
          BEGIN SELECT RAISE(ABORT, 'An offer is made only in a project where agents aren''t Off.'); END;
        CREATE TRIGGER work_offers_not_revoked BEFORE INSERT ON work_offers
          WHEN EXISTS (SELECT 1 FROM agent_access_revocations WHERE subject IN
            ('session:' || NEW.session, 'integration:' || NEW.integration, 'integration:' || substr(NEW.session, 1, instr(NEW.session, ':') - 1)))
          BEGIN SELECT RAISE(ABORT, 'An offer is made only to a session whose access isn''t revoked.'); END;
        CREATE TRIGGER work_offers_by_designation BEFORE INSERT ON work_offers
          WHEN NEW.maker = 'designated' AND (
            coalesce((SELECT offers FROM work_project_settings WHERE project = NEW.project), 'owner') IS NOT 'designated'
            OR NOT EXISTS (SELECT 1 FROM work_designations d WHERE d.id IS NEW.designation AND d.state = 'live' AND d.project IS NEW.project
              AND d.session IS NEW.maker_session AND EXISTS (SELECT 1 FROM json_each(d.actions) WHERE atom = 'offer')))
          BEGIN SELECT RAISE(ABORT, 'A leader''s offer is made under its own live designation, where the project lets a leader offer.'); END;
        CREATE TRIGGER work_offers_final BEFORE UPDATE ON work_offers WHEN OLD.state NOT IN ('held', 'pending')
          BEGIN SELECT RAISE(ABORT, 'An ended offer stays ended.'); END;
        CREATE TRIGGER work_offers_fixed BEFORE UPDATE OF id, task, project, revision, session, integration, maker, maker_session, maker_integration, maker_principal, designation, created_at, held_until ON work_offers
          BEGIN SELECT RAISE(ABORT, 'An offer''s identity never changes.'); END;
        CREATE TRIGGER work_offers_never_held_again BEFORE UPDATE OF state ON work_offers WHEN NEW.state = 'held' AND OLD.state IS NOT 'held'
          BEGIN SELECT RAISE(ABORT, 'A pending offer is never held again.'); END;
        -- The expiry is fixed in the one statement that makes the offer pending, and at no other time.
        CREATE TRIGGER work_offers_fixed_expiry BEFORE UPDATE OF pending_at, expires_at ON work_offers
          WHEN (NEW.pending_at IS NOT OLD.pending_at OR NEW.expires_at IS NOT OLD.expires_at)
            AND NOT (OLD.state = 'held' AND NEW.state = 'pending' AND OLD.pending_at IS NULL)
          BEGIN SELECT RAISE(ABORT, 'An offer''s expiry is fixed when it becomes pending.'); END;
        CREATE TRIGGER work_offers_released BEFORE UPDATE OF state ON work_offers
          WHEN OLD.state = 'held' AND NEW.state = 'pending' AND (
            coalesce((SELECT mode FROM work_project_settings WHERE project = OLD.project), 'off') = 'off'
            OR coalesce((SELECT offers FROM work_project_settings WHERE project = OLD.project), 'owner') IS NOT 'designated'
            OR NOT EXISTS (SELECT 1 FROM work_designations d WHERE d.id IS OLD.designation AND d.state = 'live'))
          BEGIN SELECT RAISE(ABORT, 'A held offer becomes pending only under its live designation, where the project lets a leader offer.'); END;
        CREATE TRIGGER work_offers_accepted BEFORE UPDATE OF state ON work_offers
          WHEN NEW.state = 'accepted' AND NOT (OLD.state = 'pending' AND EXISTS (SELECT 1 FROM work_claims c
            WHERE c.id IS NEW.claim AND c.offer IS OLD.id AND c.task IS OLD.task AND c.session IS OLD.session))
          BEGIN SELECT RAISE(ABORT, 'An offer is accepted only by a claim that named it.'); END;
        CREATE TRIGGER work_offers_kept BEFORE DELETE ON work_offers WHEN EXISTS (SELECT 1 FROM work_tasks WHERE id = OLD.task)
          BEGIN SELECT RAISE(ABORT, 'An offer is kept as long as its task.'); END;
        CREATE TRIGGER work_tasks_cleanup_offers AFTER DELETE ON work_tasks BEGIN
          DELETE FROM work_offers WHERE task = OLD.id;
        END;

        ALTER TABLE work_events ADD COLUMN offer TEXT;
        CREATE INDEX work_events_offer ON work_events(offer) WHERE offer IS NOT NULL;
        ALTER TABLE work_claim_requests ADD COLUMN offer TEXT;
        ALTER TABLE work_claims ADD COLUMN offer TEXT;
        CREATE INDEX work_claim_requests_offer ON work_claim_requests(offer) WHERE offer IS NOT NULL;
        CREATE TRIGGER work_claim_requests_fixed_offer BEFORE UPDATE OF offer ON work_claim_requests
          BEGIN SELECT RAISE(ABORT, 'A claim request never changes which offer it names.'); END;
        CREATE TRIGGER work_claims_fixed_offer BEFORE UPDATE OF offer ON work_claims
          BEGIN SELECT RAISE(ABORT, 'A claim never changes which offer it accepted.'); END;
        CREATE TRIGGER work_claim_requests_offer BEFORE INSERT ON work_claim_requests
          WHEN NEW.offer IS NOT NULL AND NOT EXISTS (SELECT 1 FROM work_offers o
            WHERE o.id IS NEW.offer AND o.state = 'pending' AND o.task IS NEW.task AND o.session IS NEW.session)
          BEGIN SELECT RAISE(ABORT, 'A claim request names only a pending offer made to its session for its task.'); END;
        CREATE TRIGGER work_claims_offer BEFORE INSERT ON work_claims
          WHEN NEW.offer IS NOT NULL AND NOT EXISTS (SELECT 1 FROM work_offers o
            WHERE o.id IS NEW.offer AND o.state = 'pending' AND o.task IS NEW.task AND o.session IS NEW.session)
          BEGIN SELECT RAISE(ABORT, 'A claim names only a pending offer made to its session for its task.'); END;
        -- The reservation (design §4): while an offer is pending, a claim on its task is created only for its session.
        CREATE TRIGGER work_claims_reserved BEFORE INSERT ON work_claims
          WHEN EXISTS (SELECT 1 FROM work_offers o WHERE o.task IS NEW.task AND o.state = 'pending' AND o.session IS NOT NEW.session)
          BEGIN SELECT RAISE(ABORT, 'A task reserved for one session is claimed only by that session.'); END;
        -- The backstop for every way a pending offer can end: no pending request stays bound to an ended offer.
        CREATE TRIGGER work_offers_ended_requests AFTER UPDATE OF state ON work_offers
          WHEN OLD.state = 'pending' AND NEW.state NOT IN ('pending', 'accepted') BEGIN
          INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, card, offer, decision)
            SELECT NEW.ended_at, 'claim-request-close', 'stale', 'offer-ended', '{"kind":"engine","component":"working-claims"}', r.task, r.revision, r.id, NEW.id, NEW.decision
            FROM work_claim_requests r WHERE r.offer = NEW.id AND r.state = 'pending';
          INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
            SELECT NEW.ended_at, '{"kind":"system","component":"working-claims"}', 'work-claim-request-close', r.task, 'stale', 'offer-ended'
            FROM work_claim_requests r WHERE r.offer = NEW.id AND r.state = 'pending';
          UPDATE work_claim_requests SET state = 'stale', reason = 'offer-ended', decided_at = NEW.ended_at WHERE offer = NEW.id AND state = 'pending';
        END;

        -- A structured blocker (design §5): the task a blocked holder says it waits on, on the note and on the claim.
        ALTER TABLE work_claim_notes ADD COLUMN blocked_on TEXT;
        ALTER TABLE work_claims ADD COLUMN blocked_on TEXT;

        -- Who may offer: the owner alone (the default), or a session designated to offer (the project's leader) too.
        -- The value names no role: what lets a session offer is the action its designation stored.
        ALTER TABLE work_project_settings ADD COLUMN offers TEXT NOT NULL DEFAULT 'owner' CHECK (offers IN ('owner', 'designated'));
        -- Every setting a policy decision changed, as {"<setting>": [old, new]}. Decisions recorded before have none.
        ALTER TABLE work_policy_decisions ADD COLUMN changes TEXT CHECK (changes IS NULL OR (json_valid(changes) AND json_type(changes) = 'object'));
        ${WORK_OFFER_ENDINGS.sql}
      `);
    },
  },
  {
    version: 25,
    description:
      "Shared Working State, increment 3: reviews of completion proposals, and the review settings of a project (src/working-reviews.ts, src/working-claims.ts)",
    up(db) {
      // Shared Working State, increment 3, milestone 5 (docs/working-state-teams-specs.md, M5): reviews and the
      // owner-after-review acceptance policy.
      //
      // The settings table is rebuilt, because its stored constraint admits only one acceptance policy and SQLite
      // can't change a constraint in place. Every project's settings are copied as they are; the new columns take
      // their defaults, which change nothing: reviews advise until the owner chooses the new policy. The triggers on
      // the table are recreated from their own stored text, so they are what they were. Nothing is renamed, so no
      // trigger elsewhere that reads the table is rewritten.
      const triggers = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'work_project_settings' ORDER BY name").all() as Array<{
        sql: string;
      }>;
      db.exec(`
        CREATE TABLE work_project_settings_kept_rows AS SELECT project, mode, acceptance, limits, updated_at, offers FROM work_project_settings;
        DROP TABLE work_project_settings;
        CREATE TABLE work_project_settings (
          project TEXT PRIMARY KEY,
          mode TEXT NOT NULL CHECK (mode IN ('off', 'ask', 'allow')),
          acceptance TEXT NOT NULL CHECK (acceptance IN ('owner', 'owner-after-review')),
          limits TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          offers TEXT NOT NULL DEFAULT 'owner' CHECK (offers IN ('owner', 'designated')),
          -- How separate a reviewer must be from every session that held the task, and the identity trust a verdict
          -- needs to count toward a required review.
          review_separation TEXT NOT NULL DEFAULT 'session' CHECK (review_separation IN ('session', 'integration')),
          review_trust TEXT NOT NULL DEFAULT 'corroborated' CHECK (review_trust IN ('corroborated', 'routing'))
        );
        INSERT INTO work_project_settings(project, mode, acceptance, limits, updated_at, offers)
          SELECT project, mode, acceptance, limits, updated_at, offers FROM work_project_settings_kept_rows;
        DROP TABLE work_project_settings_kept_rows;
      `);
      for (const t of triggers) db.exec(t.sql);
      // A review (design §7): one designated session's verdict on one completion proposal. Enforced here, as
      // migration 18 does for claims: an id is never reused, identity columns never change, a final state never
      // changes (so a verdict's findings and recorded trust never change), at most one active review per proposal,
      // and a review is kept as long as its task and deleted with it. A review is taken only on a pending proposal
      // of an active claim at the task's current revision, under the reviewer's own live designation that grants
      // review, by a session that isn't revoked and never held the task. A verdict is given only while the proposal
      // is still pending, and each proposal's verdicts are numbered in the order they were given. The stored review/1
      // says the verdict its row's state says, and an approval carries no blocking finding: nothing reads a verdict
      // from one and its findings from the other. work_review_ids keeps every id a review ever had, after the review
      // is deleted with its task, so a later review can't take the id of an earlier one.
      db.exec(`
        CREATE TABLE work_review_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TRIGGER work_review_ids_new BEFORE INSERT ON work_review_ids WHEN EXISTS (SELECT 1 FROM work_review_ids WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'A review id is never reused.'); END;
        CREATE TRIGGER work_review_ids_fixed BEFORE UPDATE ON work_review_ids
          BEGIN SELECT RAISE(ABORT, 'A review id, once used, is kept.'); END;
        CREATE TRIGGER work_review_ids_kept BEFORE DELETE ON work_review_ids
          BEGIN SELECT RAISE(ABORT, 'A review id, once used, is kept.'); END;

        CREATE TABLE work_reviews (
          id TEXT PRIMARY KEY, proposal TEXT NOT NULL, claim TEXT NOT NULL, task TEXT NOT NULL, project TEXT NOT NULL, revision INTEGER NOT NULL,
          session TEXT NOT NULL, integration TEXT NOT NULL, principal TEXT NOT NULL, designation TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active', 'approved', 'changes-requested', 'lapsed', 'stale', 'ended')),
          reason TEXT,
          review TEXT CHECK (review IS NULL OR (json_valid(review) AND json_type(review) = 'object')), -- review/1, as the reviewer gave it
          trust TEXT, -- the identity trust observed when the verdict was given
          verdict_seq INTEGER, -- this verdict's place among its proposal's verdicts, from 1
          taken_at INTEGER NOT NULL, lapses_at INTEGER NOT NULL, verdict_at INTEGER, ended_at INTEGER,
          decision TEXT, -- the policy decision that ended it, if one did
          CHECK ((state IN ('approved', 'changes-requested')) = (review IS NOT NULL)),
          CHECK ((review IS NULL) = (trust IS NULL)),
          CHECK ((review IS NULL) = (verdict_seq IS NULL)),
          CHECK ((review IS NULL) = (verdict_at IS NULL)),
          CHECK ((state IN ('lapsed', 'stale', 'ended')) = (ended_at IS NOT NULL)),
          CHECK ((state IN ('lapsed', 'stale', 'ended')) = (reason IS NOT NULL)),
          CHECK (decision IS NULL OR state IN ('lapsed', 'stale', 'ended'))
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX work_reviews_one_active ON work_reviews(proposal) WHERE state = 'active';
        CREATE UNIQUE INDEX work_reviews_verdict_order ON work_reviews(proposal, verdict_seq) WHERE verdict_seq IS NOT NULL;
        CREATE INDEX work_reviews_task ON work_reviews(task, state);
        CREATE INDEX work_reviews_session ON work_reviews(session, state);
        CREATE INDEX work_reviews_designation ON work_reviews(designation, state);

        CREATE TRIGGER work_reviews_new_id BEFORE INSERT ON work_reviews
          WHEN EXISTS (SELECT 1 FROM work_reviews WHERE id = NEW.id) OR EXISTS (SELECT 1 FROM work_review_ids WHERE id = NEW.id)
          BEGIN SELECT RAISE(ABORT, 'A review id is never reused.'); END;
        CREATE TRIGGER work_reviews_id_used AFTER INSERT ON work_reviews
          BEGIN INSERT INTO work_review_ids(id) VALUES (NEW.id); END;
        CREATE TRIGGER work_reviews_verdict_body BEFORE UPDATE OF state, review ON work_reviews
          WHEN NEW.review IS NOT NULL AND (
            json_extract(NEW.review, '$.schema') IS NOT 'review/1'
            OR json_extract(NEW.review, '$.verdict') IS NOT NEW.state
            OR json_type(NEW.review, '$.findings') IS NOT 'array'
            OR EXISTS (SELECT 1 FROM json_each(NEW.review, '$.findings') WHERE json_type(value, '$.blocking') NOT IN ('true', 'false') OR json_type(value, '$.blocking') IS NULL)
            OR (NEW.state = 'approved' AND EXISTS (SELECT 1 FROM json_each(NEW.review, '$.findings') WHERE json_type(value, '$.blocking') IS NOT 'false')))
          BEGIN SELECT RAISE(ABORT, 'A stored verdict is a review/1 that says what its review''s state says, and an approval has no blocking finding.'); END;
        CREATE TRIGGER work_reviews_new_active BEFORE INSERT ON work_reviews WHEN NEW.state IS NOT 'active'
          BEGIN SELECT RAISE(ABORT, 'A review is active when it is taken.'); END;
        CREATE TRIGGER work_reviews_proposal_pending BEFORE INSERT ON work_reviews
          WHEN NOT EXISTS (SELECT 1 FROM work_proposals p JOIN work_claims c ON c.id = p.claim JOIN work_tasks t ON t.id = p.task
            WHERE p.id IS NEW.proposal AND p.state = 'pending' AND p.claim IS NEW.claim AND p.task IS NEW.task AND p.revision IS NEW.revision
              AND c.state = 'active' AND c.project IS NEW.project AND t.revision IS NEW.revision AND json_extract(t.body, '$.project') IS NEW.project)
          BEGIN SELECT RAISE(ABORT, 'A review is taken on a pending proposal of an active claim, at the task''s current revision.'); END;
        CREATE TRIGGER work_reviews_by_designation BEFORE INSERT ON work_reviews
          WHEN NOT EXISTS (SELECT 1 FROM work_designations d WHERE d.id IS NEW.designation AND d.state = 'live' AND d.project IS NEW.project
            AND d.session IS NEW.session AND EXISTS (SELECT 1 FROM json_each(d.actions) WHERE atom = 'review'))
          BEGIN SELECT RAISE(ABORT, 'A review is taken under the reviewer''s own live designation that grants review.'); END;
        CREATE TRIGGER work_reviews_not_revoked BEFORE INSERT ON work_reviews
          WHEN EXISTS (SELECT 1 FROM agent_access_revocations WHERE subject IN
            ('session:' || NEW.session, 'integration:' || NEW.integration, 'integration:' || substr(NEW.session, 1, instr(NEW.session, ':') - 1)))
          BEGIN SELECT RAISE(ABORT, 'A review is taken only by a session whose access isn''t revoked.'); END;
        CREATE TRIGGER work_reviews_not_a_holder BEFORE INSERT ON work_reviews
          WHEN EXISTS (SELECT 1 FROM work_claims c WHERE c.task IS NEW.task AND c.session IS NEW.session)
          BEGIN SELECT RAISE(ABORT, 'A session that held a task never reviews it.'); END;
        CREATE TRIGGER work_reviews_final BEFORE UPDATE ON work_reviews WHEN OLD.state IS NOT 'active'
          BEGIN SELECT RAISE(ABORT, 'A decided or ended review never changes.'); END;
        CREATE TRIGGER work_reviews_fixed BEFORE UPDATE OF id, proposal, claim, task, project, revision, session, integration, principal, designation, taken_at, lapses_at ON work_reviews
          BEGIN SELECT RAISE(ABORT, 'A review''s identity never changes.'); END;
        CREATE TRIGGER work_reviews_verdict BEFORE UPDATE OF state ON work_reviews
          WHEN NEW.state IN ('approved', 'changes-requested') AND (
            (SELECT state FROM work_proposals WHERE id = NEW.proposal) IS NOT 'pending'
            OR NEW.verdict_seq IS NOT 1 + (SELECT count(*) FROM work_reviews v WHERE v.proposal = NEW.proposal AND v.verdict_seq IS NOT NULL))
          BEGIN SELECT RAISE(ABORT, 'A verdict is given on a pending proposal, and is the next of its proposal''s verdicts.'); END;
        CREATE TRIGGER work_reviews_kept BEFORE DELETE ON work_reviews WHEN EXISTS (SELECT 1 FROM work_tasks WHERE id = OLD.task)
          BEGIN SELECT RAISE(ABORT, 'A review is kept as long as its task.'); END;
        CREATE TRIGGER work_tasks_cleanup_reviews AFTER DELETE ON work_tasks BEGIN
          DELETE FROM work_reviews WHERE task = OLD.id;
        END;
        ALTER TABLE work_events ADD COLUMN review TEXT;
        CREATE INDEX work_events_review ON work_events(review) WHERE review IS NOT NULL;
        ${WORK_REVIEW_ENDINGS}
      `);
    },
  },
  {
    version: 26,
    description: "Keep pending native question answers and their queue receipts across restarts",
    up(db) {
      // Owner answers are not agent messages. Never expose them to other agents or replay them on recovery.
      db.exec(`CREATE TABLE codex_question_receipts (
        thread TEXT NOT NULL, call TEXT NOT NULL, request TEXT NOT NULL UNIQUE,
        submitted INTEGER NOT NULL, updated INTEGER NOT NULL, card TEXT NOT NULL,
        PRIMARY KEY(thread, call)
      )`);
    },
  },
  {
    version: 27,
    description: "Optional project first contact, manual pair exceptions and journal consent evidence",
    up(db) {
      db.exec(`
        CREATE TABLE agent_contact_consents (
          root TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('git','folder')),
          registered_at INTEGER, identity TEXT NOT NULL, revision TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL, PRIMARY KEY(root,kind),
          CHECK ((kind='folder') = (registered_at IS NOT NULL))
        );
        CREATE TABLE agent_pair_manual (
          session_a TEXT NOT NULL, session_b TEXT NOT NULL, created_at INTEGER NOT NULL,
          revision TEXT NOT NULL, PRIMARY KEY(session_a,session_b), CHECK(session_a<session_b)
        );
        ALTER TABLE agent_messages ADD COLUMN contact_grant TEXT;
        ALTER TABLE agent_messages ADD COLUMN contact_interval TEXT;
        ALTER TABLE agent_messages ADD COLUMN contact_context TEXT;
        -- Existing held rows keep their own decisions. Give opposite directions the same interval.
        UPDATE agent_messages AS m SET contact_interval=(
          SELECT h.id FROM agent_messages h WHERE h.state='held' AND
            ((h.from_agent=m.from_agent AND h.from_session=m.from_session AND h.to_agent=m.to_agent AND h.to_session=m.to_session)
            OR (h.from_agent=m.to_agent AND h.from_session=m.to_session AND h.to_agent=m.from_agent AND h.to_session=m.from_session))
          ORDER BY h.created_at,h.id LIMIT 1
        ) WHERE m.state='held';
      `);
    },
  },
  {
    version: 28,
    description:
      "Workbench workstreams, increment W1: the owner's workstreams, task placements and top-session choices under one organization revision (src/workstreams.ts)",
    up(db) {
      // The owner's organization of the Workbench (docs/workbench-workstreams-and-board-transition.md). It is display
      // only: nothing that authorizes, bills, messages, claims or assigns a role reads these tables, and they hold no
      // task record and no session record. Storage enforces what no code path may skip. The organization revision
      // only moves to the next. A workstream keeps its id and project and is archived, never deleted, so an id is
      // never reused and a rename or a reused name retargets nothing. Active workstreams of a project have distinct
      // names and positions; an archived one keeps its own. Placements and session choices are appended, never
      // changed or removed: the newest row for a subject is the owner's choice, and the earlier ones are its history.
      // A task is placed only in an active workstream of the project in its own placement key, and a session only
      // in an active workstream. '' is the scope of work that has no project.
      db.exec(`
        CREATE TABLE workstream_revision (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          revision INTEGER NOT NULL CHECK (revision >= 0)
        );
        INSERT INTO workstream_revision(singleton, revision) VALUES (1, 0);
        CREATE TRIGGER workstream_revision_next BEFORE UPDATE ON workstream_revision
          WHEN NEW.singleton IS NOT OLD.singleton OR NEW.revision IS NOT OLD.revision + 1
          BEGIN SELECT RAISE(ABORT, 'The organization revision only moves to the next.'); END;
        CREATE TRIGGER workstream_revision_kept BEFORE DELETE ON workstream_revision
          BEGIN SELECT RAISE(ABORT, 'The organization revision is kept.'); END;

        CREATE TABLE workstreams (
          id TEXT PRIMARY KEY,               -- a UUID the engine made
          project TEXT NOT NULL,             -- the engine's project id; '' for work with no project
          name TEXT NOT NULL CHECK (name <> ''),
          position INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active', 'archived')),
          revision INTEGER NOT NULL,         -- the organization revision that last changed it
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER,
          CHECK ((state = 'archived') = (archived_at IS NOT NULL))
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX workstreams_active_name ON workstreams(project, name) WHERE state = 'active';
        CREATE UNIQUE INDEX workstreams_active_position ON workstreams(project, position) WHERE state = 'active';
        CREATE TRIGGER workstreams_fixed BEFORE UPDATE OF id, project, created_at ON workstreams
          BEGIN SELECT RAISE(ABORT, 'A workstream''s id and project never change.'); END;
        CREATE TRIGGER workstreams_kept BEFORE DELETE ON workstreams
          BEGIN SELECT RAISE(ABORT, 'A workstream is archived, never deleted.'); END;

        -- The key is the task's own project, id and creation time when placed. task_revision is the task's revision
        -- then: a later revision in another project ends the placement for good (src/workstreams.ts).
        CREATE TABLE workstream_task_placements (
          seq INTEGER PRIMARY KEY,
          project TEXT NOT NULL, task TEXT NOT NULL, task_created_at INTEGER NOT NULL,
          task_revision INTEGER NOT NULL,
          workstream TEXT,                   -- NULL: the owner cleared it, back to the project's default plan
          milestone TEXT NOT NULL DEFAULT '',
          revision INTEGER NOT NULL, at INTEGER NOT NULL,
          CHECK (workstream IS NOT NULL OR milestone = '')
        );
        CREATE INDEX workstream_task_placements_key ON workstream_task_placements(project, task, task_created_at, seq);
        CREATE TRIGGER workstream_task_placements_target BEFORE INSERT ON workstream_task_placements
          WHEN NEW.workstream IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.id = NEW.workstream AND w.project = NEW.project AND w.state = 'active')
          BEGIN SELECT RAISE(ABORT, 'A task is placed in an active workstream of its own project.'); END;
        CREATE TRIGGER workstream_task_placements_fixed BEFORE UPDATE ON workstream_task_placements
          BEGIN SELECT RAISE(ABORT, 'A placement is history: it never changes.'); END;
        CREATE TRIGGER workstream_task_placements_kept BEFORE DELETE ON workstream_task_placements
          BEGIN SELECT RAISE(ABORT, 'A placement is history: it is kept.'); END;

        -- A top-level session's key ("<integration>:<id>", whatever its provider) and the owner's target for it.
        -- 'automatic' records that the owner cleared the choice.
        CREATE TABLE workstream_session_choices (
          seq INTEGER PRIMARY KEY,
          session TEXT NOT NULL,
          target TEXT NOT NULL CHECK (target IN ('workstream', 'general', 'unassigned', 'automatic')),
          workstream TEXT, project TEXT,
          revision INTEGER NOT NULL, at INTEGER NOT NULL,
          CHECK ((target = 'workstream') = (workstream IS NOT NULL)),
          CHECK ((target = 'general') = (project IS NOT NULL)),
          CHECK (project IS NULL OR project <> '')
        );
        CREATE INDEX workstream_session_choices_session ON workstream_session_choices(session, seq);
        CREATE TRIGGER workstream_session_choices_target BEFORE INSERT ON workstream_session_choices
          WHEN NEW.workstream IS NOT NULL AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.id = NEW.workstream AND w.state = 'active')
          BEGIN SELECT RAISE(ABORT, 'A session is placed in an active workstream.'); END;
        CREATE TRIGGER workstream_session_choices_fixed BEFORE UPDATE ON workstream_session_choices
          BEGIN SELECT RAISE(ABORT, 'A session choice is history: it never changes.'); END;
        CREATE TRIGGER workstream_session_choices_kept BEFORE DELETE ON workstream_session_choices
          BEGIN SELECT RAISE(ABORT, 'A session choice is history: it is kept.'); END;
      `);
    },
  },
  {
    version: 29,
    description:
      "Workbench workstreams, increment W2: verified checkout bindings by generation, and the automatic session placements made through them (src/workstreams.ts)",
    up(db) {
      // Display only, as the tables of 28 are. A binding ties one verified Git checkout to a workstream of the
      // checkout's own project. It keeps its id; each bind or rebind is a generation whose facts never change. A
      // generation is active (it matches), inactive (kept, matching nothing, with the reason) or retired (ended by
      // an unbind or a rebind, for good). A checkout has at most one active binding, and a binding at most one
      // generation that isn't retired. Archiving a workstream suspends its active bindings here, in storage, and
      // only an active workstream's binding is ever active.
      //
      // The rows of one root, under every id and in every state, are that path's history, in the order they were bound
      // (bound_revision). The newest of them says which checkout the path was last bound to, however it ended. That
      // another checkout was seen there since is kept as its reason, 'changed', which outlives an unbind.
      //
      // A root with no binding yet has one sighting instead: the first checkout the engine verified there, and whether
      // it has verified another there since, for good. Its first binding is bounded by that. It is evidence only: no
      // session, no time and no suggestion is kept with it.
      //
      // A match is the one automatic placement a session ever gets: the binding generation that was live when the
      // engine verified the session's folder in its checkout, and that generation's workstream. It is never changed
      // or removed, whatever becomes of the checkout or the binding, and never made while the owner's own choice for
      // the session stands.
      db.exec(`
        CREATE TABLE workstream_bindings (
          id TEXT NOT NULL,                  -- a UUID the engine made; a rebind keeps it
          generation INTEGER NOT NULL CHECK (generation >= 1),
          workstream TEXT NOT NULL,
          project TEXT NOT NULL CHECK (project <> ''),  -- the checkout's canonical Git project, the workstream's own
          root TEXT NOT NULL,                -- the checkout's canonical root
          identity TEXT NOT NULL,            -- its folders and their file-system identities, as the owner bound it
          -- No session that began earlier is matched: when the checkout was made, or when the owner confirmed it at a
          -- path another checkout was bound or seen at before.
          since INTEGER NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active', 'inactive', 'retired')),
          reason TEXT CHECK (reason IN ('archived', 'missing', 'changed', 'reassigned')),
          revision INTEGER NOT NULL,         -- the organization revision that last changed it
          bound_revision INTEGER NOT NULL,   -- the organization revision that bound it
          bound_at INTEGER NOT NULL, ended_at INTEGER,
          PRIMARY KEY (id, generation),
          CHECK (CASE state WHEN 'active' THEN reason IS NULL WHEN 'inactive' THEN reason IS NOT NULL ELSE reason IS NULL OR reason = 'changed' END),
          CHECK ((state = 'retired') = (ended_at IS NOT NULL))
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX workstream_bindings_history ON workstream_bindings(root, bound_revision);
        CREATE UNIQUE INDEX workstream_bindings_root ON workstream_bindings(root) WHERE state = 'active';
        CREATE UNIQUE INDEX workstream_bindings_current ON workstream_bindings(id) WHERE state <> 'retired';
        CREATE INDEX workstream_bindings_workstream ON workstream_bindings(workstream, state);
        CREATE TRIGGER workstream_bindings_target BEFORE INSERT ON workstream_bindings
          WHEN NEW.state <> 'active'
            OR NEW.generation IS NOT (SELECT coalesce(max(b.generation), 0) + 1 FROM workstream_bindings b WHERE b.id = NEW.id)
            OR NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.id = NEW.workstream AND w.project = NEW.project AND w.state = 'active')
          BEGIN SELECT RAISE(ABORT, 'A checkout is bound at the next generation, to an active workstream of its own project.'); END;
        CREATE TRIGGER workstream_bindings_fixed
          BEFORE UPDATE OF id, generation, workstream, project, root, identity, since, bound_revision, bound_at ON workstream_bindings
          BEGIN SELECT RAISE(ABORT, 'A binding generation''s facts never change.'); END;
        -- A retired generation takes one thing more, once: that another checkout was seen at its root.
        CREATE TRIGGER workstream_bindings_state BEFORE UPDATE ON workstream_bindings
          WHEN (OLD.state = 'retired' AND NOT (
              NEW.state = 'retired' AND OLD.reason IS NULL AND NEW.reason IS 'changed' AND NEW.ended_at IS OLD.ended_at
            ))
            OR (NEW.state = 'active' AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.id = NEW.workstream AND w.state = 'active'))
          BEGIN SELECT RAISE(ABORT, 'A retired binding stays retired, and only an active workstream''s binding is active.'); END;
        CREATE TRIGGER workstream_bindings_kept BEFORE DELETE ON workstream_bindings
          BEGIN SELECT RAISE(ABORT, 'A binding is retired, never deleted.'); END;
        CREATE TRIGGER workstream_bindings_archived AFTER UPDATE OF state ON workstreams
          WHEN NEW.state = 'archived' AND OLD.state = 'active'
          BEGIN
            UPDATE workstream_bindings SET state = 'inactive', reason = 'archived', revision = NEW.revision
            WHERE workstream = NEW.id AND state = 'active';
          END;

        CREATE TABLE workstream_sightings (
          root TEXT PRIMARY KEY,             -- a checkout's canonical root, verified while nothing was ever bound there
          identity TEXT NOT NULL,            -- the first checkout verified there
          changed INTEGER NOT NULL CHECK (changed IN (0, 1))  -- 1: another checkout was verified there since
        ) WITHOUT ROWID;
        CREATE TRIGGER workstream_sightings_fixed BEFORE UPDATE ON workstream_sightings
          WHEN NEW.root IS NOT OLD.root OR NEW.identity IS NOT OLD.identity OR NEW.changed < OLD.changed
          BEGIN SELECT RAISE(ABORT, 'A sighting only takes that another checkout was seen, for good.'); END;
        CREATE TRIGGER workstream_sightings_kept BEFORE DELETE ON workstream_sightings
          BEGIN SELECT RAISE(ABORT, 'A sighting is history: it is kept.'); END;

        CREATE TABLE workstream_session_matches (
          session TEXT PRIMARY KEY,          -- a top-level session's key
          binding TEXT NOT NULL, generation INTEGER NOT NULL,
          workstream TEXT NOT NULL, project TEXT NOT NULL,
          revision INTEGER NOT NULL, at INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE INDEX workstream_session_matches_binding ON workstream_session_matches(binding, generation);
        CREATE TRIGGER workstream_session_matches_source BEFORE INSERT ON workstream_session_matches
          WHEN NOT EXISTS (
              SELECT 1 FROM workstream_bindings b
              WHERE b.id = NEW.binding AND b.generation = NEW.generation AND b.workstream = NEW.workstream
                AND b.project = NEW.project AND b.state = 'active'
            )
            OR coalesce(
              (SELECT c.target FROM workstream_session_choices c WHERE c.session = NEW.session ORDER BY c.seq DESC LIMIT 1), 'automatic'
            ) <> 'automatic'
          BEGIN SELECT RAISE(ABORT, 'A session is matched through an active binding, and never over the owner''s choice.'); END;
        CREATE TRIGGER workstream_session_matches_fixed BEFORE UPDATE ON workstream_session_matches
          BEGIN SELECT RAISE(ABORT, 'A match is history: it never changes.'); END;
        CREATE TRIGGER workstream_session_matches_kept BEFORE DELETE ON workstream_session_matches
          BEGIN SELECT RAISE(ABORT, 'A match is history: it is kept.'); END;
      `);
    },
  },
  {
    version: 30,
    description: "Workbench workstreams, increment W3: receipts of the browser groupings the owner imported (src/workstreams.ts)",
    up(db) {
      // Display only, as the tables of 28 and 29 are. A receipt is written in the transaction of the import it records,
      // and never changes: what each group and each entry came to. The placements themselves are rows of 28's tables.
      //
      // A group's row with a workstream is also the accepted mapping of that project and label to an immutable id. The
      // newest one for a label is the one that holds, whatever the workstream is named since. Nothing of the browser's
      // own text is kept but its digest: no source, no entry that couldn't be read, and only exact keys and labels.
      db.exec(`
        CREATE TABLE workstream_imports (
          id TEXT PRIMARY KEY,               -- the digest the owner confirmed: one request, at one organization revision
          format TEXT NOT NULL,
          source TEXT NOT NULL,              -- a digest of what the source said, in one order
          decisions TEXT NOT NULL,           -- a digest of the owner's decisions
          expected_revision INTEGER NOT NULL CHECK (expected_revision >= 0),
          revision INTEGER NOT NULL,         -- the organization revision it left: the same one when it changed nothing
          at INTEGER NOT NULL,
          CHECK (revision IN (expected_revision, expected_revision + 1))
        ) WITHOUT ROWID;
        CREATE TRIGGER workstream_imports_fixed BEFORE UPDATE ON workstream_imports
          BEGIN SELECT RAISE(ABORT, 'An import receipt never changes.'); END;
        CREATE TRIGGER workstream_imports_kept BEFORE DELETE ON workstream_imports
          BEGIN SELECT RAISE(ABORT, 'An import receipt is kept.'); END;

        CREATE TABLE workstream_import_groups (
          seq INTEGER PRIMARY KEY,
          receipt TEXT NOT NULL,
          project TEXT NOT NULL, name TEXT NOT NULL CHECK (name <> ''),
          outcome TEXT NOT NULL CHECK (outcome IN ('created', 'used', 'skipped')),
          reason TEXT, workstream TEXT,
          UNIQUE (receipt, project, name),
          CHECK ((outcome = 'skipped') = (workstream IS NULL))
        );
        CREATE INDEX workstream_import_groups_mapping ON workstream_import_groups(project, name, seq);
        CREATE TRIGGER workstream_import_groups_target BEFORE INSERT ON workstream_import_groups
          WHEN NOT EXISTS (SELECT 1 FROM workstream_imports i WHERE i.id = NEW.receipt)
            OR (NEW.workstream IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.id = NEW.workstream AND w.project = NEW.project AND w.state = 'active'))
          BEGIN SELECT RAISE(ABORT, 'An imported group maps to an active workstream of its own project.'); END;
        CREATE TRIGGER workstream_import_groups_fixed BEFORE UPDATE ON workstream_import_groups
          BEGIN SELECT RAISE(ABORT, 'An import receipt never changes.'); END;
        CREATE TRIGGER workstream_import_groups_kept BEFORE DELETE ON workstream_import_groups
          BEGIN SELECT RAISE(ABORT, 'An import receipt is kept.'); END;

        -- A task by its placement key, the text of [project, id, createdAt], or a session by its key. 'placed' with no
        -- workstream is a session set to Unassigned.
        CREATE TABLE workstream_import_entries (
          receipt TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('task', 'session')),
          subject TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('placed', 'same', 'kept', 'skipped', 'unavailable')),
          reason TEXT, workstream TEXT,
          PRIMARY KEY (receipt, kind, subject),
          CHECK (workstream IS NULL OR outcome IN ('placed', 'same'))
        ) WITHOUT ROWID;
        CREATE TRIGGER workstream_import_entries_receipt BEFORE INSERT ON workstream_import_entries
          WHEN NOT EXISTS (SELECT 1 FROM workstream_imports i WHERE i.id = NEW.receipt)
          BEGIN SELECT RAISE(ABORT, 'An imported entry belongs to a receipt.'); END;
        CREATE TRIGGER workstream_import_entries_fixed BEFORE UPDATE ON workstream_import_entries
          BEGIN SELECT RAISE(ABORT, 'An import receipt never changes.'); END;
        CREATE TRIGGER workstream_import_entries_kept BEFORE DELETE ON workstream_import_entries
          BEGIN SELECT RAISE(ABORT, 'An import receipt is kept.'); END;
      `);
    },
  },
  {
    version: 31,
    description: "Workbench grouping decisions and compensating changes",
    up(db) {
      db.exec(`
 CREATE TABLE workstream_batches (
 fingerprint TEXT PRIMARY KEY NOT NULL, request_hash TEXT NOT NULL, project TEXT NOT NULL,
 revision INTEGER NOT NULL UNIQUE, at INTEGER NOT NULL,
 outcome TEXT NOT NULL CHECK(json_valid(outcome) AND json_type(outcome)='object'
 AND json_type(outcome,'$.pins') IS 'array' AND json_type(outcome,'$.streams') IS 'array'),
 undo_of TEXT REFERENCES workstream_batches(fingerprint)
 );
 CREATE INDEX workstream_batches_undo ON workstream_batches(undo_of);
 CREATE INDEX workstream_batches_project ON workstream_batches(project,revision);
 CREATE TRIGGER workstream_batches_inverse BEFORE INSERT ON workstream_batches
 WHEN NEW.undo_of IS NOT NULL AND NOT EXISTS(SELECT 1 FROM workstream_batches WHERE fingerprint=NEW.undo_of AND project=NEW.project AND undo_of IS NULL)
 BEGIN SELECT RAISE(ABORT,'Undo must name an original batch in this project.'); END;
 CREATE TRIGGER workstream_batches_fixed BEFORE UPDATE ON workstream_batches BEGIN SELECT RAISE(ABORT,'A grouping decision is history.'); END;
 CREATE TRIGGER workstream_batches_kept BEFORE DELETE ON workstream_batches BEGIN SELECT RAISE(ABORT,'A grouping decision is kept.'); END;
 `);
    },
  },
  {
    version: 32,
    description: "Owner-controlled initiative publications, self-associations and intake receipts",
    up(db) {
      db.exec(`
CREATE TABLE initiative_roots (
 root TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 1, incarnation TEXT,
 mode TEXT NOT NULL DEFAULT 'off' CHECK(mode IN ('off','suggest','auto-join','autonomous')),
 policy INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE initiative_publications (
 revision INTEGER PRIMARY KEY, incarnation TEXT NOT NULL, policy INTEGER NOT NULL,
 stream TEXT NOT NULL REFERENCES workstreams(id), spelling TEXT NOT NULL,
 audience TEXT NOT NULL CHECK(json_type(audience)='array'), ended INTEGER
);
CREATE UNIQUE INDEX initiative_public_stream ON initiative_publications(stream) WHERE ended IS NULL;
CREATE TABLE initiative_audience (
 recipient TEXT PRIMARY KEY, publication INTEGER NOT NULL
);
CREATE TABLE workstream_initiative_names (
 incarnation TEXT NOT NULL, normalized TEXT NOT NULL, ambiguous INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(incarnation,normalized)
);
CREATE TABLE workstream_initiative_members (
 incarnation TEXT NOT NULL, normalized TEXT NOT NULL, stream TEXT NOT NULL REFERENCES workstreams(id),
 spelling TEXT NOT NULL, alias INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(incarnation,normalized,stream,spelling),
 FOREIGN KEY(incarnation,normalized) REFERENCES workstream_initiative_names
);
CREATE TABLE initiative_intake (
 actor TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL UNIQUE,
 incarnation TEXT NOT NULL, action TEXT NOT NULL, outcome TEXT NOT NULL, at INTEGER NOT NULL,
 PRIMARY KEY(actor,request)
);
CREATE TABLE initiative_proposals (
 receipt TEXT PRIMARY KEY REFERENCES initiative_intake(receipt), incarnation TEXT NOT NULL, session TEXT NOT NULL,
 integration TEXT NOT NULL, provider TEXT NOT NULL, policy INTEGER NOT NULL, label TEXT NOT NULL, normalized TEXT NOT NULL,
 stream TEXT REFERENCES workstreams(id), state TEXT NOT NULL, expires INTEGER NOT NULL, revision INTEGER NOT NULL
);
CREATE UNIQUE INDEX initiative_pending ON initiative_proposals(incarnation,session,normalized) WHERE state='pending';
CREATE TABLE initiative_associations (
 receipt TEXT PRIMARY KEY REFERENCES initiative_intake(receipt), incarnation TEXT NOT NULL, session TEXT NOT NULL,
 integration TEXT NOT NULL, provider TEXT NOT NULL, policy INTEGER NOT NULL, stream TEXT NOT NULL REFERENCES workstreams(id),
 origin TEXT NOT NULL, revision INTEGER NOT NULL, ended TEXT, ended_at INTEGER
);
CREATE UNIQUE INDEX initiative_one ON initiative_associations(session) WHERE ended IS NULL;
CREATE UNIQUE INDEX initiative_created ON initiative_associations(session,incarnation) WHERE origin='start';
CREATE TABLE initiative_suppression (
 incarnation TEXT NOT NULL, session TEXT NOT NULL, revision INTEGER NOT NULL, suppressed INTEGER NOT NULL,
 PRIMARY KEY(incarnation,session)
);
-- Permanent owner-history lookup, including superseded project incarnations.
CREATE TABLE initiative_incarnations (incarnation TEXT PRIMARY KEY, root TEXT NOT NULL, generation INTEGER NOT NULL, UNIQUE(root,generation));
CREATE VIEW initiative_protected AS
 SELECT root,session,incarnation FROM initiative_incarnations JOIN (
 SELECT session,incarnation FROM initiative_associations WHERE ended IS NULL
 UNION SELECT session,incarnation FROM initiative_proposals WHERE state='pending'
 UNION SELECT session,incarnation FROM initiative_suppression WHERE suppressed=1
 ) USING(incarnation);
CREATE TRIGGER initiative_publication_fixed BEFORE UPDATE ON initiative_publications
 WHEN NEW.revision<>OLD.revision OR NEW.incarnation<>OLD.incarnation OR NEW.policy<>OLD.policy
 OR NEW.stream<>OLD.stream OR NEW.spelling<>OLD.spelling OR NEW.audience<>OLD.audience OR OLD.ended IS NOT NULL OR NEW.ended IS NULL
 BEGIN SELECT RAISE(ABORT,'Immutable publication'); END;
CREATE TRIGGER initiative_publication_kept BEFORE DELETE ON initiative_publications BEGIN SELECT RAISE(ABORT,'Immutable publication'); END;
CREATE TRIGGER initiative_superseded AFTER UPDATE OF ended ON initiative_associations
 WHEN OLD.ended IS NULL AND NEW.ended IS NOT NULL BEGIN
 INSERT INTO initiative_suppression VALUES(NEW.incarnation,NEW.session,NEW.ended_at,1)
 ON CONFLICT(incarnation,session) DO UPDATE SET revision=excluded.revision,suppressed=1;
 END;
CREATE TRIGGER initiative_policy_change AFTER UPDATE OF policy ON initiative_roots BEGIN
 UPDATE initiative_audience SET publication=NEW.policy WHERE recipient IN
 (SELECT j.value FROM initiative_publications p,json_each(p.audience) j WHERE p.incarnation=OLD.incarnation AND p.ended IS NULL);
 UPDATE initiative_publications SET ended=NEW.policy WHERE incarnation=OLD.incarnation AND ended IS NULL;
 UPDATE initiative_proposals SET state='withdrawn',revision=NEW.policy WHERE incarnation=OLD.incarnation AND state='pending';
 UPDATE initiative_associations SET ended='policy',ended_at=NEW.policy
 WHERE incarnation=OLD.incarnation AND ended IS NULL AND (NEW.mode='off' OR NEW.incarnation IS NOT OLD.incarnation);
 END;
CREATE TRIGGER initiative_archive BEFORE UPDATE OF state ON workstreams
 WHEN NEW.state='archived' AND (EXISTS(SELECT 1 FROM initiative_associations WHERE stream=NEW.id AND ended IS NULL)
 OR EXISTS(SELECT 1 FROM initiative_proposals WHERE stream=NEW.id AND state='pending'))
 BEGIN SELECT RAISE(ABORT,'Resolve initiative assignments before archiving.'); END;
CREATE TRIGGER initiative_spelling AFTER UPDATE OF name,state ON workstreams
 WHEN OLD.name<>NEW.name OR OLD.state<>NEW.state BEGIN
 UPDATE initiative_audience SET publication=NEW.revision WHERE recipient IN
 (SELECT j.value FROM initiative_publications p,json_each(p.audience) j WHERE p.stream=NEW.id AND p.ended IS NULL);
 UPDATE initiative_publications SET ended=NEW.revision WHERE stream=NEW.id AND ended IS NULL;
 UPDATE workstream_initiative_members SET alias=1 WHERE stream=NEW.id;
 UPDATE initiative_proposals SET state='superseded',revision=NEW.revision WHERE stream=NEW.id AND state='pending';
 END;
CREATE TRIGGER initiative_intake_fixed BEFORE UPDATE ON initiative_intake BEGIN SELECT RAISE(ABORT,'Immutable receipt'); END;
CREATE TRIGGER initiative_intake_kept BEFORE DELETE ON initiative_intake BEGIN SELECT RAISE(ABORT,'Immutable receipt'); END;
`);
      seedUnverifiedNames(db);
      for (const [event, prefix] of [
        ["INSERT", "NEW"],
        ["DELETE", "OLD"],
      ])
        db.exec(`
CREATE TRIGGER initiative_boundary_${event} AFTER ${event} ON agent_project_folders
 BEGIN
 INSERT OR IGNORE INTO initiative_roots(root) VALUES(${prefix}.root);
 UPDATE workstream_revision SET revision=revision+1 WHERE EXISTS (SELECT 1 FROM initiative_roots WHERE root=${prefix}.root AND policy>0);
 INSERT INTO audit_log(at,actor,action,subject,outcome,reason)
 SELECT unixepoch()*1000,'{"kind":"system","component":"initiatives"}','initiative-boundary',root,'off',
 json_object('old',mode,'incarnation',incarnation,'revision',(SELECT revision FROM workstream_revision))
 FROM initiative_roots WHERE root=${prefix}.root AND policy>0;
 UPDATE initiative_roots SET generation=generation+1,incarnation=NULL,mode='off',policy=CASE WHEN policy>0 THEN (SELECT revision FROM workstream_revision) ELSE 0 END
 WHERE root=${prefix}.root;
 END;`);
      for (const table of ["choices", "matches"])
        db.exec(`
CREATE TRIGGER initiative_displaced_${table} AFTER INSERT ON workstream_session_${table} BEGIN
 UPDATE initiative_associations SET ended='displaced',ended_at=NEW.revision WHERE session=NEW.session AND ended IS NULL;
 UPDATE initiative_proposals SET state='superseded',revision=NEW.revision WHERE session=NEW.session AND state='pending';
 END;`);
    },
  },
  {
    version: 33,
    description: "Explicit designation scopes and versioned task delegation",
    up(db) {
      db.exec(`
        ALTER TABLE work_designations ADD COLUMN scope TEXT NOT NULL DEFAULT '';
        ALTER TABLE work_designations ADD COLUMN scope_identity TEXT;
        DROP INDEX work_designations_one_live;
        DROP INDEX work_designations_one_exclusive;
        DROP TRIGGER work_designations_one_holder;
        CREATE UNIQUE INDEX work_designations_one_live ON work_designations(project,scope,session,role) WHERE state='live';
        CREATE UNIQUE INDEX work_designations_one_exclusive ON work_designations(project,scope,role) WHERE state='live' AND exclusive=1;
        CREATE TRIGGER work_designations_one_holder BEFORE INSERT ON work_designations
          WHEN EXISTS (SELECT 1 FROM work_designations d, json_each(d.actions) held, work_roles r
            WHERE r.id IS NEW.role AND d.project IS NEW.project AND d.scope IS NEW.scope AND d.state = 'live' AND (r.exclusive = 1 OR d.exclusive = 1)
              AND held.atom IN (SELECT atom FROM json_each(r.actions)))
          BEGIN SELECT RAISE(ABORT, 'An exclusive action has one live holder in a project scope.'); END;
        CREATE TRIGGER work_scope_fixed BEFORE UPDATE OF scope,scope_identity ON work_designations
          BEGIN SELECT RAISE(ABORT,'Designation scope is fixed.'); END;
        CREATE TRIGGER work_scope_valid BEFORE INSERT ON work_designations
          WHEN (NEW.scope='' AND NEW.scope_identity IS NOT NULL) OR (NEW.scope<>'' AND
            (NEW.scope_identity IS NULL OR NOT EXISTS (SELECT 1 FROM workstreams WHERE id=NEW.scope AND state='active' AND project=NEW.project)))
          BEGIN SELECT RAISE(ABORT,'Unavailable delegation scope.'); END;

        -- A ledger generation survives edits but never deletion, including same-millisecond recreation.
        CREATE TABLE work_task_scopes(
          task TEXT PRIMARY KEY, generation TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-'||hex(randomblob(2))||'-'||hex(randomblob(2))||'-'||hex(randomblob(6)))),
          version INTEGER NOT NULL DEFAULT 0, scope TEXT NOT NULL DEFAULT '', identity TEXT, suspended INTEGER NOT NULL DEFAULT 0,
          CHECK((scope='' AND suspended=0 AND identity IS NULL) OR (scope<>'' AND identity IS NOT NULL AND suspended IN (0,1))));
        INSERT INTO work_task_scopes(task) SELECT id FROM work_tasks;
        CREATE INDEX work_scope_members ON work_task_scopes(scope,suspended);
        CREATE TRIGGER work_scope_birth AFTER INSERT ON work_tasks BEGIN INSERT INTO work_task_scopes(task) VALUES(NEW.id); END;
        CREATE TRIGGER work_scope_delete AFTER DELETE ON work_tasks BEGIN DELETE FROM work_task_scopes WHERE task=OLD.id; END;
        CREATE TABLE work_delegations(
          generation TEXT NOT NULL, version INTEGER NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL,
          project TEXT, scope TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
          PRIMARY KEY(generation,version));
        -- Version zero captures the current revision at migration, not a reconstructed origin.
        INSERT INTO work_delegations
          SELECT s.generation,0,t.id,t.revision,json_extract(t.body,'$.project'),'','baseline',t.updated_at
          FROM work_tasks t JOIN work_task_scopes s ON s.task=t.id;
        CREATE TRIGGER work_scope_origin AFTER INSERT ON work_task_scopes BEGIN
          INSERT INTO work_delegations
            SELECT NEW.generation,0,id,revision,json_extract(body,'$.project'),'','initial',created_at FROM work_tasks WHERE id=NEW.task;
        END;
        CREATE TRIGGER work_scope_immutable BEFORE UPDATE ON work_delegations
          BEGIN SELECT RAISE(ABORT,'Delegation history is append-only.'); END;
        CREATE TRIGGER work_scope_retain BEFORE DELETE ON work_delegations
          BEGIN SELECT RAISE(ABORT,'Delegation history is append-only.'); END;
        CREATE TRIGGER work_scope_no_transfer BEFORE UPDATE OF body ON work_tasks
          WHEN json_extract(OLD.body,'$.project') IS NOT json_extract(NEW.body,'$.project')
            AND EXISTS(SELECT 1 FROM work_task_scopes WHERE task=OLD.id AND scope<>'')
          BEGIN SELECT RAISE(ABORT,'Return the task to project scope before transferring it.'); END;
        CREATE TRIGGER work_scope_no_archive BEFORE UPDATE OF state,project ON workstreams
          WHEN (NEW.state<>'active' OR NEW.project<>OLD.project) AND (
          EXISTS(SELECT 1 FROM work_designations WHERE scope=OLD.id AND state='live') OR
          EXISTS(SELECT 1 FROM work_task_scopes WHERE scope=OLD.id AND suspended=0))
          BEGIN SELECT RAISE(ABORT,'Suspend workstream responsibilities first.'); END;

 CREATE TABLE work_scope_serial(id INTEGER PRIMARY KEY CHECK(id=1),value INTEGER NOT NULL);
 INSERT INTO work_scope_serial VALUES(1,0);
 CREATE TRIGGER work_scope_grant AFTER INSERT ON work_designations BEGIN UPDATE work_scope_serial SET value=value+1; END;
 CREATE TRIGGER work_scope_end AFTER UPDATE OF state ON work_designations BEGIN UPDATE work_scope_serial SET value=value+1; END;
 ALTER TABLE work_agent_requests ADD COLUMN scope_version INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE work_agent_requests ADD COLUMN grant_id TEXT;
        ALTER TABLE work_agent_requests ADD COLUMN scope_generation TEXT;
        CREATE TABLE work_scope_endings(designation TEXT PRIMARY KEY, cause TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE TRIGGER work_scope_prune AFTER DELETE ON work_designations BEGIN
          DELETE FROM work_scope_endings WHERE designation=OLD.id;
        END;
      `);
      for (const [table, op, guard] of [
        ["work_offers", "INSERT", "NEW.designation IS NOT NULL"],
        ["work_offers", "UPDATE OF state", "NEW.state='pending' AND NEW.designation IS NOT NULL"],
        ["work_reviews", "INSERT", "1"],
        ["work_reviews", "UPDATE OF state", "NEW.state IN ('approved','changes-requested')"],
      ])
        db.exec(`CREATE TRIGGER ${table}_scope_${op.split(" ")[0]} BEFORE ${op} ON ${table}
        WHEN ${guard} AND NOT EXISTS(SELECT 1 FROM work_task_scopes t JOIN work_designations d ON d.id=NEW.designation AND d.scope=t.scope AND d.scope_identity IS t.identity
          WHERE t.task=NEW.task AND t.suspended=0 AND d.state='live')
        BEGIN SELECT RAISE(ABORT,'A designated write needs its own live designation that grants review or offer in this task scope.'); END;`);
    },
  },
  {
    version: 34,
    description: "Opt-in sharing of exact owner revisions and separate ordinary session findings",
    up(db) {
      // No backfill from private curation or task pilot collections. Owner entries are
      // pointers only. Hidden rows keep request identities so retries cannot republish.
      db.exec(`
        -- A session may never be retargeted to another enrollment. This tombstone
        -- carries no grant and outlives withdrawal, erasure and engine restart.
        CREATE TABLE knowledge_session_scopes (
          session_hash TEXT PRIMARY KEY, enrollment TEXT NOT NULL REFERENCES knowledge_enrollments(id)
        );
        CREATE TABLE knowledge_session_records (
          position INTEGER PRIMARY KEY,
          enrollment TEXT NOT NULL,
          revision TEXT NOT NULL,
          owner_action TEXT UNIQUE,
          request_hash TEXT UNIQUE,
          author TEXT,
          digest TEXT,
          body TEXT,
          grounds TEXT,
          observed_at INTEGER,
          hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0,1)),
          CHECK ((owner_action IS NULL) <> (request_hash IS NULL)),
          CHECK (hidden=0 OR (body IS NULL AND grounds IS NULL AND author IS NULL AND digest IS NULL))
        );
        CREATE UNIQUE INDEX knowledge_session_visible_revision ON knowledge_session_records(revision) WHERE hidden=0;
        CREATE INDEX knowledge_session_recent ON knowledge_session_records(enrollment,position) WHERE hidden=0;
        CREATE TRIGGER knowledge_session_delete AFTER UPDATE OF body, digest ON knowledge_revisions BEGIN
          UPDATE knowledge_session_records SET hidden=1, digest=NULL
            WHERE enrollment=NEW.enrollment AND revision=NEW.id AND owner_action IS NOT NULL AND hidden=0;
        END;
        -- Preserve the owner-facing erase label even when the project only contains session findings.
        CREATE TRIGGER knowledge_session_withdraw AFTER UPDATE OF withdrawn_at ON knowledge_enrollments
        WHEN OLD.withdrawn_at IS NULL AND NEW.withdrawn_at IS NOT NULL AND NEW.display_label IS NULL
          AND EXISTS(SELECT 1 FROM knowledge_session_records WHERE enrollment=NEW.id AND hidden=0 AND author IS NOT NULL)
        BEGIN
          UPDATE knowledge_enrollments SET display_label=OLD.display_label WHERE id=NEW.id;
        END;
      `);
    },
  },
  {
    version: 35,
    description: "Owner-approved ordinary Memory policy and session exclusions per enrollment",
    up(db) {
      db.exec(`
        CREATE TABLE knowledge_trust (
          enrollment TEXT PRIMARY KEY REFERENCES knowledge_enrollments(id),
          mode TEXT NOT NULL CHECK(mode IN ('manual','project')),
          revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),
          configured INTEGER NOT NULL DEFAULT 0 CHECK(configured IN (0,1))
        ) STRICT;
        CREATE TABLE knowledge_trust_rules (
          enrollment TEXT NOT NULL REFERENCES knowledge_trust(enrollment),
          agent TEXT NOT NULL, profile TEXT NOT NULL CHECK(length(profile)>0),
          can_read INTEGER NOT NULL CHECK(can_read IN (0,1)),
          contribute INTEGER NOT NULL CHECK(contribute IN (0,1)),
          CHECK(can_read OR contribute),
          PRIMARY KEY(enrollment,agent)
        ) STRICT;
        CREATE TABLE knowledge_trust_exclusions (
          enrollment TEXT NOT NULL REFERENCES knowledge_trust(enrollment),
          agent TEXT NOT NULL, session_id TEXT NOT NULL,
          PRIMARY KEY(enrollment,agent,session_id)
        ) STRICT;
        CREATE TABLE knowledge_trust_events (
          id INTEGER PRIMARY KEY, enrollment TEXT NOT NULL REFERENCES knowledge_trust(enrollment),
          at INTEGER NOT NULL, action TEXT NOT NULL,
          agent TEXT, session_id TEXT, can_read INTEGER, contribute INTEGER
        ) STRICT;
        CREATE INDEX knowledge_trust_recent ON knowledge_trust_events(enrollment,id);

        -- New enrollments start with an unsaved draft. No registration implies consent.
        INSERT INTO knowledge_trust(enrollment,mode,configured)
          SELECT id,'manual',1 FROM knowledge_enrollments WHERE withdrawn_at IS NULL;
        CREATE TRIGGER knowledge_trust_birth AFTER INSERT ON knowledge_enrollments
          WHEN NEW.withdrawn_at IS NULL BEGIN
            INSERT INTO knowledge_trust(enrollment,mode) VALUES(NEW.id,'project');
          END;
        CREATE TRIGGER knowledge_trust_end AFTER UPDATE OF withdrawn_at ON knowledge_enrollments
          WHEN NEW.withdrawn_at IS NOT NULL BEGIN
            DELETE FROM knowledge_trust_events WHERE enrollment=NEW.id;
            DELETE FROM knowledge_trust_exclusions WHERE enrollment=NEW.id;
            DELETE FROM knowledge_trust_rules WHERE enrollment=NEW.id;
            DELETE FROM knowledge_trust WHERE enrollment=NEW.id;
          END;
      `);

      // A v34 manual revocation must not silently become a project grant. Only
      // retained audit chains matching the original permanent scope pin qualify.
      if (!db.prepare("SELECT 1 FROM knowledge_session_scopes JOIN knowledge_trust USING(enrollment) LIMIT 1").get()) return;
      const revoked = db.prepare(`
        SELECT json_extract(r.actor,'$.agent') AS agent, json_extract(r.actor,'$.sessionId') AS session, max(v.at) AS at
        FROM audit_log r
        JOIN audit_log a ON a.subject=r.subject AND a.id>r.id AND a.action='project-memory-allow' AND a.outcome='allowed'
        JOIN audit_log v ON v.subject=r.subject AND v.id>a.id AND v.action='project-memory-revoke' AND v.outcome='revoked'
        WHERE r.action='project_memory_request' AND r.outcome='requested' AND json_valid(r.actor)
        GROUP BY 1,2 ORDER BY 3
      `);
      const exclude = db.prepare(`
        INSERT INTO knowledge_trust_exclusions(enrollment,agent,session_id)
        SELECT enrollment,?,? FROM knowledge_session_scopes JOIN knowledge_trust USING(enrollment) WHERE session_hash=?
      `);
      const history = db.prepare(`
        INSERT INTO knowledge_trust_events(enrollment,at,action,agent,session_id)
        SELECT enrollment,?,'exclude',?,? FROM knowledge_session_scopes WHERE session_hash=?
      `);
      for (const { agent, session, at } of revoked.iterate()) {
        if (typeof agent !== "string" || typeof session !== "string") continue;
        const hash = createHash("sha256")
          .update(JSON.stringify([agent, session]))
          .digest("hex");
        if (exclude.run(agent, session, hash).changes) history.run(at, agent, session, hash);
      }
    },
  },
  {
    version: 36,
    description: "Provider Capability Registry: append-only observations, reference snapshots and turn references",
    up(db) {
      db.exec(`
        -- What a source read (docs/provider-capability-registry.md §4). Only confirmed_at may change, and only forward.
        CREATE TABLE registry_observation (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL CHECK(length(kind)>0), subject TEXT NOT NULL CHECK(length(subject)>0), field TEXT NOT NULL CHECK(length(field)>0),
          scope TEXT NOT NULL, account TEXT, value TEXT NOT NULL,
          source_kind TEXT NOT NULL, source_id TEXT NOT NULL, locator TEXT,
          fetched_at INTEGER NOT NULL, confirmed_at INTEGER NOT NULL CHECK(confirmed_at>=fetched_at),
          valid_until INTEGER, evidence TEXT
        ) STRICT;
        CREATE INDEX registry_observation_key ON registry_observation(kind,subject,field,scope);
        CREATE INDEX registry_observation_account ON registry_observation(account) WHERE account IS NOT NULL;
        CREATE TRIGGER registry_observation_kept BEFORE DELETE ON registry_observation
          BEGIN SELECT RAISE(ABORT,'registry observations are append-only'); END;
        CREATE TRIGGER registry_observation_fixed BEFORE UPDATE ON registry_observation
          WHEN NEW.seq IS NOT OLD.seq OR NEW.kind IS NOT OLD.kind OR NEW.subject IS NOT OLD.subject OR NEW.field IS NOT OLD.field
            OR NEW.scope IS NOT OLD.scope OR NEW.account IS NOT OLD.account OR NEW.value IS NOT OLD.value
            OR NEW.source_kind IS NOT OLD.source_kind OR NEW.source_id IS NOT OLD.source_id OR NEW.locator IS NOT OLD.locator
            OR NEW.fetched_at IS NOT OLD.fetched_at OR NEW.valid_until IS NOT OLD.valid_until OR NEW.evidence IS NOT OLD.evidence
            OR NEW.confirmed_at < OLD.confirmed_at
          BEGIN SELECT RAISE(ABORT,'registry observations are append-only'); END;

        -- Resolved views of the reference fields. ranges and next say which observations a view was resolved from.
        CREATE TABLE registry_snapshot (
          id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
          parent INTEGER REFERENCES registry_snapshot(id), restored_from INTEGER REFERENCES registry_snapshot(id),
          ranges TEXT NOT NULL, next INTEGER NOT NULL, content TEXT NOT NULL, hash TEXT NOT NULL, reason TEXT NOT NULL
        ) STRICT;
        CREATE TRIGGER registry_snapshot_kept BEFORE DELETE ON registry_snapshot
          BEGIN SELECT RAISE(ABORT,'registry snapshots are kept'); END;
        CREATE TRIGGER registry_snapshot_fixed BEFORE UPDATE ON registry_snapshot
          BEGIN SELECT RAISE(ABORT,'registry snapshots are kept'); END;
        CREATE TABLE registry_head (id INTEGER PRIMARY KEY CHECK(id=1), snapshot INTEGER NOT NULL REFERENCES registry_snapshot(id)) STRICT;

        -- What the registry said when a turn started (§7.3).
        CREATE TABLE registry_reference (
          id TEXT PRIMARY KEY, at INTEGER NOT NULL, snapshot INTEGER REFERENCES registry_snapshot(id),
          content TEXT NOT NULL, hash TEXT NOT NULL
        ) STRICT;
        CREATE TRIGGER registry_reference_kept BEFORE DELETE ON registry_reference
          BEGIN SELECT RAISE(ABORT,'registry references are kept'); END;
        CREATE TRIGGER registry_reference_fixed BEFORE UPDATE ON registry_reference
          BEGIN SELECT RAISE(ABORT,'registry references are kept'); END;
      `);
    },
  },
  {
    version: 37,
    description: "Billing: unresolved subscription operations survive shutdown and audit retention",
    up(db) {
      db.exec(`
        CREATE TABLE billing_included_pending (
          provider TEXT PRIMARY KEY NOT NULL, operation TEXT UNIQUE NOT NULL,
          scope TEXT NOT NULL, revision INTEGER NOT NULL, opened INTEGER NOT NULL,
          closed INTEGER CHECK(closed>=opened), settlement TEXT UNIQUE
        ) STRICT;
      `);
    },
  },
  {
    version: 38,
    description: "Team: the per-project team setting, off by default",
    up(db) {
      // docs/adr/0007-team-coordination-loop.md. One word per project, beside the other settings and changed by the
      // same owner decision. Every project a ledger already has reads as off, which is every rule as it was.
      db.exec(`
        ALTER TABLE work_project_settings ADD COLUMN team TEXT NOT NULL DEFAULT 'off' CHECK (team IN ('off', 'ask', 'auto'));
      `);
    },
  },
  {
    version: 39,
    description:
      "turn records (docs/adr/0007-team-coordination-loop.md): one row per turn of a session, saved at its start and closed with how it ended, so a restart no longer loses open turns, and the claims held during each. No prompt or reply text. Private columns: who closed it, whether its end's time is the log's, when the runtime was first seen idle, the client's own name for the turn, whether a mark that couldn't be told may have ended it. Also every turn mark read, so one read again is known, with those that wait because their record couldn't be written, and which files hold each session's lines, with how far each was read",
    up(db) {
      // A session has at most one open turn, and an ended turn never changes, but for one thing: a turn that its log
      // hadn't ended when the next one began, or when its process was found gone, takes the ending its log gives it
      // later, once. And one that was called interrupted is `unknown` once the log has a line that may have said otherwise.
      // turn_id: the client's own name for the turn, where its log gives one, an id as text and a number as a
      // number (so the column has no type of its own). A turn is that name and its start. Turns begin in the order
      // of their ids: their times can go back with the computer's clock. But one with `late` stood only in a
      // copy of the log, found after a later turn was recorded, and is placed by its own time. `changes` says where the turn's
      // turn_changes row stands, and is written after the end too. A turn's claims are rows of their own, as many as
      // there were, and go when the turn's record goes.
      // `end_timed` is 0 when `ended_at` is no time the log gives for it, but the latest it can have been.
      // `end_unsure` is 1 when a mark was read that may have ended the turn, and can't be told to have.
      // turn_marks: every turn mark read, as the log gave it (phase, time, the client's name for the turn, the manner
      // of an end), in the order read. One known to be read again isn't written again. `read_at` is when it was read.
      // `missed` is 1 when a line before it, after the mark before, was passed over unread.
      // `waiting` is 1 while its record couldn't be written: it is applied later, before any mark after it.
      // `apart` is not 0 when it was read in a file that wasn't known to be read as far as the last turn's start: 1 where
      // it can't be told which of the two came first, 2 where the mark stands after that start in it. 3 is an end with no
      // start before it in its file: nothing says whose it is.
      // session_files: each file with lines of a session. `own`: it is the session's log, or a copy of it, and not a file
      // beside it (a Claude Code sub-agent's). Null for one read before this was noted, until a line of it is read. If it
      // can't be told whose lines such a file has, it stands here with no session. `before_at`: what the session's logs
      // said of its turns up to this time isn't known. They were read before there were turn records, or longer ago than
      // their marks are kept.
      // `read_at`: when the session's log was last read to its true end with every mark recorded. `behind`: the file holds
      // text that nobody has read. `through_at`: what `read_at` was when no file of the session last was behind. The three
      // times are the session's, and the same in all its files that have them. (sessions.file isn't this: messaging reads
      // it, and it names the log that was opened last.) `last_start`: the mark that began the session's last turn that was
      // read in this file: whatever is read of it from then on is from after that. `start_read`: the file still holds that
      // mark. It was written again without it otherwise. 2: it holds it, and is gone, or
      // was and hasn't been read since.
      db.exec(`
        CREATE TABLE turn_records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          ended TEXT CHECK (ended IS NULL OR ended IN ('finished', 'stopped', 'error', 'usage-limit', 'interrupted', 'unknown')),
          branch TEXT,
          commit_sha TEXT,
          changes TEXT NOT NULL DEFAULT 'none' CHECK (changes IN ('pending', 'recorded', 'none')),
          changes_id INTEGER,
          closed_by TEXT CHECK (closed_by IS NULL OR closed_by IN ('log', 'next-start', 'evidence')),
          end_timed INTEGER NOT NULL DEFAULT 1 CHECK (end_timed IN (0, 1)),
          end_unsure INTEGER NOT NULL DEFAULT 0 CHECK (end_unsure IN (0, 1)),
          idle_at INTEGER,
          turn_id BLOB,
          late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),
          CHECK ((ended IS NULL) = (ended_at IS NULL)),
          CHECK ((ended IS NULL) = (closed_by IS NULL)),
          CHECK ((changes = 'recorded') = (changes_id IS NOT NULL))
        );
        CREATE UNIQUE INDEX turn_records_turn ON turn_records(session, started_at) WHERE turn_id IS NULL;
        CREATE UNIQUE INDEX turn_records_open ON turn_records(session) WHERE ended IS NULL;
        CREATE UNIQUE INDEX turn_records_client_turn ON turn_records(session, turn_id, started_at) WHERE turn_id IS NOT NULL;
        CREATE UNIQUE INDEX turn_records_client_id ON turn_records(session, turn_id) WHERE typeof(turn_id) = 'text';
        CREATE INDEX turn_records_ended ON turn_records(ended_at);
        CREATE TRIGGER turn_records_final
          BEFORE UPDATE OF session, started_at, ended, ended_at, closed_by, end_timed, end_unsure, branch, commit_sha, idle_at, turn_id, late ON turn_records
          WHEN OLD.ended IS NOT NULL AND NOT (
            OLD.closed_by IN ('next-start', 'evidence') AND NEW.end_timed = 0 AND NEW.ended <> 'interrupted'
            AND (NEW.closed_by = 'log' OR (NEW.closed_by = 'evidence' AND OLD.ended = 'interrupted' AND NEW.ended = 'unknown'))
            AND (NEW.session, NEW.started_at, NEW.ended_at, NEW.branch, NEW.commit_sha, NEW.idle_at, NEW.turn_id, NEW.end_unsure, NEW.late)
              IS (OLD.session, OLD.started_at, OLD.ended_at, OLD.branch, OLD.commit_sha, OLD.idle_at, OLD.turn_id, OLD.end_unsure, OLD.late)
          ) AND NOT (
            OLD.late = 1 AND OLD.closed_by = 'next-start' AND NEW.ended IS NOT NULL AND NEW.ended <> 'interrupted'
            AND NEW.closed_by IS NOT NULL AND NEW.closed_by IN ('log', 'next-start')
            AND (NEW.session, NEW.started_at, NEW.branch, NEW.commit_sha, NEW.idle_at, NEW.turn_id, NEW.end_unsure, NEW.late)
              IS (OLD.session, OLD.started_at, OLD.branch, OLD.commit_sha, OLD.idle_at, OLD.turn_id, OLD.end_unsure, OLD.late)
          )
          BEGIN SELECT RAISE(ABORT, 'An ended turn never changes.'); END;
        CREATE TABLE turn_record_claims (
          turn INTEGER NOT NULL,
          claim TEXT NOT NULL,
          acquired_at INTEGER NOT NULL,
          PRIMARY KEY (turn, claim)
        ) WITHOUT ROWID;
        CREATE TRIGGER turn_records_gone AFTER DELETE ON turn_records
          BEGIN DELETE FROM turn_record_claims WHERE turn = OLD.id; END;
        CREATE TABLE turn_marks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session TEXT NOT NULL,
          phase TEXT NOT NULL CHECK (phase IN ('start', 'end')),
          at INTEGER,
          turn_id BLOB,
          ended TEXT CHECK (ended IS NULL OR (phase = 'end' AND ended IN ('finished', 'stopped', 'error', 'usage-limit'))),
          read_at INTEGER NOT NULL,
          missed INTEGER NOT NULL DEFAULT 0 CHECK (missed IN (0, 1)),
          waiting INTEGER NOT NULL DEFAULT 0 CHECK (waiting IN (0, 1)),
          apart INTEGER NOT NULL DEFAULT 0 CHECK (apart IN (0, 1, 2, 3))
        );
        CREATE INDEX turn_marks_mark ON turn_marks(session, phase, at);
        CREATE INDEX turn_marks_waiting ON turn_marks(session) WHERE waiting = 1;
        CREATE TABLE session_files (
          session TEXT NOT NULL,
          path TEXT NOT NULL,
          own INTEGER CHECK (own IN (0, 1)),
          before_at INTEGER,
          read_at INTEGER,
          behind INTEGER NOT NULL DEFAULT 0 CHECK (behind IN (0, 1)),
          through_at INTEGER,
          last_start INTEGER,
          start_read INTEGER NOT NULL DEFAULT 0 CHECK (start_read IN (0, 1, 2)),
          PRIMARY KEY (session, path)
        ) WITHOUT ROWID;
        CREATE INDEX session_files_path ON session_files(path);
      `);
      noteFilesRead(db);
    },
  },
  {
    version: 40,
    description: "Team: runs, their tasks, the turns they used and the app-wide pause",
    up(db) {
      // docs/adr/0007-team-coordination-loop.md, "Runs, the turn limit and pausing" (src/team-runs.ts). Storage holds
      // the rules whatever writes: one run that hasn't ended per project, a run made only where Team and agent claims
      // are on and under a live designation of that project, an ended run that stays ended, a turn counted only for a
      // running run while nothing is paused and never past the limit, and a run that ends in the statement that records
      // the owner's decision to turn its project's Team setting or agent claims off.
      db.exec(`
        CREATE TABLE team_runs (
          id TEXT PRIMARY KEY, project TEXT NOT NULL,
          leader TEXT,                           -- the work_designations id that leads it now; NULL while it has none
          leader_scope TEXT NOT NULL DEFAULT '', -- the scope it was started under ('' is the whole project): a later leader has the same
          goal TEXT NOT NULL CHECK (length(goal) BETWEEN 1 AND 2000),
          state TEXT NOT NULL CHECK (state IN ('running', 'paused', 'ended')),
          reason TEXT CHECK (reason IS NULL OR reason IN ('completed', 'stopped', 'team-off', 'project-off')),
          decision TEXT, -- the settings decision that ended it, if one did
          turn_limit INTEGER NOT NULL CHECK (turn_limit BETWEEN 1 AND 1000),
          turns_used INTEGER NOT NULL DEFAULT 0 CHECK (turns_used >= 0),
          started_at INTEGER NOT NULL, paused_at INTEGER, ended_at INTEGER,
          CHECK (turns_used <= turn_limit),
          CHECK ((state = 'ended') = (reason IS NOT NULL)),
          CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
          CHECK ((state = 'paused') = (paused_at IS NOT NULL)),
          CHECK (decision IS NULL OR state = 'ended')
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX team_runs_one_open ON team_runs(project) WHERE state <> 'ended';
        CREATE INDEX team_runs_leader ON team_runs(leader) WHERE leader IS NOT NULL;
        CREATE TRIGGER team_runs_new BEFORE INSERT ON team_runs WHEN NEW.state IS NOT 'running' OR NEW.turns_used IS NOT 0
          BEGIN SELECT RAISE(ABORT, 'A run is running, with no turn used, when it starts.'); END;
        CREATE TRIGGER team_runs_team_on BEFORE INSERT ON team_runs
          WHEN coalesce((SELECT team FROM work_project_settings WHERE project = NEW.project), 'off') = 'off'
            OR coalesce((SELECT mode FROM work_project_settings WHERE project = NEW.project), 'off') = 'off'
          BEGIN SELECT RAISE(ABORT, 'A run starts only in a project where Team and agent claims are on.'); END;
        CREATE TRIGGER team_runs_led BEFORE INSERT ON team_runs
          WHEN NOT EXISTS (SELECT 1 FROM work_designations d WHERE d.id IS NEW.leader AND d.project IS NEW.project AND d.scope IS NEW.leader_scope AND d.state = 'live')
          BEGIN SELECT RAISE(ABORT, 'A run starts under a live designation of its own project.'); END;
        CREATE TRIGGER team_runs_leader_live BEFORE UPDATE OF leader ON team_runs
          WHEN NEW.leader IS NOT NULL AND NEW.leader IS NOT OLD.leader
            AND NOT EXISTS (SELECT 1 FROM work_designations d WHERE d.id IS NEW.leader AND d.project IS NEW.project AND d.scope IS NEW.leader_scope AND d.state = 'live')
          BEGIN SELECT RAISE(ABORT, 'A run is led by a live designation of its own project and scope.'); END;
        -- Ended is final. A turn that was reserved before the end and then definitely refused is still given back.
        CREATE TRIGGER team_runs_final BEFORE UPDATE ON team_runs
          WHEN OLD.state = 'ended' AND (NEW.state IS NOT OLD.state OR NEW.reason IS NOT OLD.reason OR NEW.decision IS NOT OLD.decision
            OR NEW.leader IS NOT OLD.leader OR NEW.turn_limit IS NOT OLD.turn_limit OR NEW.ended_at IS NOT OLD.ended_at
            OR NEW.paused_at IS NOT OLD.paused_at OR NEW.turns_used > OLD.turns_used)
          BEGIN SELECT RAISE(ABORT, 'An ended run stays ended.'); END;
        CREATE TRIGGER team_runs_fixed BEFORE UPDATE OF id, project, leader_scope, goal, started_at ON team_runs
          BEGIN SELECT RAISE(ABORT, 'A run''s identity never changes.'); END;
        CREATE TRIGGER team_runs_kept BEFORE DELETE ON team_runs
          BEGIN SELECT RAISE(ABORT, 'A run is kept.'); END;

        -- What ends a run ends it in that cause's own statement: the owner's settings decision that turns Team or
        -- agent claims off for its project. The run carries that decision, and its history says so.
        CREATE TRIGGER team_runs_decision_off AFTER INSERT ON work_policy_decisions
          WHEN NEW.new_mode = 'off' OR json_extract(NEW.changes, '$.team[1]') = 'off' BEGIN
          INSERT INTO team_run_events(run, action, actor, detail, at)
            SELECT id, 'end', 'owner', json_object('reason', CASE WHEN NEW.new_mode = 'off' THEN 'project-off' ELSE 'team-off' END, 'decision', NEW.id), NEW.at
              FROM team_runs WHERE project = NEW.project AND state <> 'ended';
          UPDATE team_runs SET state = 'ended', reason = CASE WHEN NEW.new_mode = 'off' THEN 'project-off' ELSE 'team-off' END,
            decision = NEW.id, ended_at = NEW.at, paused_at = NULL
          WHERE project = NEW.project AND state <> 'ended';
        END;
        -- A run whose leading designation ends has no leader, in the statement that ends the designation. The owner's
        -- replacement names the new one in the same transaction (src/working-claims.ts, designate).
        CREATE TRIGGER team_runs_leader_ended AFTER UPDATE OF state ON work_designations WHEN NEW.state = 'ended' BEGIN
          UPDATE team_runs SET leader = NULL WHERE leader = NEW.id AND state <> 'ended';
        END;

        -- A run's tasks: the tasks its approved plan created (written from milestone 4). The Team rules apply to
        -- these tasks and no others, and only at the revision the owner approved. A task belongs to at most one run.
        CREATE TABLE team_run_tasks (
          task TEXT PRIMARY KEY, run TEXT NOT NULL, key TEXT NOT NULL,
          position INTEGER NOT NULL CHECK (position >= 0), -- its place in the plan's order, which offers follow
          revision INTEGER NOT NULL CHECK (revision >= 1), -- the task's revision the owner approved
          agent TEXT, reviewer TEXT,
          review_cutoff INTEGER, -- work_events.seq of the owner's last change of the reviewer; no earlier verdict counts
          needs_owner TEXT NOT NULL DEFAULT '[]' CHECK (json_type(needs_owner) = 'array'),
          created_at INTEGER NOT NULL,
          UNIQUE (run, key), UNIQUE (run, position)
        ) WITHOUT ROWID;
        CREATE TRIGGER team_run_tasks_of_run BEFORE INSERT ON team_run_tasks
          WHEN NOT EXISTS (SELECT 1 FROM team_runs r, work_tasks t WHERE r.id IS NEW.run AND r.state <> 'ended' AND t.id IS NEW.task
            AND json_extract(t.body, '$.project') IS r.project AND t.revision IS NEW.revision)
          BEGIN SELECT RAISE(ABORT, 'A run''s task is a task of the run''s own project at its current revision, added while the run hasn''t ended.'); END;
        -- The approved revision only moves to the task's revision as it stands in that statement, and only while the
        -- task is still in the run's own project and the run hasn't ended: a task that left the project is not
        -- brought back under the Team rules by any write.
        CREATE TRIGGER team_run_tasks_approved BEFORE UPDATE OF revision ON team_run_tasks
          WHEN NEW.revision IS NOT OLD.revision AND NOT EXISTS (SELECT 1 FROM work_tasks t, team_runs r WHERE t.id IS NEW.task AND r.id IS NEW.run
            AND r.state <> 'ended' AND t.revision IS NEW.revision AND json_extract(t.body, '$.project') IS r.project)
          BEGIN SELECT RAISE(ABORT, 'A run''s task is approved at the revision the task has now, in the run''s own project, while the run hasn''t ended.'); END;
        -- The review cutoff is a place in the ledger's ordered sequence of working-state events, never a time: the
        -- number of an event written about this task. It only moves forward, and never back to none.
        CREATE TRIGGER team_run_tasks_cutoff BEFORE UPDATE OF review_cutoff ON team_run_tasks
          WHEN NEW.review_cutoff IS NOT OLD.review_cutoff
            AND (NEW.review_cutoff IS NULL OR (OLD.review_cutoff IS NOT NULL AND NEW.review_cutoff <= OLD.review_cutoff)
              OR NOT EXISTS (SELECT 1 FROM work_events e WHERE e.seq IS NEW.review_cutoff AND e.task IS NEW.task))
          BEGIN SELECT RAISE(ABORT, 'A run''s task''s review cutoff is the number of an event about the task, and only moves forward.'); END;
        CREATE TRIGGER team_run_tasks_cutoff_new BEFORE INSERT ON team_run_tasks WHEN NEW.review_cutoff IS NOT NULL
          BEGIN SELECT RAISE(ABORT, 'A run''s task starts with no review cutoff.'); END;
        CREATE TRIGGER team_run_tasks_fixed BEFORE UPDATE OF task, run, key, position, created_at ON team_run_tasks
          BEGIN SELECT RAISE(ABORT, 'A run''s task stays with its run.'); END;
        CREATE TRIGGER team_run_tasks_kept BEFORE DELETE ON team_run_tasks
          BEGIN SELECT RAISE(ABORT, 'A run''s task is kept with its run.'); END;

        -- Folders the owner unregistered while a run was open there, and that were projects only by that
        -- (src/messaging/projects.ts). It tells one that is no project any more, on purpose, from a repository whose
        -- .git is missing, which its run still holds. Registering the folder again, or starting a run for it, makes it
        -- a project again. With no run open there, nothing is written.
        CREATE TABLE agent_projects_unregistered (root TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
        CREATE TRIGGER agent_projects_removed AFTER DELETE ON agent_project_folders
          WHEN EXISTS (SELECT 1 FROM team_runs WHERE project = OLD.root AND state <> 'ended')
          BEGIN INSERT OR REPLACE INTO agent_projects_unregistered(root, at) VALUES (OLD.root, CAST(unixepoch('subsec') * 1000 AS INTEGER)); END;
        CREATE TRIGGER agent_projects_registered AFTER INSERT ON agent_project_folders
          BEGIN DELETE FROM agent_projects_unregistered WHERE root = NEW.root; END;
        CREATE TRIGGER agent_projects_started AFTER INSERT ON team_runs
          BEGIN DELETE FROM agent_projects_unregistered WHERE root = NEW.project; END;

        -- Pause all, for the whole app: one row, so it survives a restart.
        CREATE TABLE team_pause (
          id INTEGER PRIMARY KEY CHECK (id = 1), paused INTEGER NOT NULL CHECK (paused IN (0, 1)), at INTEGER NOT NULL
        );
        INSERT INTO team_pause(id, paused, at) VALUES (1, 0, 0);
        CREATE TRIGGER team_pause_kept BEFORE DELETE ON team_pause
          BEGIN SELECT RAISE(ABORT, 'The pause record is kept.'); END;

        -- One row per delivery and run it used a turn of, keyed by the messaging journal's id for that message, so
        -- reserving, giving back and a restart each count once. A delivery has one row, except one whose run ended
        -- and was replaced while it waited for its handoff: it reserves a turn of the run that exists then as well.
        -- The run's count follows these rows in the same statement: a turn is never reserved for a run that isn't
        -- running, while everything is paused, or past the limit (the count's own CHECK), and it is given back only
        -- from reserved.
        CREATE TABLE team_turns (
          message TEXT NOT NULL, run TEXT NOT NULL,
          folder TEXT, -- where the recipient worked when it was counted, by where its path led: its project was read then, and may not be readable later
          state TEXT NOT NULL CHECK (state IN ('reserved', 'used', 'uncertain', 'returned')),
          reserved_at INTEGER NOT NULL, settled_at INTEGER,
          PRIMARY KEY (message, run),
          CHECK ((state = 'reserved') = (settled_at IS NULL))
        ) WITHOUT ROWID;
        CREATE INDEX team_turns_run ON team_turns(run, state);
        CREATE TRIGGER team_turns_new BEFORE INSERT ON team_turns WHEN NEW.state IS NOT 'reserved'
          BEGIN SELECT RAISE(ABORT, 'A turn is reserved when it is recorded.'); END;
        CREATE TRIGGER team_turns_running BEFORE INSERT ON team_turns
          WHEN NOT EXISTS (SELECT 1 FROM team_runs WHERE id IS NEW.run AND state = 'running') OR (SELECT paused FROM team_pause WHERE id = 1) = 1
          BEGIN SELECT RAISE(ABORT, 'A turn is reserved only for a running run, while nothing is paused.'); END;
        CREATE TRIGGER team_turns_counted AFTER INSERT ON team_turns
          BEGIN UPDATE team_runs SET turns_used = turns_used + 1 WHERE id = NEW.run; END;
        CREATE TRIGGER team_turns_moves BEFORE UPDATE OF state ON team_turns
          WHEN NEW.state IS NOT OLD.state AND NOT (OLD.state = 'reserved' OR (OLD.state = 'uncertain' AND NEW.state = 'used')
            OR (OLD.state = 'used' AND NEW.state = 'returned'))
          BEGIN SELECT RAISE(ABORT, 'A turn given back stays so, and one that was used is only ever given back.'); END;
        CREATE TRIGGER team_turns_returned AFTER UPDATE OF state ON team_turns WHEN OLD.state IN ('reserved', 'used') AND NEW.state = 'returned'
          BEGIN UPDATE team_runs SET turns_used = turns_used - 1 WHERE id = NEW.run; END;
        CREATE TRIGGER team_turns_fixed BEFORE UPDATE OF message, run, folder, reserved_at ON team_turns
          BEGIN SELECT RAISE(ABORT, 'A turn stays with its message and its run.'); END;
        CREATE TRIGGER team_turns_kept BEFORE DELETE ON team_turns
          BEGIN SELECT RAISE(ABORT, 'A turn''s record is kept.'); END;

        -- What the owner and the engine did to a run, and each Pause all (run is NULL for those). Added to only: no
        -- row is ever deleted, so the row number alone orders them and is never reused.
        CREATE TABLE team_run_events (
          seq INTEGER PRIMARY KEY, run TEXT, action TEXT NOT NULL, actor TEXT NOT NULL CHECK (actor IN ('owner', 'engine')),
          detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)), at INTEGER NOT NULL
        );
        CREATE INDEX team_run_events_run ON team_run_events(run, seq);
        CREATE TRIGGER team_run_events_fixed BEFORE UPDATE ON team_run_events
          BEGIN SELECT RAISE(ABORT, 'A run''s history is only added to.'); END;
        CREATE TRIGGER team_run_events_kept BEFORE DELETE ON team_run_events
          BEGIN SELECT RAISE(ABORT, 'A run''s history is kept.'); END;
      `);
    },
  },
  {
    version: 41,
    description: "Team: where in the order of working-state events a task joined its run",
    up(db) {
      // docs/adr/0007-team-coordination-loop.md, "The leader's view" (src/working-claims.ts, completedInRun). A
      // completion is the run's only when it was confirmed after the task joined the run. That is decided by the
      // ledger's own order, never by comparing two times: they can be equal, and a clock can be set back.
      db.exec(`
        -- The number of the last working-state event (work_events.seq) when the task joined: every later event has a
        -- higher one, since a number is never reused. Storage records it, whatever writes the row.
        ALTER TABLE team_run_tasks ADD COLUMN joined_after INTEGER;
        -- A task that joined before this was recorded: what completed it before now isn't known to be the run's.
        UPDATE team_run_tasks SET joined_after = (SELECT coalesce(max(seq), 0) FROM work_events);
        CREATE TRIGGER team_run_tasks_joined_fixed BEFORE UPDATE OF joined_after ON team_run_tasks WHEN OLD.joined_after IS NOT NULL
          BEGIN SELECT RAISE(ABORT, 'Where a task joined its run never changes.'); END;
        CREATE TRIGGER team_run_tasks_joined AFTER INSERT ON team_run_tasks
          BEGIN UPDATE team_run_tasks SET joined_after = (SELECT coalesce(max(seq), 0) FROM work_events) WHERE task = NEW.task; END;
      `);
    },
  },
  {
    version: 42,
    description: "Team: a run's plans, and what a leader may read of a project's workstreams to plan",
    up(db) {
      // docs/adr/0007-team-coordination-loop.md, "Plans" (src/team-plans.ts). A plan row is one revision of a run's
      // plan: what a leader proposed under the designation that leads the run, or what the owner wrote editing one.
      // Storage holds the rules whatever writes: a revision takes the next number in its run and is never reused or
      // deleted; a revision is proposed when it is written, in a run that hasn't ended and has no approved plan; a
      // run has at most one revision awaiting the owner and at most one approved; a decided revision never changes;
      // what was proposed never changes; a leader's undecided revision goes stale in the statement that changes the
      // run's leader, and any undecided revision in the statement that ends the run.
      db.exec(`
        CREATE TABLE team_plans (
          id TEXT PRIMARY KEY, run TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          state TEXT NOT NULL CHECK (state IN ('proposed', 'approved', 'declined', 'superseded', 'stale')),
          reason TEXT, -- why it is superseded or stale
          author TEXT NOT NULL CHECK (author IN ('owner', 'session')),
          author_session TEXT, author_designation TEXT, -- the leader's session and the designation it proposed under
          proposal TEXT NOT NULL CHECK (json_valid(proposal) AND json_type(proposal) = 'object' AND length(CAST(proposal AS BLOB)) <= 65536),
          workstream TEXT, -- once approved: the workstream its tasks were placed in
          tasks TEXT CHECK (tasks IS NULL OR (json_valid(tasks) AND json_type(tasks) = 'object')), -- once approved: plan key to task id
          folder TEXT, -- in a run led for one workstream: the identity of the project folder the plan was written for
          proposed_at INTEGER NOT NULL, decided_at INTEGER,
          UNIQUE (run, revision),
          CHECK ((author = 'session') = (author_session IS NOT NULL)),
          CHECK ((author = 'session') = (author_designation IS NOT NULL)),
          CHECK ((state = 'proposed') = (decided_at IS NULL)),
          CHECK ((state = 'approved') = (tasks IS NOT NULL)),
          CHECK ((state = 'approved') = (workstream IS NOT NULL)),
          CHECK ((state IN ('superseded', 'stale')) = (reason IS NOT NULL))
        ) WITHOUT ROWID;
        CREATE UNIQUE INDEX team_plans_one_proposed ON team_plans(run) WHERE state = 'proposed';
        CREATE UNIQUE INDEX team_plans_one_approved ON team_plans(run) WHERE state = 'approved';
        CREATE TRIGGER team_plans_new BEFORE INSERT ON team_plans WHEN NEW.state IS NOT 'proposed'
          BEGIN SELECT RAISE(ABORT, 'A plan revision is proposed when it is written.'); END;
        CREATE TRIGGER team_plans_next BEFORE INSERT ON team_plans
          WHEN NEW.revision IS NOT (SELECT coalesce(max(revision), 0) + 1 FROM team_plans WHERE run IS NEW.run)
          BEGIN SELECT RAISE(ABORT, 'A plan revision takes the next number in its run.'); END;
        CREATE TRIGGER team_plans_of_run BEFORE INSERT ON team_plans
          WHEN NOT EXISTS (SELECT 1 FROM team_runs r WHERE r.id IS NEW.run AND r.state <> 'ended')
            OR EXISTS (SELECT 1 FROM team_plans p WHERE p.run IS NEW.run AND p.state = 'approved')
          BEGIN SELECT RAISE(ABORT, 'A plan is proposed for a run that hasn''t ended and has no approved plan.'); END;
        CREATE TRIGGER team_plans_by_leader BEFORE INSERT ON team_plans
          WHEN NEW.author = 'session' AND NOT EXISTS (SELECT 1 FROM team_runs r JOIN work_designations d ON d.id = r.leader
            WHERE r.id IS NEW.run AND r.leader IS NEW.author_designation AND d.state = 'live' AND d.session IS NEW.author_session)
          BEGIN SELECT RAISE(ABORT, 'A leader''s plan is written by the session whose live designation leads the run.'); END;
        -- A designation for one workstream is made for one project folder. A plan records which: what a leader proposes,
        -- the folder its designation was made for, and an edit, the folder of the revision it was made from. Recorded
        -- with the plan because the designation can end, and be removed, before the owner decides.
        CREATE TRIGGER team_plans_folder BEFORE INSERT ON team_plans
          WHEN NEW.folder IS NOT CASE NEW.author
            WHEN 'session' THEN (SELECT d.scope_identity FROM work_designations d WHERE d.id IS NEW.author_designation)
            ELSE (SELECT p.folder FROM team_plans p WHERE p.run IS NEW.run ORDER BY p.revision DESC LIMIT 1) END
          BEGIN SELECT RAISE(ABORT, 'A plan records the folder it was written for, and an edit keeps it.'); END;
        CREATE TRIGGER team_plans_final BEFORE UPDATE ON team_plans WHEN OLD.state <> 'proposed'
          BEGIN SELECT RAISE(ABORT, 'A decided plan revision never changes.'); END;
        CREATE TRIGGER team_plans_fixed BEFORE UPDATE OF id, run, revision, author, author_session, author_designation, proposal, folder, proposed_at ON team_plans
          BEGIN SELECT RAISE(ABORT, 'What a plan revision proposed never changes.'); END;
        CREATE TRIGGER team_plans_approved_open BEFORE UPDATE OF state ON team_plans
          WHEN NEW.state = 'approved' AND NOT EXISTS (SELECT 1 FROM team_runs r WHERE r.id IS NEW.run AND r.state <> 'ended')
          BEGIN SELECT RAISE(ABORT, 'A plan is approved only while its run hasn''t ended.'); END;
        CREATE TRIGGER team_plans_kept BEFORE DELETE ON team_plans
          BEGIN SELECT RAISE(ABORT, 'A plan revision is kept.'); END;

        -- A run is led by a designation that may propose its plan: one appointed before Team existed can't lead one.
        -- (Whether the designation exists, is live and is the project's own is migration 40's rule, said in its words.)
        CREATE TRIGGER team_runs_led_to_plan BEFORE INSERT ON team_runs
          WHEN EXISTS (SELECT 1 FROM work_designations d WHERE d.id IS NEW.leader)
            AND NOT EXISTS (SELECT 1 FROM work_designations d, json_each(d.actions) a WHERE d.id IS NEW.leader AND a.atom = 'propose')
          BEGIN SELECT RAISE(ABORT, 'A run is led by a designation that may propose its plan.'); END;
        CREATE TRIGGER team_runs_leader_plans BEFORE UPDATE OF leader ON team_runs
          WHEN NEW.leader IS NOT NULL AND NEW.leader IS NOT OLD.leader AND EXISTS (SELECT 1 FROM work_designations d WHERE d.id IS NEW.leader)
            AND NOT EXISTS (SELECT 1 FROM work_designations d, json_each(d.actions) a WHERE d.id IS NEW.leader AND a.atom = 'propose')
          BEGIN SELECT RAISE(ABORT, 'A run is led by a designation that may propose its plan.'); END;

        -- A leader's proposal lasts as long as its designation leads the run. The time is the designation's end when
        -- that is what changed the leader; the owner naming another leader states its own time first (src/team-runs.ts).
        CREATE TRIGGER team_plans_leader_changed AFTER UPDATE OF leader ON team_runs WHEN NEW.leader IS NOT OLD.leader BEGIN
          UPDATE team_plans SET state = 'stale', reason = 'leader-changed',
            decided_at = coalesce((SELECT ended_at FROM work_designations WHERE id = OLD.leader), proposed_at)
          WHERE run = NEW.id AND state = 'proposed' AND author = 'session' AND author_designation IS NOT NEW.leader;
        END;
        CREATE TRIGGER team_plans_run_ended AFTER UPDATE OF state ON team_runs WHEN NEW.state = 'ended' AND OLD.state <> 'ended' BEGIN
          UPDATE team_plans SET state = 'stale', reason = 'run-ended', decided_at = NEW.ended_at WHERE run = NEW.id AND state = 'proposed';
        END;

        -- What the owner lets agents read of a workstream to plan: a one-line purpose, and whether it is hidden from
        -- agents. No row means no purpose and not hidden. It decides nothing but what a run's leader is shown.
        CREATE TABLE team_workstream_notes (
          workstream TEXT PRIMARY KEY,
          purpose TEXT NOT NULL DEFAULT '' CHECK (length(purpose) <= 200 AND instr(purpose, char(10)) = 0 AND instr(purpose, char(13)) = 0),
          hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
          updated_at INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TRIGGER team_workstream_notes_of BEFORE INSERT ON team_workstream_notes
          WHEN NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.id IS NEW.workstream)
          BEGIN SELECT RAISE(ABORT, 'A note is about a workstream that exists.'); END;

        -- The text an agent wrote in what an approved plan created: a row for each field of a task or a workstream (for
        -- each criterion, in acceptance) that the owner approved in an agent's words. Written at the approval.
        -- A row goes in the statement that takes its text out of that field, and nothing brings it back: what the
        -- owner writes there afterwards is the owner's.
        CREATE TABLE team_plan_texts (
          item TEXT NOT NULL, -- the task's or the workstream's id
          field TEXT NOT NULL CHECK (field IN ('title', 'objective', 'acceptance', 'name', 'purpose')),
          text TEXT NOT NULL,
          PRIMARY KEY (item, field, text)
        ) WITHOUT ROWID;
        CREATE TRIGGER team_plan_texts_task AFTER UPDATE OF body ON work_tasks BEGIN
          DELETE FROM team_plan_texts WHERE item = NEW.id AND field IN ('title', 'objective', 'acceptance')
            AND NOT EXISTS (SELECT 1 FROM json_each(NEW.body, '$.' || team_plan_texts.field) j WHERE j.atom IS team_plan_texts.text);
        END;
        CREATE TRIGGER team_plan_texts_name AFTER UPDATE OF name ON workstreams
          BEGIN DELETE FROM team_plan_texts WHERE item = NEW.id AND field = 'name' AND text IS NOT NEW.name; END;
        CREATE TRIGGER team_plan_texts_purpose AFTER UPDATE OF purpose ON team_workstream_notes
          BEGIN DELETE FROM team_plan_texts WHERE item = NEW.workstream AND field = 'purpose' AND text IS NOT NEW.purpose; END;

        -- One row for each propose_plan call of the last minute, where Team is on: that tool's own limit. The writes
        -- of the other task tools are counted in work_agent_writes, and neither count touches the other.
        CREATE TABLE team_plan_calls (seq INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE INDEX team_plan_calls_session ON team_plan_calls(session, at);

        -- When a session last listed its tasks in a project with Team on, and at which identity trust, whether or not
        -- it is designated. For the owner's card alone: it says how a session was last seen, and decides nothing.
        CREATE TABLE team_sightings (
          session TEXT PRIMARY KEY, trust TEXT NOT NULL CHECK (trust IN ('verified', 'corroborated', 'routing')), seen_at INTEGER NOT NULL
        ) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 43,
    description: "Team: offers made for a plan, tasks and proposals reserved for the sessions a plan names, and what the engine did for each task",
    up(db) {
      // Two CHECKs gain a value: an offer can be made for a plan, and a claim can stand on one. SQLite changes a
      // CHECK only by rebuilding the table, so each is rebuilt from its own recorded definition, with every row,
      // index and trigger it had, in this migration's transaction.
      redefine(db, "work_offers", "maker IN ('owner', 'designated')", "maker IN ('owner', 'designated', 'plan')");
      redefine(db, "work_claims", "basis IN ('allow-corroborated', 'owner-approved')", "basis IN ('allow-corroborated', 'owner-approved', 'plan-offer')");
      db.exec(`
        -- A plan's offer is made, pending at once, to the session a run's task names, at the revision the owner
        -- approved, while the Team rules apply to the task.
        CREATE TRIGGER team_offers_plan BEFORE INSERT ON work_offers
          WHEN NEW.maker = 'plan' AND (NEW.state IS NOT 'pending' OR NOT EXISTS (
            SELECT 1 FROM team_run_tasks rt
               JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
               JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
               JOIN work_tasks t ON t.id = rt.task AND json_extract(t.body, '$.project') IS r.project
             WHERE rt.task IS NEW.task AND rt.agent IS NEW.session AND rt.revision IS NEW.revision AND t.revision IS NEW.revision))
          BEGIN SELECT RAISE(ABORT, 'An offer for a plan is made to the session a run''s approved task names.'); END;
        -- A task that names a session is reserved for it while Team is on and its run hasn't ended, at any revision:
        -- its only offer is the plan's, and only that session claims it. Whatever writes.
        CREATE TRIGGER team_offers_reserved BEFORE INSERT ON work_offers
          WHEN NEW.maker <> 'plan' AND EXISTS (SELECT 1 FROM team_run_tasks rt
               JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
               JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
               JOIN work_tasks t ON t.id = rt.task AND json_extract(t.body, '$.project') IS r.project
             WHERE rt.task IS NEW.task AND rt.agent IS NOT NULL)
          BEGIN SELECT RAISE(ABORT, 'A task reserved for the session its plan names has only the offer made for the plan.'); END;
        CREATE TRIGGER team_offers_let_through BEFORE UPDATE OF state ON work_offers
          WHEN NEW.state = 'pending' AND OLD.state = 'held' AND EXISTS (SELECT 1 FROM team_run_tasks rt
               JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
               JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
               JOIN work_tasks t ON t.id = rt.task AND json_extract(t.body, '$.project') IS r.project
             WHERE rt.task IS NEW.task AND rt.agent IS NOT NULL)
          BEGIN SELECT RAISE(ABORT, 'A task reserved for the session its plan names has only the offer made for the plan.'); END;
        CREATE TRIGGER team_claims_reserved BEFORE INSERT ON work_claims
          WHEN EXISTS (SELECT 1 FROM team_run_tasks rt
               JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
               JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
               JOIN work_tasks t ON t.id = rt.task AND json_extract(t.body, '$.project') IS r.project
             WHERE rt.task IS NEW.task AND rt.agent IS NOT NULL AND rt.agent IS NOT NEW.session)
          BEGIN SELECT RAISE(ABORT, 'This task is reserved for the session its plan names.'); END;
        -- A claim stands on a plan's offer only when it accepts one: pending, made for the plan, to this session.
        CREATE TRIGGER team_claims_plan_offer BEFORE INSERT ON work_claims
          WHEN NEW.basis = 'plan-offer' AND NOT EXISTS (
            SELECT 1 FROM work_offers o WHERE o.id IS NEW.offer AND o.maker = 'plan' AND o.state = 'pending' AND o.session IS NEW.session AND o.task IS NEW.task)
          BEGIN SELECT RAISE(ABORT, 'A claim stands on a plan''s offer only by accepting that pending offer.'); END;
        -- A proposal on a task that names a reviewer is reviewed only by that session.
        CREATE TRIGGER team_reviews_reserved BEFORE INSERT ON work_reviews
          WHEN EXISTS (SELECT 1 FROM team_run_tasks rt
               JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
               JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
               JOIN work_tasks t ON t.id = rt.task AND json_extract(t.body, '$.project') IS r.project
             WHERE rt.task IS NEW.task AND rt.reviewer IS NOT NULL AND rt.reviewer IS NOT NEW.session)
          BEGIN SELECT RAISE(ABORT, 'This task''s proposals are reviewed by the session its plan names.'); END;

        -- What the engine has done for each of a run's tasks. waiting: not offered yet (it waits to be Ready and
        -- for its session to have room). offered: the engine made its one offer. claimed: a session took it. owner:
        -- the engine does no more by itself, and the owner offers it again, names another session or releases it.
        -- listed says why the owner is shown the task, if it is, and last is the last thing that happened to it.
        -- found: what the change assessment found that needs the owner (JSON), and accepted: the ones the owner
        -- cleared, by key, so the same finding never marks the task twice. completed: what a completion by the
        -- project's rule assessed (JSON: when, each claim's session and time, the turns, and the last thing noted of its
        -- folders). late: the turns recorded afterwards that began before that completion (JSON).
        CREATE TABLE team_task_work (
          task TEXT PRIMARY KEY, run TEXT NOT NULL,
          phase TEXT NOT NULL DEFAULT 'waiting' CHECK (phase IN ('waiting', 'offered', 'claimed', 'owner')),
          offer TEXT, claim TEXT,
          listed TEXT, listed_at INTEGER, last TEXT,
          found TEXT NOT NULL DEFAULT '[]' CHECK (json_type(found) = 'array'),
          accepted TEXT NOT NULL DEFAULT '[]' CHECK (json_type(accepted) = 'array'),
          completed TEXT CHECK (completed IS NULL OR json_type(completed) = 'object'),
          late TEXT CHECK (late IS NULL OR json_type(late) = 'array'),
          updated_at INTEGER NOT NULL,
          CHECK (phase <> 'offered' OR offer IS NOT NULL),
          CHECK (phase <> 'claimed' OR claim IS NOT NULL),
          CHECK ((listed IS NULL) = (listed_at IS NULL)),
          CHECK (late IS NULL OR completed IS NOT NULL)
        ) WITHOUT ROWID;
        CREATE TRIGGER team_task_work_of BEFORE INSERT ON team_task_work
          WHEN NOT EXISTS (SELECT 1 FROM team_run_tasks rt WHERE rt.task IS NEW.task AND rt.run IS NEW.run)
          BEGIN SELECT RAISE(ABORT, 'The engine keeps this for a run''s task.'); END;
        CREATE TRIGGER team_task_work_fixed BEFORE UPDATE OF task, run ON team_task_work
          BEGIN SELECT RAISE(ABORT, 'A run''s task stays with its run.'); END;
        CREATE TRIGGER team_task_work_kept BEFORE DELETE ON team_task_work
          BEGIN SELECT RAISE(ABORT, 'A run''s task is kept with its run.'); END;
        -- A run that ends takes the offers made for its plan with it, in the statement that ends it, whatever ended it.
        CREATE TRIGGER team_offers_run_ended AFTER UPDATE OF state ON team_runs WHEN NEW.state = 'ended' AND OLD.state <> 'ended' BEGIN
          INSERT INTO work_events(at, action, outcome, reason, actor, task, revision, offer)
            SELECT max(NEW.ended_at, o.created_at), 'offer-end', 'ended', 'team-rules-ended', '{"kind":"engine","component":"team"}', o.task, o.revision, o.id
            FROM work_offers o JOIN team_run_tasks rt ON rt.task = o.task AND rt.run = NEW.id WHERE o.maker = 'plan' AND o.state = 'pending';
          INSERT INTO audit_log(at, actor, action, subject, outcome, reason)
            SELECT max(NEW.ended_at, o.created_at), '{"kind":"system","component":"team"}', 'work-offer-end', o.task, 'ended', 'team-rules-ended'
            FROM work_offers o JOIN team_run_tasks rt ON rt.task = o.task AND rt.run = NEW.id WHERE o.maker = 'plan' AND o.state = 'pending';
          UPDATE work_offers SET state = 'ended', reason = 'team-rules-ended', ended_at = max(NEW.ended_at, created_at)
            WHERE maker = 'plan' AND state = 'pending' AND task IN (SELECT rt.task FROM team_run_tasks rt WHERE rt.run = NEW.id);
        END;

        -- A session's own attempt to accept a plan's offer that was refused for room. When room returns with the
        -- offer still pending, each recorded attempt renews the offer's wake-up cause once.
        CREATE TABLE team_offer_attempts (
          offer TEXT NOT NULL, seq INTEGER NOT NULL CHECK (seq >= 1), at INTEGER NOT NULL, renewed_at INTEGER,
          PRIMARY KEY (offer, seq)
        ) WITHOUT ROWID;

        -- The plans that ended without approval (declined, or stale when the leader changed) after which the run's
        -- leader was asked for another: once for each.
        CREATE TABLE team_plan_asks (plan TEXT PRIMARY KEY, run TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;

        -- What a turn's record and its measured files can't say (src/team-baselines.ts): what changed in its folder from
        -- the last look before the turn began, and which files the snapshots leave out changed that always need the
        -- owner. 'files': those that need the owner, each { path, status, concern }, and no file's content. 'none': there
        -- was no look before the turn. 'place': the folder it ran in, by its path from the repository's root ('' there):
        -- its own measurement names files from that folder, and a path is judged from the root. 'alone': 0 when
        -- another session was at work in the same checkout meanwhile, so nobody can say which of them changed a file.
        -- 'counted': the other sessions its own measurement says it shared the folder with (src/turn-changes.ts), each by
        -- the turn record that was still being measured, or null where it was anything else. 'left_turns': the turn
        -- records of others in its time that were known to be over before it began, when it ended.
        -- Written only while Team is on in the folder's project.
        CREATE TABLE team_turn_checks (
          turn INTEGER PRIMARY KEY, -- turn_records.id
          state TEXT NOT NULL CHECK (state IN ('under-way', 'complete', 'failed', 'none')),
          files TEXT CHECK (files IS NULL OR json_type(files) = 'array'),
          place TEXT,
          alone INTEGER NOT NULL DEFAULT 1 CHECK (alone IN (0, 1)),
          counted TEXT CHECK (counted IS NULL OR json_type(counted) = 'array'),
          left_turns TEXT CHECK (left_turns IS NULL OR json_type(left_turns) = 'array'),
          CHECK ((state = 'complete') = (files IS NOT NULL))
        );
        CREATE INDEX team_turn_checks_open ON team_turn_checks(turn) WHERE state = 'under-way';
        CREATE TRIGGER team_turn_checks_new BEFORE INSERT ON team_turn_checks WHEN NEW.state IS NOT 'under-way' AND NEW.state IS NOT 'none'
          BEGIN SELECT RAISE(ABORT, 'A turn''s check begins when the turn does.'); END;
        CREATE TRIGGER team_turn_checks_final BEFORE UPDATE OF turn, state, files, place ON team_turn_checks WHEN OLD.state <> 'under-way' OR NEW.turn IS NOT OLD.turn
          BEGIN SELECT RAISE(ABORT, 'A turn''s check ends once.'); END;

        -- Every run's task the Team rules hold for now: its run hasn't ended, Team and agent claims are on in the run's
        -- project, and the task is in that project. Whatever is written below about a task is written only while it is
        -- here, read by the statement that writes. A task moved to another project is nothing of Team's there.
        CREATE VIEW team_ruled_tasks AS
          SELECT rt.task, rt.run FROM team_run_tasks rt
            JOIN team_runs r ON r.id = rt.run AND r.state <> 'ended'
            JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
            JOIN work_tasks t ON t.id = rt.task AND json_extract(t.body, '$.project') IS r.project;
        -- And those whose sessions' folders are looked at for them: also one the rule completed, until each of its folders
        -- was looked at once after that, though the completion ended its run. Team is still on, and the task still there.
        CREATE VIEW team_watched_tasks AS
          SELECT task, run FROM team_ruled_tasks
          UNION SELECT w.task, w.run FROM team_task_work w JOIN team_runs r ON r.id = w.run
            JOIN work_project_settings s ON s.project = r.project AND s.team <> 'off' AND s.mode <> 'off'
            JOIN work_tasks t ON t.id = w.task AND json_extract(t.body, '$.project') IS r.project
           WHERE w.completed IS NOT NULL;

        -- Every time a session had to do with a task: a claim it held, or an offer it was made, whether it took it or
        -- not. An offer counts from when the session could see it. 'ended' is null while it lasts.
        CREATE VIEW team_holds AS
          SELECT id AS hold, 'claim' AS kind, task, session, acquired_at AS began, CASE state WHEN 'active' THEN NULL ELSE ended_at END AS ended FROM work_claims
          UNION ALL SELECT id, 'offer', task, session, pending_at, ended_at FROM work_offers WHERE pending_at IS NOT NULL;

        -- Where each of those on a run's task stands among its session's turn records. Records are numbered in the order
        -- they are made, so what had been recorded when it began, and when it ended, says which turns are its own
        -- whatever a clock said: 'after' and 'until' are the last record's number at each, 'during' the session's turn
        -- that was open when it began.
        CREATE TABLE team_hold_marks (hold TEXT PRIMARY KEY, after INTEGER NOT NULL, during INTEGER, until INTEGER) WITHOUT ROWID;
        -- Those whose session's turn records are no longer whole: each record removed that was one of its turns, whatever
        -- removed it. What a turn changed can't be assessed once its record is gone, so the hold says that it is. One
        -- removed while still open is taken to have lasted. A turn below zero is no record: see team_clock_back_read.
        CREATE TABLE team_hold_gaps (hold TEXT NOT NULL, turn INTEGER NOT NULL, PRIMARY KEY (hold, turn)) WITHOUT ROWID;
        -- The folders those sessions worked in meanwhile, as the ledger knew them: the engine notes the one a session is
        -- in as its claim or offer begins, and each one it goes to is noted as the ledger learns of it. Whatever changes
        -- in one of them that always needs the owner is theirs to decide for the task, whoever changed it. 'closed': the folder was looked at
        -- after the claim or the offer ended, so nothing that changes from then on is about it.
        CREATE TABLE team_hold_folders (
          hold TEXT NOT NULL, folder TEXT NOT NULL, closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)), PRIMARY KEY (hold, folder)
        ) WITHOUT ROWID;
        CREATE INDEX team_hold_folders_open ON team_hold_folders(hold) WHERE closed = 0;
        CREATE TRIGGER team_holds_moved AFTER UPDATE OF cwd ON sessions WHEN NEW.cwd IS NOT NULL AND NEW.cwd IS NOT OLD.cwd BEGIN
          INSERT OR IGNORE INTO team_hold_folders(hold, folder)
            SELECT h.hold, NEW.cwd FROM team_holds h JOIN team_ruled_tasks rt ON rt.task = h.task
            WHERE h.session = NEW.key AND h.ended IS NULL;
        END;
        -- The last look at each folder (src/team-baselines.ts), so that what changed between it and the next one is known
        -- also when the engine stopped in between: the state in the snapshot store, and the size and the time of each
        -- watched file that state leaves out, or only that it is there. No file's content. 'logs': how long each log of the folder's sessions was
        -- when the look was finished. What is read beyond that was written later, whatever any clock says.
        CREATE TABLE team_folder_looks (
          folder TEXT PRIMARY KEY, tree TEXT NOT NULL, left_out TEXT NOT NULL CHECK (json_type(left_out) = 'object'),
          logs TEXT NOT NULL CHECK (json_type(logs) = 'object'), at INTEGER NOT NULL
        ) WITHOUT ROWID;
        -- What no turn that is assessed for the task accounts for, while the task was offered or held. 'folder': between
        -- two looks at a folder of its sessions, 'files' changed that always need the owner, or null when that couldn't
        -- be told; 'session' is whose turn alone it was made in, if one's. 'mark': the log of 'session' told of a turn
        -- that has no record.
        CREATE TABLE team_task_strays (
          id INTEGER PRIMARY KEY, task TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('folder', 'mark')), session TEXT,
          files TEXT CHECK (files IS NULL OR json_type(files) = 'array'), at INTEGER NOT NULL
        );
        CREATE INDEX team_task_strays_task ON team_task_strays(task);
        CREATE TRIGGER team_task_strays_fixed BEFORE UPDATE ON team_task_strays BEGIN SELECT RAISE(ABORT, 'What no turn accounts for stays noted.'); END;
        CREATE TRIGGER team_task_strays_kept BEFORE DELETE ON team_task_strays BEGIN SELECT RAISE(ABORT, 'What no turn accounts for stays noted.'); END;
        CREATE TRIGGER team_holds_claim AFTER INSERT ON work_claims WHEN NEW.state = 'active'
          AND EXISTS (SELECT 1 FROM team_ruled_tasks rt WHERE rt.task = NEW.task) BEGIN
          INSERT OR IGNORE INTO team_hold_marks(hold, after, during)
            VALUES (NEW.id, (SELECT coalesce(max(id), 0) FROM turn_records), (SELECT max(id) FROM turn_records WHERE session = NEW.session AND ended IS NULL));
        END;
        CREATE TRIGGER team_holds_offer AFTER INSERT ON work_offers WHEN NEW.state = 'pending'
          AND EXISTS (SELECT 1 FROM team_ruled_tasks rt WHERE rt.task = NEW.task) BEGIN
          INSERT OR IGNORE INTO team_hold_marks(hold, after, during)
            VALUES (NEW.id, (SELECT coalesce(max(id), 0) FROM turn_records), (SELECT max(id) FROM turn_records WHERE session = NEW.session AND ended IS NULL));
        END;
        CREATE TRIGGER team_holds_offer_released AFTER UPDATE OF state ON work_offers WHEN OLD.state = 'held' AND NEW.state = 'pending'
          AND EXISTS (SELECT 1 FROM team_ruled_tasks rt WHERE rt.task = NEW.task) BEGIN
          INSERT OR IGNORE INTO team_hold_marks(hold, after, during)
            VALUES (NEW.id, (SELECT coalesce(max(id), 0) FROM turn_records), (SELECT max(id) FROM turn_records WHERE session = NEW.session AND ended IS NULL));
        END;
        CREATE TRIGGER team_holds_claim_ended AFTER UPDATE OF state ON work_claims WHEN OLD.state = 'active' AND NEW.state <> 'active'
          AND EXISTS (SELECT 1 FROM team_ruled_tasks rt WHERE rt.task = NEW.task) BEGIN
          UPDATE team_hold_marks SET until = (SELECT coalesce(max(id), 0) FROM turn_records) WHERE hold = NEW.id;
          -- See team_clock_back_read, below.
          INSERT OR IGNORE INTO team_hold_gaps(hold, turn) SELECT NEW.id, -f.read_at FROM session_files f WHERE f.session = NEW.session AND f.read_at > NEW.ended_at;
        END;
        CREATE TRIGGER team_holds_offer_ended AFTER UPDATE OF state ON work_offers WHEN OLD.state = 'pending' AND NEW.state <> 'pending'
          AND EXISTS (SELECT 1 FROM team_ruled_tasks rt WHERE rt.task = NEW.task) BEGIN
          UPDATE team_hold_marks SET until = (SELECT coalesce(max(id), 0) FROM turn_records) WHERE hold = NEW.id;
          -- See team_clock_back_read, below.
          INSERT OR IGNORE INTO team_hold_gaps(hold, turn) SELECT NEW.id, -f.read_at FROM session_files f WHERE f.session = NEW.session AND f.read_at > NEW.ended_at;
        END;
        -- The turns of each: a turn is one of its own if either its times or the order of the records say so, on each
        -- side. Only a turn that both put outside is left out, so a clock set back leaves none out that was recorded,
        -- and a record read late is still placed by its times. The number of one that only a late copy of the log held
        -- ('late') says nothing of when it was, so its times alone do. One with no marks has every turn there is.
        CREATE VIEW team_hold_turns AS
          SELECT h.hold, h.kind, h.task, h.session, t.id AS turn FROM team_holds h JOIN turn_records t ON t.session = h.session
            LEFT JOIN team_hold_marks m ON m.hold = h.hold
          WHERE (t.ended_at IS NULL OR t.ended_at >= h.began OR m.hold IS NULL OR (t.late = 0 AND t.id > m.after) OR t.id IS m.during)
            AND (h.ended IS NULL OR t.started_at <= h.ended OR m.until IS NULL OR t.id <= m.until);
        CREATE TRIGGER team_turns_gone BEFORE DELETE ON turn_records BEGIN
          INSERT OR IGNORE INTO team_hold_gaps(hold, turn)
            SELECT v.hold, OLD.id FROM team_hold_turns v JOIN team_ruled_tasks rt ON rt.task = v.task
            WHERE v.turn = OLD.id;
        END;
        -- The clock was set back while it lasted. What the log says from then on can have the time of something read
        -- before, be taken for that and get no record, so the records can't place what isn't in them. The ledger sees
        -- it where a time that only ever grows would shrink: the session's log is read, or its claim or offer ends,
        -- earlier than its log was read before. Noted under that later time, as a number no record has, so once each time.
        CREATE TRIGGER team_clock_back_read BEFORE UPDATE OF read_at ON session_files WHEN NEW.read_at < OLD.read_at BEGIN
          INSERT OR IGNORE INTO team_hold_gaps(hold, turn)
            SELECT h.hold, -OLD.read_at FROM team_holds h JOIN team_ruled_tasks rt ON rt.task = h.task
            WHERE h.session = NEW.session AND h.ended IS NULL;
        END;
        CREATE TRIGGER team_hold_gaps_fixed BEFORE UPDATE ON team_hold_gaps BEGIN SELECT RAISE(ABORT, 'A record lost from under a claim or an offer stays noted.'); END;
        CREATE TRIGGER team_hold_gaps_kept BEFORE DELETE ON team_hold_gaps BEGIN SELECT RAISE(ABORT, 'A record lost from under a claim or an offer stays noted.'); END;
      `);
    },
  },
  {
    version: 44,
    description: "Team: wake-ups and the causes they stand for",
    up(db) {
      // docs/adr/0007-team-coordination-loop.md, "Wake-ups" (src/team-wakes.ts). Storage holds the rules whatever
      // writes: a recipient has at most one wake-up waiting and at most one outstanding; a settled wake-up never
      // changes; a cause is one row for one recipient, reason and record, however often it arises; a cause its
      // recipient was sent or has seen is renewed only by what that recipient itself did, an attempt that was
      // refused or a turn that ended, each once; and a run that ends cancels what waits for it in the statement that
      // ends it.
      /** A message its recipient has, or may have. A reply that waits to be fetched, or for its turn to end, has reached nobody yet. */
      const REACHED = "('queued', 'observed', 'uncertain', 'retrieved')";
      /** A message its recipient's client has started on, or fetched: only that is known to have arrived. */
      const STARTED = "('observed', 'retrieved')";
      db.exec(`
        CREATE TABLE team_wakes (
          id TEXT PRIMARY KEY, run TEXT NOT NULL,
          recipient TEXT NOT NULL, -- "<agent>:<session id>"
          state TEXT NOT NULL CHECK (state IN ('waiting', 'sending', 'sent', 'answered', 'unanswered', 'uncertain', 'refused', 'cancelled')),
          hold TEXT CHECK (hold IS NULL OR hold IN ('grouping', 'outstanding', 'paused', 'turn-limit', 'busy', 'closed', 'not-ready', 'sessions-working', 'low-memory', 'billing', 'not-permitted', 'folder-busy')),
          folder_since INTEGER, -- when another session's turn in the recipient's folder was first all that held it
          message TEXT,   -- the messaging journal's id, once a send was allowed
          causes TEXT CHECK (causes IS NULL OR json_type(causes) = 'array'), -- what it was sent for
          created_at INTEGER NOT NULL, sending_at INTEGER, sent_at INTEGER,
          handed_at INTEGER,  -- when it left, or may have: right before the handoff, after every wait
          upto TEXT CHECK (upto IS NULL OR json_type(upto) = 'object'), -- how far the ledger had got then (LedgerPlace, src/team-work.ts)
          settled_at INTEGER,
          dismissed_at INTEGER, -- the owner dismissed an uncertain one
          CHECK (hold IS NULL OR state = 'waiting'),
          CHECK ((state IN ('waiting', 'cancelled')) = (message IS NULL)),
          CHECK ((message IS NULL) = (causes IS NULL)),
          CHECK ((message IS NULL) = (sending_at IS NULL)),
          CHECK ((message IS NULL) = (handed_at IS NULL)),
          CHECK (dismissed_at IS NULL OR state = 'uncertain'),
          CHECK ((settled_at IS NOT NULL) = (state IN ('answered', 'unanswered', 'refused', 'cancelled') OR dismissed_at IS NOT NULL))
        ) WITHOUT ROWID;
        -- The computer's clock was set back: up to untold, a time may be from before that, and says nothing of what came later.
        CREATE TABLE team_wake_clock (one INTEGER PRIMARY KEY CHECK (one = 1), untold INTEGER NOT NULL) STRICT;
        CREATE UNIQUE INDEX team_wakes_one_waiting ON team_wakes(recipient) WHERE state = 'waiting';
        CREATE UNIQUE INDEX team_wakes_one_outstanding ON team_wakes(recipient)
          WHERE state IN ('sending', 'sent') OR (state = 'uncertain' AND dismissed_at IS NULL);
        CREATE UNIQUE INDEX team_wakes_message ON team_wakes(message) WHERE message IS NOT NULL;
        CREATE INDEX team_wakes_run ON team_wakes(run, created_at);
        CREATE TRIGGER team_wakes_new BEFORE INSERT ON team_wakes
          WHEN NEW.state IS NOT 'waiting' OR NOT EXISTS (SELECT 1 FROM team_runs WHERE id IS NEW.run AND state <> 'ended')
          BEGIN SELECT RAISE(ABORT, 'A wake-up is waiting when it is recorded, for a run that hasn''t ended.'); END;
        CREATE TRIGGER team_wakes_final BEFORE UPDATE ON team_wakes
          WHEN OLD.state IN ('answered', 'unanswered', 'refused', 'cancelled') OR OLD.dismissed_at IS NOT NULL
          BEGIN SELECT RAISE(ABORT, 'A settled wake-up never changes.'); END;
        -- While it is outstanding it follows its message in the journal, which may still learn that the message was
        -- refused, that nobody can tell, or that it arrived after all. It never waits or is sent again.
        CREATE TRIGGER team_wakes_moves BEFORE UPDATE OF state ON team_wakes
          WHEN NEW.state IS NOT OLD.state AND NOT (
            (OLD.state = 'waiting' AND NEW.state IN ('sending', 'cancelled'))
            OR (OLD.state = 'sending' AND NEW.state IN ('sent', 'refused', 'uncertain', 'answered'))
            OR (OLD.state = 'sent' AND NEW.state IN ('answered', 'unanswered', 'uncertain', 'refused'))
            OR (OLD.state = 'uncertain' AND NEW.state IN ('answered', 'sent', 'refused')))
          BEGIN SELECT RAISE(ABORT, 'A wake-up moves only forward.'); END;
        CREATE TRIGGER team_wakes_fixed BEFORE UPDATE OF id, recipient, created_at ON team_wakes
          BEGIN SELECT RAISE(ABORT, 'A wake-up stays with its recipient.'); END;
        -- A session has one waiting wake-up, and work in more than one run may want it. While it waits it may be given
        -- to another run that hasn't ended, so a run it can't go for never keeps it from one it can.
        CREATE TRIGGER team_wakes_run_fixed BEFORE UPDATE OF run ON team_wakes
          WHEN NEW.run IS NOT OLD.run AND (OLD.state <> 'waiting' OR NEW.state <> 'waiting'
            OR NOT EXISTS (SELECT 1 FROM team_runs WHERE id IS NEW.run AND state <> 'ended'))
          BEGIN SELECT RAISE(ABORT, 'A wake-up stays with its run once it is sent.'); END;
        -- Its message, its causes and its time never change: a wake-up that would go for less isn't handed over.
        CREATE TRIGGER team_wakes_sent_once BEFORE UPDATE OF message, causes, sending_at ON team_wakes
          WHEN OLD.message IS NOT NULL AND (NEW.message IS NOT OLD.message OR NEW.sending_at IS NOT OLD.sending_at OR NEW.causes IS NOT OLD.causes)
          BEGIN SELECT RAISE(ABORT, 'A wake-up is sent at most once.'); END;
        CREATE TRIGGER team_wakes_kept BEFORE DELETE ON team_wakes
          BEGIN SELECT RAISE(ABORT, 'A wake-up is kept.'); END;

        -- One row per recipient, reason and record, however often it arises. recipient NULL means whichever
        -- designation leads the run when it is sent: the leader's own reasons, and only those. 'seen' means a
        -- list_tasks answer to the recipient showed it. settled_at is when it last left waiting.
        CREATE TABLE team_wake_causes (
          seq INTEGER PRIMARY KEY, run TEXT NOT NULL, recipient TEXT,
          reason TEXT NOT NULL CHECK (reason IN ('plan-requested', 'task-offered', 'review-ready', 'changes-requested', 'work-open', 'task-blocked', 'task-stalled', 'task-done', 'plan-decided')),
          subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 200),
          task TEXT CHECK (task IS NULL OR length(task) BETWEEN 1 AND 200),
          state TEXT NOT NULL CHECK (state IN ('waiting', 'sent', 'seen', 'dropped')),
          why TEXT CHECK (why IS NULL OR why IN ('gone', 'run-ended')),
          wake TEXT,    -- the wake-up it was last sent with
          leader TEXT,  -- for a leader's cause: the designation it was sent to or seen by
          attempt TEXT, -- what the recipient itself did that last renewed it after it was told: a refused attempt, or a turn that ended
          armed INTEGER NOT NULL, -- its place among every arising, so a read settles only what arose before it
          not_before INTEGER, -- a wake-up with nothing else to go for waits until then: a minute after the turn that raised it ended
          raised INTEGER NOT NULL DEFAULT 1 CHECK (raised >= 1),
          first_at INTEGER NOT NULL, at INTEGER NOT NULL, settled_at INTEGER,
          upto TEXT CHECK (upto IS NULL OR json_type(upto) = 'object'), -- how far the ledger had got when a read last showed it
          CHECK ((recipient IS NULL) = (reason IN ('plan-requested', 'task-blocked', 'task-stalled', 'task-done', 'plan-decided'))),
          CHECK ((state = 'dropped') = (why IS NOT NULL)),
          CHECK ((state = 'waiting') = (settled_at IS NULL)),
          CHECK (state <> 'sent' OR wake IS NOT NULL),
          CHECK (state <> 'waiting' OR (wake IS NULL AND leader IS NULL))
        );
        CREATE UNIQUE INDEX team_wake_causes_one ON team_wake_causes(run, coalesce(recipient, ''), reason, subject);
        CREATE INDEX team_wake_causes_state ON team_wake_causes(state, run);
        CREATE INDEX team_wake_causes_wake ON team_wake_causes(wake) WHERE wake IS NOT NULL;
        -- What the recipient itself did that raised a cause: its own refused attempts, by their ids, and its turns that
        -- ended with the work unfinished, as 'turn:<session>:<turn record>'. Each raises it once, at one count of
        -- 'raised'.
        CREATE TABLE team_wake_attempts (
          cause INTEGER NOT NULL, attempt TEXT NOT NULL CHECK (length(attempt) BETWEEN 1 AND 200),
          raised INTEGER NOT NULL, at INTEGER NOT NULL,
          upto TEXT NOT NULL CHECK (json_type(upto) = 'object'), -- how far the ledger had got: only what came after is new
          PRIMARY KEY (cause, attempt), UNIQUE (cause, raised)
        ) WITHOUT ROWID;
        CREATE TRIGGER team_wake_attempts_fixed BEFORE UPDATE ON team_wake_attempts
          BEGIN SELECT RAISE(ABORT, 'A recorded attempt never changes.'); END;
        CREATE TRIGGER team_wake_attempts_kept BEFORE DELETE ON team_wake_attempts
          BEGIN SELECT RAISE(ABORT, 'A recorded attempt is kept.'); END;
        CREATE TRIGGER team_wake_causes_new BEFORE INSERT ON team_wake_causes
          WHEN NEW.state IS NOT 'waiting' OR NEW.attempt IS NOT NULL OR NOT EXISTS (SELECT 1 FROM team_runs WHERE id IS NEW.run AND state <> 'ended')
            OR (NEW.task IS NOT NULL AND NOT EXISTS (SELECT 1 FROM team_ruled_tasks WHERE task IS NEW.task AND run IS NEW.run))
          BEGIN SELECT RAISE(ABORT, 'A cause is waiting when it is recorded, for a run that hasn''t ended and a task its rules hold for.'); END;
        -- A cause that left waiting waits again in five cases only. The journal says its wake-up's message definitely
        -- didn't arrive, whenever it learned that. It was dropped because it no longer stood, which told nobody. What
        -- its recipient itself did renews it, once each: only for a named recipient's, or the plan the leader is asked
        -- for. The owner dismissed the uncertain wake-up it went with. Or, for a leader's cause, another designation
        -- leads the run now. Nothing any other session does renews one.
        CREATE TRIGGER team_wake_causes_renewed BEFORE UPDATE OF state ON team_wake_causes
          WHEN NEW.state = 'waiting' AND OLD.state <> 'waiting' AND NOT (
            (OLD.state = 'sent' AND EXISTS (SELECT 1 FROM team_wakes w JOIN agent_messages m ON m.id = w.message WHERE w.id = OLD.wake AND m.state = 'failed'))
            OR (OLD.state = 'sent' AND EXISTS (SELECT 1 FROM team_wakes w WHERE w.id = OLD.wake AND w.dismissed_at IS NOT NULL))
            OR (OLD.state = 'dropped' AND OLD.why = 'gone')
            OR ((OLD.recipient IS NOT NULL OR OLD.reason = 'plan-requested') AND NEW.attempt IS NOT NULL AND NEW.raised = OLD.raised + 1
              AND EXISTS (SELECT 1 FROM team_wake_attempts a WHERE a.cause = OLD.seq AND a.attempt = NEW.attempt AND a.raised = NEW.raised))
            OR (OLD.recipient IS NULL AND (SELECT leader FROM team_runs WHERE id = OLD.run) IS NOT NULL
              AND (SELECT leader FROM team_runs WHERE id = OLD.run) IS NOT OLD.leader))
          BEGIN SELECT RAISE(ABORT, 'A cause is renewed only by what its recipient itself did.'); END;
        CREATE TRIGGER team_wake_causes_counted BEFORE UPDATE OF raised, attempt ON team_wake_causes
          WHEN NEW.raised < OLD.raised OR (NEW.attempt IS NOT OLD.attempt AND NOT (NEW.state = 'waiting' AND OLD.state <> 'waiting'))
          BEGIN SELECT RAISE(ABORT, 'An attempt is recorded on a cause only when it renews it.'); END;
        CREATE TRIGGER team_wake_causes_ended BEFORE UPDATE ON team_wake_causes
          WHEN OLD.why IS 'run-ended' OR (NEW.state = 'waiting' AND OLD.state <> 'waiting'
            AND NOT EXISTS (SELECT 1 FROM team_runs WHERE id = OLD.run AND state <> 'ended'))
          BEGIN SELECT RAISE(ABORT, 'Nothing arises for a run that has ended.'); END;
        CREATE TRIGGER team_wake_causes_moves BEFORE UPDATE OF state ON team_wake_causes
          WHEN NEW.state IS NOT OLD.state AND NOT (
            (OLD.state = 'waiting' AND NEW.state IN ('sent', 'seen', 'dropped'))
            OR (OLD.state = 'sent' AND NEW.state IN ('seen', 'waiting', 'dropped'))
            OR (OLD.state IN ('seen', 'dropped') AND NEW.state = 'waiting'))
          BEGIN SELECT RAISE(ABORT, 'A cause moves only as a wake-up does.'); END;
        CREATE TRIGGER team_wake_causes_fixed BEFORE UPDATE OF seq, run, recipient, reason, subject, task, first_at ON team_wake_causes
          BEGIN SELECT RAISE(ABORT, 'A cause stays about the same record for the same recipient.'); END;
        CREATE TRIGGER team_wake_causes_kept BEFORE DELETE ON team_wake_causes
          BEGIN SELECT RAISE(ABORT, 'A cause is kept.'); END;

        -- The folder a turn's session was in when its start was read, which is the one its changes are measured in: a
        -- session may move on within its turn. NULL: it isn't known, as for a turn that was open before this column.
        ALTER TABLE turn_records ADD COLUMN folder TEXT;
        CREATE TRIGGER team_wakes_turn_folder BEFORE UPDATE OF folder ON turn_records
          BEGIN SELECT RAISE(ABORT, 'Where a turn began never changes.'); END;
        -- When the message a run was charged for left, or may have: right before the handoff, after every wait. Only a
        -- turn that began after that is the one it started. NULL: it was charged before this column.
        ALTER TABLE team_turns ADD COLUMN handed_at INTEGER;

        -- What a session left undone, turn after turn (src/team-owed.ts): it was told, its turn ended without any work
        -- on the run, it was told once more, and that turn ended the same way. The engine tells it no more until it
        -- works on the run again or the item is no longer its to do, which ends the entry. 'subject' is the offer,
        -- claim, review, proposal or run; 'held' the event that listed the task for the owner, which the leader's cause
        -- names; 'turn' the last turn that did nothing.
        CREATE TABLE team_stalls (
          seq INTEGER PRIMARY KEY, run TEXT NOT NULL, session TEXT NOT NULL,
          reason TEXT NOT NULL CHECK (reason IN ('plan-requested', 'task-offered', 'review-ready', 'changes-requested', 'work-open')),
          subject TEXT NOT NULL, task TEXT, held INTEGER, turn INTEGER NOT NULL, at INTEGER NOT NULL, ended_at INTEGER,
          CHECK ((task IS NULL) = (reason = 'plan-requested')),
          CHECK ((task IS NULL) = (held IS NULL))
        );
        CREATE UNIQUE INDEX team_stalls_open ON team_stalls(run, session, reason, subject) WHERE ended_at IS NULL;
        CREATE INDEX team_stalls_task ON team_stalls(task) WHERE ended_at IS NULL;
        CREATE TRIGGER team_stalls_fixed BEFORE UPDATE ON team_stalls
          WHEN OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL OR NEW.run IS NOT OLD.run OR NEW.session IS NOT OLD.session OR NEW.reason IS NOT OLD.reason
            OR NEW.subject IS NOT OLD.subject OR NEW.task IS NOT OLD.task OR NEW.held IS NOT OLD.held OR NEW.turn IS NOT OLD.turn OR NEW.at IS NOT OLD.at
          BEGIN SELECT RAISE(ABORT, 'A stall is recorded once, and ends once.'); END;
        CREATE TRIGGER team_stalls_kept BEFORE DELETE ON team_stalls
          BEGIN SELECT RAISE(ABORT, 'A stall is kept.'); END;

        -- What the worker of a run's task said it is blocked on (src/team-blockers.ts): one row for each blocker of a
        -- task at one revision, by what was said ('said', without case, spacing and punctuation) and the task it names.
        -- 'current': the last the worker reported, and nothing ended it. A task has at most one. Whether its worker
        -- waits, whether the leader was told and whose it is to settle is counted from team_blockers_facts.
        CREATE TABLE team_blockers (
          id INTEGER PRIMARY KEY, run TEXT NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL,
          said TEXT NOT NULL, waits_on TEXT,
          state TEXT NOT NULL CHECK (state IN ('current', 'over')),
          subject TEXT,  -- the leader's cause for it; none once what it waited for is done: it is told anew if it comes back
          renamed INTEGER NOT NULL DEFAULT 0 CHECK (renamed IN (0, 1)), -- it was given another subject, since the first told nobody of it
          -- The report that named it last: its claim, the claim's session, its note, its event and its time.
          claim TEXT NOT NULL, session TEXT NOT NULL, note INTEGER NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL,
          done_before INTEGER, -- the revision that had made the named task done by then, if it was
          circle INTEGER NOT NULL DEFAULT 0 CHECK (circle IN (0, 1)), -- the task it names waits for this one, so it is the owner's until that is over
          anew INTEGER NOT NULL DEFAULT 0, -- what was told and answered up to this report no longer counts against it: the named task was done since
          news INTEGER NOT NULL DEFAULT 0 CHECK (news IN (0, 1)), first_seq INTEGER NOT NULL, -- whether naming it the first time told the run something, and that report's event
          CHECK (state <> 'current' OR subject IS NOT NULL)
        );
        CREATE UNIQUE INDEX team_blockers_one ON team_blockers(task, revision, said, coalesce(waits_on, ''));
        CREATE UNIQUE INDEX team_blockers_current ON team_blockers(task) WHERE state = 'current';
        CREATE INDEX team_blockers_claim ON team_blockers(claim);
        CREATE INDEX team_blockers_session ON team_blockers(session);
        CREATE INDEX team_blockers_subject ON team_blockers(subject);
        CREATE TRIGGER team_blockers_new BEFORE INSERT ON team_blockers
          WHEN NEW.state IS NOT 'current' OR NOT EXISTS (SELECT 1 FROM team_ruled_tasks WHERE task IS NEW.task AND run IS NEW.run)
          BEGIN SELECT RAISE(ABORT, 'A blocker is current when it is recorded, on a task the Team rules hold for.'); END;
        CREATE TRIGGER team_blockers_fixed BEFORE UPDATE OF id, run, task, revision, said, waits_on, first_seq, news ON team_blockers
          BEGIN SELECT RAISE(ABORT, 'A blocker stays about the same task and the same words.'); END;
        CREATE TRIGGER team_blockers_kept BEFORE DELETE ON team_blockers
          BEGIN SELECT RAISE(ABORT, 'A blocker is kept.'); END;

        -- What happened to a task's blockers, one row each, in the order it happened. A telling and an answer have a
        -- fate of their own: one that turns out never to have arrived has 'failed', and takes nothing else with it.
        --   'told'      the leader was told of the blocker, by a wake-up its client started on or its own read
        --   'answer'    a message to the worker, of whoever led the run at that moment ('m') or for the owner ('o'), or
        --               the owner's word against what it proposed ('d'). After the owner's, what was the owner's to
        --               settle of the task no longer is
        --   'act'       another approved revision ('r<revision>'), or the named task was done ('s')
        --   'escalated' the task's blockers at this revision are the owner's from here on, until the owner answers
        CREATE TABLE team_blockers_facts (
          id INTEGER PRIMARY KEY, task TEXT NOT NULL, revision INTEGER NOT NULL, blocker INTEGER,
          claim TEXT, report INTEGER, note INTEGER, -- the report it is about
          kind TEXT NOT NULL CHECK (kind IN ('told', 'answer', 'act', 'escalated')),
          how TEXT, -- as above
          ref TEXT NOT NULL, -- the wake-up, the read, the message, the reply or the event that it is
          state TEXT NOT NULL DEFAULT 'stands' CHECK (state IN ('stands', 'failed', 'sent')), -- 'sent': the owner's reply on its way, which counts for nothing yet
          follow INTEGER NOT NULL DEFAULT 0 CHECK (follow IN (0, 1)), -- the owner's reply while it is on its way: its channel is asked what became of it
          receipt TEXT, -- the id its channel gave that reply, written once: an engine that starts later asks the channel by it
          at INTEGER NOT NULL,
          ground TEXT CHECK (ground IS NULL OR (kind = 'escalated' AND json_type(ground) = 'array')), -- an escalation made because these answers (their ids) didn't settle the blocker: a record of why
          CHECK ((blocker IS NULL) = (kind = 'escalated')),
          CHECK ((how IS NULL) = (kind IN ('told', 'escalated')))
        );
        CREATE UNIQUE INDEX team_blockers_facts_one ON team_blockers_facts(ref, kind, task, revision, coalesce(blocker, 0));
        CREATE INDEX team_blockers_facts_task ON team_blockers_facts(task, revision, kind);
        CREATE INDEX team_blockers_facts_blocker ON team_blockers_facts(blocker, kind);
        CREATE INDEX team_blockers_facts_claim ON team_blockers_facts(claim);
        CREATE INDEX team_blockers_facts_follow ON team_blockers_facts(at) WHERE follow = 1;
        CREATE TRIGGER team_blockers_facts_fixed BEFORE UPDATE OF task, revision, blocker, claim, report, note, kind, how, ref, ground ON team_blockers_facts
          BEGIN SELECT RAISE(ABORT, 'What happened to a blocker never changes.'); END;
        -- Nor do its place in the order of what happened and its time, with one exception. The owner's reply is written
        -- when it is handed over, and it happens when its client starts on it: in the statement that makes it stand it
        -- takes the place after everything recorded so far, and that time. What the leader was told while the reply
        -- was on its way came before it, as it does for a message, whose answer is written when its client starts on it.
        CREATE TRIGGER team_blockers_facts_placed BEFORE UPDATE OF id, at ON team_blockers_facts
          WHEN NOT (OLD.state = 'sent' AND NEW.state = 'stands' AND NEW.at >= OLD.at AND NEW.id > (SELECT max(id) FROM team_blockers_facts))
          BEGIN SELECT RAISE(ABORT, 'What happened to a blocker never changes.'); END;
        CREATE TRIGGER team_blockers_facts_final BEFORE UPDATE OF state ON team_blockers_facts WHEN OLD.state = 'failed' AND NEW.state <> 'failed'
          BEGIN SELECT RAISE(ABORT, 'What never arrived stays so.'); END;
        CREATE TRIGGER team_blockers_facts_kept BEFORE DELETE ON team_blockers_facts
          BEGIN SELECT RAISE(ABORT, 'What happened to a blocker is kept.'); END;
        -- What a worker waits for now: its last report, and no answer to that report stands.
        CREATE VIEW team_blockers_waiting AS SELECT b.* FROM team_blockers b WHERE b.state = 'current'
          AND NOT EXISTS (SELECT 1 FROM team_blockers_facts f WHERE f.blocker = b.id AND f.kind IN ('answer', 'act') AND f.state = 'stands' AND f.report = b.seq);
        -- The tasks, each at its revision, whose blockers are the owner's now: no answer of the owner's since stands.
        -- Its ground says why one was made, where that was an answer that didn't settle the blocker. It is a record: an
        -- answer that stands stays so, so an escalation ends only by the owner's answer or another approved revision.
        CREATE VIEW team_blockers_owners AS SELECT DISTINCT e.task, e.revision FROM team_blockers_facts e WHERE e.kind = 'escalated'
          AND NOT EXISTS (SELECT 1 FROM team_blockers_facts o WHERE o.task = e.task AND o.revision = e.revision AND o.kind = 'answer' AND o.how IN ('o', 'd') AND o.state = 'stands' AND o.id > e.id);

        -- The leader is told of a blocker when its client starts on a wake-up that went for it, while it is what the
        -- worker reported last, or when the leader's own read showed it. A wake-up that is with the client and not
        -- started, or of which nobody can tell whether it arrived, has told nobody yet, and one that fails never did. It
        -- is written in the statement that records the start, as an answer by message is. So a telling, once recorded,
        -- is never taken away, and nothing that was decided by the count of them has to be put right afterwards.
        -- What the wake-up went for is what it recorded of itself when it left (team_wakes.causes), not what its
        -- causes say now: when the owner replaces the leader they wait again for the next one, and the leader the
        -- wake-up went to was told all the same, whether the engine hears of the start before that or after.
        CREATE TRIGGER team_blockers_delivered AFTER UPDATE OF state ON agent_messages
          WHEN NEW.state IN ${STARTED} AND OLD.state NOT IN ${STARTED} AND EXISTS (SELECT 1 FROM team_wakes WHERE message = NEW.id) BEGIN
          INSERT OR IGNORE INTO team_blockers_facts(task, revision, blocker, claim, report, note, kind, ref, at)
            SELECT b.task, b.revision, b.id, b.claim, b.seq, b.note, 'told', 'wake:' || w.id, NEW.updated_at
              FROM team_wakes w JOIN team_blockers b ON b.run = w.run AND b.state = 'current'
             WHERE w.message = NEW.id AND b.task IN (SELECT task FROM team_ruled_tasks)
               AND b.subject IN (SELECT json_extract(c.value, '$.subject') FROM json_each(w.causes) c WHERE json_extract(c.value, '$.reason') = 'task-blocked');
        END;
        -- The tellings: each stands from when it was recorded.
        CREATE VIEW team_blockers_tellings AS SELECT f.* FROM team_blockers_facts f WHERE f.kind = 'told' AND f.state = 'stands';
        CREATE TRIGGER team_blockers_shown AFTER UPDATE OF state ON team_wake_causes
          WHEN NEW.reason = 'task-blocked' AND NEW.state = 'seen' AND OLD.state <> 'seen' BEGIN
          INSERT OR IGNORE INTO team_blockers_facts(task, revision, blocker, claim, report, note, kind, ref, at)
            SELECT task, revision, id, claim, seq, note, 'told', 'read:' || NEW.seq || ':' || NEW.armed, NEW.settled_at FROM team_blockers
             WHERE run = NEW.run AND subject = NEW.subject;
        END;
        -- What a message to a session that is blocked was written after: the last event by then. What it answers is told
        -- by that, never by times, since the computer's clock can be set back in between. A message with no row was
        -- written when its recipient waited for nothing that the Team rules hold for: with Team off, or after its run,
        -- nothing is written.
        CREATE TABLE team_blockers_written (message TEXT PRIMARY KEY, after INTEGER NOT NULL) WITHOUT ROWID;
        -- The blockers a message was its run's leader's to answer when it was written: its sender led the run then, and
        -- the blocker was neither the owner's nor in a circle. Who leads the run when the recipient's client starts on
        -- the message, or when the engine hears of that, makes no difference, and neither does whose the blocker has
        -- become since: the engine hears of a start at a moment of its own, and that must decide nothing.
        CREATE TABLE team_blockers_written_as (message TEXT NOT NULL, blocker INTEGER NOT NULL, PRIMARY KEY (message, blocker)) WITHOUT ROWID;
        CREATE TRIGGER team_blockers_message AFTER INSERT ON agent_messages
          WHEN EXISTS (SELECT 1 FROM team_blockers b JOIN team_ruled_tasks rt ON rt.task = b.task
                        WHERE b.session = NEW.to_agent || ':' || NEW.to_session AND b.state = 'current') BEGIN
          INSERT OR IGNORE INTO team_blockers_written(message, after) VALUES (NEW.id, (SELECT max(seq) FROM work_events));
          INSERT OR IGNORE INTO team_blockers_written_as(message, blocker)
            SELECT NEW.id, b.id FROM team_blockers b
             WHERE b.state = 'current' AND b.circle = 0 AND b.session = NEW.to_agent || ':' || NEW.to_session
               AND json_extract(NEW.from_principal, '$.kind') <> 'user'
               AND EXISTS (SELECT 1 FROM team_ruled_tasks rt WHERE rt.task = b.task)
               AND NEW.from_agent || ':' || NEW.from_session IS NOT b.session
               AND NEW.from_agent || ':' || NEW.from_session = (SELECT d.session FROM team_runs r JOIN work_designations d ON d.id = r.leader AND d.state = 'live' WHERE r.id = b.run)
               AND NOT EXISTS (SELECT 1 FROM team_blockers_owners e WHERE e.task = b.task AND e.revision = b.revision);
        END;
        -- A message the journal no longer keeps takes these notes with it, also with Team off: it adds and changes nothing.
        CREATE TRIGGER team_blockers_message_gone AFTER DELETE ON agent_messages BEGIN
          DELETE FROM team_blockers_written WHERE message = OLD.id;
          DELETE FROM team_blockers_written_as WHERE message = OLD.id;
        END;
        -- Another session's message answers what its recipient waits for once the recipient's client has started on
        -- it, or the recipient fetched it. One that is held, accepted, with the client but not started, or of which
        -- nobody can tell whether it arrived is no answer yet, and one that fails never was. It is written in the
        -- statement that records the start. It is an answer if its sender led the run when the message was written
        -- and the blocker was the leader's to answer then (team_blockers_written_as), whoever leads the run by the
        -- time the engine hears of the start. A message that is started on as it is written is judged right there.
        ${["INSERT", "UPDATE OF state"]
          .map(
            (on, i) => `
        CREATE TRIGGER team_blockers_answered_${i ? "later" : "at_once"} AFTER ${on} ON agent_messages
          WHEN NEW.state IN ${STARTED} ${i ? `AND OLD.state NOT IN ${STARTED}` : ""} AND json_extract(NEW.from_principal, '$.kind') <> 'user'
            AND EXISTS (SELECT 1 FROM team_blockers WHERE session = NEW.to_agent || ':' || NEW.to_session) BEGIN
          INSERT OR IGNORE INTO team_blockers_facts(task, revision, blocker, claim, report, note, kind, how, ref, at)
            SELECT b.task, b.revision, b.id, b.claim, b.seq, b.note, 'answer', 'm', 'message:' || NEW.id, NEW.updated_at FROM team_blockers b
             WHERE b.state = 'current' AND b.session = NEW.to_agent || ':' || NEW.to_session
               AND EXISTS (SELECT 1 FROM team_ruled_tasks rt WHERE rt.task = b.task)
               ${
                 i
                   ? `AND b.seq <= (SELECT after FROM team_blockers_written WHERE message = NEW.id)
               AND EXISTS (SELECT 1 FROM team_blockers_written_as w WHERE w.message = NEW.id AND w.blocker = b.id)`
                   : `AND b.circle = 0 AND NEW.from_agent || ':' || NEW.from_session IS NOT b.session
               AND NEW.from_agent || ':' || NEW.from_session = (SELECT d.session FROM team_runs r JOIN work_designations d ON d.id = r.leader AND d.state = 'live' WHERE r.id = b.run)
               AND NOT EXISTS (SELECT 1 FROM team_blockers_owners e WHERE e.task = b.task AND e.revision = b.revision)`
               };
        END;`,
          )
          .join("")}
        -- The owner's message answers it in the same way, whoever leads the run and whosever the blocker is: in the
        -- statement that records that its client started on it, whichever part of the engine learns that. So it counts
        -- once, also when the engine stopped between the handoff and its record and learns of it after a restart, and
        -- also for one that was held first or sent again. A reply the owner wrote in the app isn't in the journal:
        -- that is recorded where it is handed over (WorkClaims.replying), and counts by the same rule.
        ${["INSERT", "UPDATE OF state"]
          .map(
            (on, i) => `
        CREATE TRIGGER team_blockers_owner_answered_${i ? "later" : "at_once"} AFTER ${on} ON agent_messages
          WHEN NEW.state IN ${STARTED} ${i ? `AND OLD.state NOT IN ${STARTED}` : ""} AND json_extract(NEW.from_principal, '$.kind') = 'user'
            AND EXISTS (SELECT 1 FROM team_blockers WHERE session = NEW.to_agent || ':' || NEW.to_session) BEGIN
          INSERT OR IGNORE INTO team_blockers_facts(task, revision, blocker, claim, report, note, kind, how, ref, at)
            SELECT b.task, b.revision, b.id, b.claim, b.seq, b.note, 'answer', 'o', 'message:' || NEW.id, NEW.updated_at FROM team_blockers b
             WHERE b.state = 'current' AND b.session = NEW.to_agent || ':' || NEW.to_session
               ${i ? "AND b.seq <= (SELECT after FROM team_blockers_written WHERE message = NEW.id)" : ""}
               AND EXISTS (SELECT 1 FROM team_ruled_tasks rt WHERE rt.task = b.task);
        END;`,
          )
          .join("")}
        -- An answer by message is recorded once its client started on it, so nothing that counts is ever taken away
        -- again: a message that fails, is denied or expires was never an answer. The owner's reply from the app is
        -- 'sent' until its channel says the same of it (WorkClaims.replying).
        CREATE TRIGGER team_blockers_facts_arrived BEFORE UPDATE OF state ON team_blockers_facts WHEN OLD.state = 'stands' AND NEW.state <> 'stands'
          BEGIN SELECT RAISE(ABORT, 'What arrived stays so.'); END;

        -- A verdict on a run's task, with the level the project's reviews counted from when it was given: written in the
        -- statement that records the verdict, and never changed. Whether a verdict counted then is read from this alone.
        -- The record of the owner's changes of the setting isn't kept for ever, so it can't be worked out afterwards, and
        -- a verdict with no row here counts for no run's rule (the owner's decision of 25 December 2026).
        CREATE TABLE team_review_levels (review TEXT PRIMARY KEY, level TEXT NOT NULL CHECK (level IN ('corroborated', 'routing'))) WITHOUT ROWID;
        CREATE TRIGGER team_review_levels_given AFTER UPDATE OF verdict_seq ON work_reviews
          WHEN NEW.verdict_seq IS NOT NULL AND OLD.verdict_seq IS NULL AND EXISTS (SELECT 1 FROM team_ruled_tasks rt WHERE rt.task = NEW.task) BEGIN
          INSERT OR IGNORE INTO team_review_levels(review, level)
            SELECT NEW.id, s.review_trust FROM work_project_settings s WHERE s.project = NEW.project;
        END;
        CREATE TRIGGER team_review_levels_fixed BEFORE UPDATE ON team_review_levels
          BEGIN SELECT RAISE(ABORT, 'The level a verdict was given at never changes.'); END;

        -- A run that ends sends nothing more: what waits for it is cancelled in the statement that ends it.
        CREATE TRIGGER team_wakes_run_ended AFTER UPDATE OF state ON team_runs WHEN NEW.state = 'ended' AND OLD.state <> 'ended' BEGIN
          UPDATE team_wakes SET state = 'cancelled', hold = NULL, settled_at = coalesce(NEW.ended_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
           WHERE run = NEW.id AND state = 'waiting';
          UPDATE team_wake_causes SET state = 'dropped', why = 'run-ended', settled_at = coalesce(NEW.ended_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
           WHERE run = NEW.id AND state IN ('waiting', 'sent');
        END;
        -- What the leader is asked for follows the run. A run asks its leader for a plan from the statement that
        -- starts it; whether that still stands is read before anything is sent.
        CREATE TRIGGER team_wakes_run_started AFTER INSERT ON team_runs BEGIN
          INSERT INTO team_wake_causes(run, recipient, reason, subject, task, state, armed, first_at, at)
            VALUES (NEW.id, NULL, 'plan-requested', NEW.id, NULL, 'waiting', (SELECT coalesce(MAX(armed), 0) + 1 FROM team_wake_causes), NEW.started_at, NEW.started_at);
        END;
        -- A change of leader, in the statement that makes it. A waiting leader's cause already follows the run. One
        -- an earlier leader was sent or saw waits again for the new leader, which hasn't seen it, and is sent only
        -- if it still stands then. One that had stopped standing stays dropped. An earlier leader's waiting
        -- wake-up that held nothing else is cancelled; one that holds a cause of that session's
        -- own (a review it was asked for) stays, and no other session's cause is touched.
        CREATE TRIGGER team_wakes_leader_changed AFTER UPDATE OF leader ON team_runs
          WHEN NEW.leader IS NOT OLD.leader AND NEW.state <> 'ended' BEGIN
          UPDATE team_wake_causes
             SET state = 'waiting', why = NULL, wake = NULL, leader = NULL, settled_at = NULL, not_before = NULL, raised = raised + 1,
                 armed = (SELECT coalesce(MAX(armed), 0) + 1 FROM team_wake_causes)
           WHERE NEW.leader IS NOT NULL AND run = NEW.id AND recipient IS NULL
             AND state IN ('sent', 'seen') AND leader IS NOT NEW.leader;
          UPDATE team_wakes SET state = 'cancelled', hold = NULL, settled_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
           WHERE run = NEW.id AND state = 'waiting'
             AND NOT EXISTS (SELECT 1 FROM team_wake_causes c WHERE c.run = NEW.id AND c.state = 'waiting' AND c.recipient = team_wakes.recipient);
        END;
      `);
    },
  },
  {
    // Session organization (docs/adr/0008-session-organization.md, src/organize.ts). Display only: nothing that decides
    // access, work, messages or money reads these tables.
    version: 45,
    description: "Session organization: automatic places, purposes and the workstreams organization made",
    up(db) {
      // How a place ends in the statement of its cause, however that statement is made.
      const end = (where: string, reason: string, at: string) => `
          UPDATE session_places SET state = 'ended', reason = '${reason}', ended_at = ${at} WHERE state <> 'ended' AND ${where};
          UPDATE organize_revision SET revision = revision + 1;`;
      db.exec(`
        ALTER TABLE work_project_settings ADD COLUMN organize TEXT NOT NULL DEFAULT 'off' CHECK (organize IN ('off', 'suggest', 'auto'));
        ALTER TABLE work_project_settings ADD COLUMN organize_identity TEXT; -- the folder it was turned on for
        CREATE TABLE organize_revision (one INTEGER PRIMARY KEY CHECK (one = 1), revision INTEGER NOT NULL);
        INSERT INTO organize_revision VALUES (1, 0);
        CREATE TABLE session_places (
          seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, project TEXT NOT NULL, session TEXT NOT NULL,
          workstream TEXT, create_name TEXT, create_purpose TEXT, -- a workstream that exists, or one that waits to be made
          ground TEXT NOT NULL CHECK (ground IN ('records', 'session', 'lead', 'reference', 'worktree')),
          author TEXT NOT NULL CHECK (json_valid(author)), -- the session whose word it is, or the engine
          why TEXT NOT NULL, evidence TEXT NOT NULL, -- what was known then: the same evidence never moves a session twice
          tasks TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tasks)), -- those a place from records was made from
          waits TEXT CHECK (waits IS NULL OR waits IN ('suggest', 'same-evidence', 'returned', 'name', 'limit', 'trust')),
          prior TEXT, -- the place it replaced
          approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1)),
          state TEXT NOT NULL CHECK (state IN ('waiting', 'placed', 'ended')),
          reason TEXT CHECK (reason IS NULL OR reason IN ('moved', 'replaced', 'undone', 'declined', 'reassigned', 'owner', 'checkout', 'archived', 'off', 'folder')),
          at INTEGER NOT NULL, placed_at INTEGER, ended_at INTEGER,
          CHECK ((workstream IS NULL) <> (create_name IS NULL)),
          CHECK (state <> 'placed' OR (workstream IS NOT NULL AND placed_at IS NOT NULL)),
          CHECK ((state = 'ended') = (reason IS NOT NULL)), CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
          CHECK (state <> 'waiting' OR waits IS NOT NULL)
        );
        CREATE UNIQUE INDEX session_places_one ON session_places(session) WHERE state = 'placed';
        CREATE UNIQUE INDEX session_places_one_waiting ON session_places(session) WHERE state = 'waiting';
        CREATE INDEX session_places_project ON session_places(project, state);
        CREATE INDEX session_places_session ON session_places(session, workstream);
        CREATE TRIGGER session_places_in BEFORE INSERT ON session_places WHEN NEW.state = 'placed'
          AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.id = NEW.workstream AND w.project = NEW.project AND w.state = 'active')
          BEGIN SELECT RAISE(ABORT, 'A session is placed in an active workstream of its own project.'); END;
        CREATE TRIGGER session_places_into BEFORE UPDATE ON session_places WHEN NEW.state = 'placed'
          AND NOT EXISTS (SELECT 1 FROM workstreams w WHERE w.id = NEW.workstream AND w.project = NEW.project AND w.state = 'active')
          BEGIN SELECT RAISE(ABORT, 'A session is placed in an active workstream of its own project.'); END;
        CREATE TRIGGER session_places_ended BEFORE UPDATE ON session_places WHEN OLD.state = 'ended'
          BEGIN SELECT RAISE(ABORT, 'A place that ended is history.'); END;
        CREATE TRIGGER session_places_kept BEFORE DELETE ON session_places
          BEGIN SELECT RAISE(ABORT, 'The history of places is kept.'); END;
        -- The owner's choice and a checkout match come first, and an archived workstream holds nobody.
        CREATE TRIGGER session_places_owner AFTER INSERT ON workstream_session_choices
          WHEN NEW.target <> 'automatic' AND EXISTS (SELECT 1 FROM session_places p WHERE p.session = NEW.session AND p.state <> 'ended')
          BEGIN${end("session = NEW.session", "owner", "NEW.at")}
        END;
        CREATE TRIGGER session_places_checkout AFTER INSERT ON workstream_session_matches
          WHEN EXISTS (SELECT 1 FROM session_places p WHERE p.session = NEW.session AND p.state <> 'ended')
          BEGIN${end("session = NEW.session", "checkout", "NEW.at")}
        END;
        CREATE TRIGGER session_places_archived AFTER UPDATE OF state ON workstreams
          WHEN NEW.state = 'archived' AND OLD.state <> 'archived'
            AND EXISTS (SELECT 1 FROM session_places p WHERE p.workstream = NEW.id AND p.state <> 'ended')
          BEGIN${end("workstream = NEW.id", "archived", "coalesce(NEW.archived_at, unixepoch() * 1000)")}
        END;
        -- Organization is a part of Team: it goes off in the statement that turns Team or agent claims off.
        CREATE TRIGGER work_project_settings_organize_needs_team AFTER UPDATE ON work_project_settings
          WHEN NEW.organize <> 'off' AND (NEW.team = 'off' OR NEW.mode = 'off')
          BEGIN UPDATE work_project_settings SET organize = 'off' WHERE project = NEW.project; END;
        CREATE TRIGGER work_project_settings_organize_team_first BEFORE INSERT ON work_project_settings
          WHEN NEW.organize <> 'off' AND (NEW.team = 'off' OR NEW.mode = 'off')
          BEGIN SELECT RAISE(ABORT, 'Session organization is a part of Team, which is off in this project.'); END;
        CREATE TRIGGER work_project_settings_organize_off AFTER UPDATE OF organize ON work_project_settings
          WHEN NEW.organize = 'off' AND OLD.organize <> 'off'
            AND EXISTS (SELECT 1 FROM session_places p WHERE p.project = NEW.project AND p.state = 'waiting')
          BEGIN${end("project = NEW.project AND state = 'waiting'", "off", "unixepoch() * 1000")}
        END;
        CREATE TABLE session_purposes (
          session TEXT NOT NULL, by TEXT NOT NULL CHECK (by IN ('session', 'lead')), project TEXT NOT NULL,
          purpose TEXT NOT NULL CHECK (length(purpose) <= 200 AND instr(purpose, char(10)) = 0 AND instr(purpose, char(13)) = 0),
          also TEXT NOT NULL DEFAULT '[]' CHECK (json_type(also) = 'array'), -- workstreams it says it also takes part in
          evidence TEXT NOT NULL, author TEXT NOT NULL, at INTEGER NOT NULL,
          PRIMARY KEY (session, by)
        ) WITHOUT ROWID;
        CREATE TABLE session_reminders (session TEXT NOT NULL, about TEXT NOT NULL CHECK (about IN ('own', 'project')),
          evidence TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (session, about)) WITHOUT ROWID;
        -- The workstreams organization made, as it made them: one the owner has put nothing in can be cleared away again.
        CREATE TABLE organized_workstreams (
          workstream TEXT PRIMARY KEY REFERENCES workstreams(id), project TEXT NOT NULL, name TEXT NOT NULL, purpose TEXT NOT NULL,
          author TEXT NOT NULL CHECK (json_valid(author)), approved INTEGER NOT NULL CHECK (approved IN (0, 1)),
          cleared INTEGER NOT NULL DEFAULT 0 CHECK (cleared IN (0, 1)), -- organization archived it itself, once it was empty
          kept INTEGER NOT NULL DEFAULT 0 CHECK (kept IN (0, 1)), -- the owner restored it since: theirs to archive from then on
          at INTEGER NOT NULL
        ) WITHOUT ROWID;
        CREATE TRIGGER organized_workstreams_kept AFTER UPDATE OF state ON workstreams
          WHEN NEW.state = 'active' AND OLD.state <> 'active' AND EXISTS (SELECT 1 FROM organized_workstreams o WHERE o.workstream = NEW.id)
          BEGIN UPDATE organized_workstreams SET cleared = 0, kept = 1 WHERE workstream = NEW.id; END;
        CREATE TABLE organize_calls (session TEXT NOT NULL, at INTEGER NOT NULL);
        CREATE INDEX organize_calls_session ON organize_calls(session, at);
      `);
    },
  },
  {
    version: 46,
    description: "Team: explicit execution scopes, participation and delivery generations",
    up(db) {
      teamDeliverySchema(db);
      teamExecutionSchema(db);
    },
  },
  {
    version: 47,
    description: "Team worker delegations, launch receipts and request history",
    up: teamWorkerSchema,
  },
  {
    version: 48,
    description: "Team: let the owner reconcile an uncertain delivery after its workstream wake settled",
    up(db) {
      // A settled wake cannot be dismissed. Its delivery can still become uncertain and hold the
      // session after journal retention. Expose only that bound hold through the same owner decision
      // as an ordinary delivery. An outstanding wake keeps its own dismissal path.
      db.exec(`
        DROP VIEW team_unresolved_deliveries;
        CREATE VIEW team_unresolved_deliveries AS
          SELECT 'delivery:'||d.message AS id,d.message,d.session,d.run,r.project,coalesce(t.handed_at,t.reserved_at) AS sent_at
          FROM team_delivery_draining d JOIN team_turns t ON t.message=d.message AND t.run=d.run
          JOIN team_runs r ON r.id=d.run LEFT JOIN agent_messages m ON m.id=d.message
          LEFT JOIN team_wakes w ON w.message=d.message
          WHERE (m.id IS NULL OR m.state='uncertain') AND t.state IN ('uncertain','used')
            AND (w.id IS NULL OR (w.run=d.run AND w.recipient=d.session AND w.recipient_epoch IS NOT NULL
              AND w.state IN ('answered','unanswered') AND w.settled_at IS NOT NULL))
          UNION ALL
          SELECT 'delivery:'||d.message,d.message,d.session,NULL,coalesce(l.project,r.project),coalesce(m.accepted_at,m.created_at)
          FROM team_delivery_draining d JOIN agent_messages m ON m.id=d.message
          LEFT JOIN team_unbound_places l ON l.message=d.message
          LEFT JOIN team_membership p ON p.session=d.session
          LEFT JOIN team_runs r ON r.id=coalesce(p.run,p.previous)
          WHERE d.run IS NULL AND m.state='uncertain' AND coalesce(l.project,r.project) IS NOT NULL
            AND NOT EXISTS(SELECT 1 FROM team_wakes w WHERE w.message=d.message);
      `);
    },
  },
  {
    version: 49,
    description: "Explicit desktop startup decisions for qualified Team sessions",
    up(db) {
      db.exec(`
        CREATE TABLE native_startup (
          provider TEXT PRIMARY KEY REFERENCES billing_policy(provider) ON DELETE CASCADE,
          selection TEXT NOT NULL,
          binding TEXT NOT NULL
        ) STRICT;
        CREATE TRIGGER native_startup_policy AFTER UPDATE ON billing_policy BEGIN
          DELETE FROM native_startup WHERE provider=OLD.provider;
        END;
      `);
    },
  },
  {
    version: 50,
    description: "Request holds inside monitored API prompt reservations",
    up(db) {
      db.exec(`
        ALTER TABLE billing_tasks ADD COLUMN request_metered INTEGER NOT NULL DEFAULT 0
          CHECK(request_metered=0 OR (request_metered=1 AND source='api' AND mode='monitored'));
        CREATE TABLE billing_request_holds (
          task TEXT NOT NULL REFERENCES billing_tasks(id),
          attempt TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          ceiling INTEGER NOT NULL CHECK(ceiling BETWEEN 1 AND 999999999999),
          opened INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('held','unresolved','reported')),
          receipt TEXT UNIQUE,
          evidence TEXT,
          cents INTEGER CHECK(cents BETWEEN 0 AND 999999999999),
          CHECK((state='reported' AND receipt IS NOT NULL AND evidence IS NOT NULL AND cents IS NOT NULL)
             OR (state<>'reported' AND receipt IS NULL AND evidence IS NULL AND cents IS NULL)),
          PRIMARY KEY(task,attempt)
        ) STRICT;
        CREATE INDEX billing_outstanding ON billing_request_holds(task,opened) WHERE state<>'reported';
        -- Every stop path, including a policy edit, preserves the remaining exposure.
        CREATE TRIGGER billing_request_stop AFTER UPDATE OF stopping ON billing_tasks
        WHEN NEW.request_metered=1 AND NEW.stopping=1 AND OLD.stopping=0 BEGIN
          UPDATE billing_request_holds SET state='unresolved' WHERE task=NEW.id AND state='held';
        END;
      `);
    },
  },
  {
    version: 51,
    description:
      "Team: a run's autonomy policy, the record of what was done under it, what a holder waits on in the background, and what a session's turns could do to its folder",
    // Another branch in development gave 51 to its own tables, and a ledger somebody keeps was opened with it. And
    // while this version was in development it grew: a ledger a draft made has the first table and not the last.
    makes: ["team_autonomy", "desktop_only_agents"],
    // While this version was in development an act named who asked for it. None does now: every act is the engine's.
    draft: { table: "team_autonomy_acts", column: "actor" },
    up(db) {
      teamAutonomySchema(db);
      teamWaitsSchema(db);
      sessionAccessSchema(db);
    },
  },
  {
    version: 52,
    description: "Development coordination: branches, overlaps, checks, integrations and notices",
    up: developmentSchema,
  },
  {
    // The number is this branch's until it lands: the one that lands later takes the next free number. `makes` refuses
    // a ledger in which another branch gave 53 to its own tables.
    version: 53,
    description:
      "Team: a project coordinator's authority, what it did under it, the order of workstreams, what it asks the owner, and a version for a project's turn limits",
    makes: ["team_coordination", "team_turn_revisions"],
    up(db) {
      teamCoordinationSchema(db);
    },
  },
  {
    version: 54,
    makes: ["billing_gateway_prompts", "billing_gateway_usage", "billing_gateway_statements"],
    description: "Separate gateway estimates from task charges and cumulative provider statements",
    up(db) {
      db.exec(`
        CREATE TABLE billing_gateway_prompts (
          task TEXT PRIMARY KEY REFERENCES billing_tasks(id),
          scope TEXT NOT NULL,
          tariff TEXT NOT NULL,
          completed INTEGER,
          micros INTEGER CHECK(micros>=0),
          disputed INTEGER NOT NULL DEFAULT 0 CHECK(disputed IN (0,1)),
          CHECK((completed IS NULL)=(micros IS NULL))
        ) STRICT;
        CREATE INDEX billing_gateway_scope ON billing_gateway_prompts(scope,completed);
        CREATE TABLE billing_gateway_usage (
          task TEXT NOT NULL REFERENCES billing_gateway_prompts(task),
          attempt TEXT NOT NULL,
          input INTEGER NOT NULL CHECK(input>=0),
          output INTEGER NOT NULL CHECK(output>=0),
          micros INTEGER NOT NULL CHECK(micros>=0),
          PRIMARY KEY(task,attempt),
          FOREIGN KEY(task,attempt) REFERENCES billing_request_holds(task,attempt)
        ) STRICT;
        CREATE TABLE billing_gateway_statements (
          provider TEXT NOT NULL, scope TEXT NOT NULL, month TEXT NOT NULL,
          through INTEGER NOT NULL, revision INTEGER NOT NULL CHECK(revision>=0), reported INTEGER NOT NULL CHECK(reported>=0),
          estimated_micros INTEGER NOT NULL CHECK(estimated_micros>=0),
          confirmed INTEGER NOT NULL CHECK(confirmed>=0),
          tolerance INTEGER NOT NULL CHECK(tolerance>=0),
          difference INTEGER NOT NULL,
          paused INTEGER NOT NULL CHECK(paused IN (0,1)),
          PRIMARY KEY(provider,scope,month,through,revision)
        ) STRICT;
        CREATE VIEW billing_current_statements AS
          SELECT s.* FROM billing_gateway_statements s WHERE (through,revision)=(
            SELECT through,revision FROM billing_gateway_statements
            WHERE provider=s.provider AND scope=s.scope AND month=s.month
            ORDER BY through DESC,revision DESC LIMIT 1);
      `);
    },
  },
  {
    // The next number on this branch. The Team autonomy branches that are merged into it take the numbers after it.
    version: 55,
    description: "Team: what a workstream's leader asks the project's coordinator, and its answer",
    makes: ["team_coordination_requests"],
    up(db) {
      teamCoordinationRequestsSchema(db);
    },
  },
  {
    // It makes no table: a column and a trigger on Team's worker tables.
    version: 56,
    description: "Team: what a worker grant's choices are compared with after a restart, and no creation on a choice that ran another model",
    up: teamWorkerRecoverySchema,
  },
  {
    version: 57,
    description: "Team: review rounds a run's leader manages, the hold after rounds without measurable progress, and what an independent arbiter ruled",
    makes: ["team_review_rounds", "team_review_holds", "team_arbitrations"],
    up(db) {
      teamReviewRoundsSchema(db);
    },
  },
  {
    // It makes no table: two columns of a run's policy, and the trigger that holds a revision fixed with every column
    // added since.
    version: 58,
    description:
      "Team: whether a run whose leader is gone may pass to a session that knows its work, beside the sessions the owner listed, and the owner's word that a workstream's run may be handed on at all",
    up: teamSuccessionSchema,
  },
  {
    // It makes no table: two columns of a wait, and the trigger that holds them fixed.
    version: 59,
    description: "Team: the registered branch and the exact commit a holder's wait on a CI check is on",
    up(db) {
      teamWaitChecksSchema(db);
    },
  },
  {
    // It makes no table: one column of a check's run. A run recorded before it says nothing of a branch, and ends no wait.
    version: 60,
    description: "Development coordination: the branch a check's run was for, by its service's own word",
    up: developmentRunBranchSchema,
  },
  {
    // The number is this branch's until it lands. It makes no table: a column of a run's policy, four reasons a
    // wake-up can have, three columns of a delivery's binding, and the debit's rule and the draining view with them.
    version: 61,
    description: "Team: a run may pay for waking the project's coordinator, and what such a wake-up is for and bound to",
    up: (db) => teamCoordinatorWakesSchema(db, redefine),
  },
  {
    // It makes no table: a column of a run's policy, the trigger that holds a revision fixed with every column added
    // since, and what holds a leader's adoption in the run's own history to that policy and to one request.
    version: 62,
    description:
      "Team: whether a run's leader may adopt a task that is already under way, and its adoptions and what it left to the owner in the run's history",
    up: teamAdoptionSchema,
  },
  {
    // One column of a run's policy, the trigger that holds a revision fixed with every column added since, and one
    // table. The behaviour is off: no engine an owner starts writes the column above 0 or a row of the table
    // (docs/team-reassignment.md).
    version: 63,
    description: "Team: how many tasks a run's leader may hand to another session where the owner's policy says so, and each handoff made",
    makes: ["team_handoffs"],
    up: teamHandoffsSchema,
  },
  {
    version: 64,
    description:
      "Team: a wake-up that waits because its session's provider stopped it or the disk is nearly full, and a policy that may replace such a session",
    up: (db) => teamProviderStopsSchema(db, redefine),
  },
  {
    version: 65,
    description: "Team: tasks that wait for each other and are their run's leader's to break first, and turns that may be stuck",
    makes: ["team_circles", "team_quiet_turns"],
    up(db) {
      teamCirclesSchema(db);
      teamQuietTurnsSchema(db);
    },
  },
  {
    // It makes no table: a column of a run's policy, two reasons a wake-up can have, a column of a delivery's binding,
    // and the debit's rule with it.
    version: 66,
    description: "Team: a run may pay for waking an arbiter its leader asked, and what such a wake-up is for and bound to",
    up: (db) => teamArbiterWakesSchema(db, redefine),
  },
  {
    // Two columns of a worker grant, the rule that ends a grant with its leader, and what storage holds of both.
    version: 67,
    description: "Team: a worker delegation may go on with the leader the run's own policy names, where the owner ticked it",
    up: teamWorkerPassingSchema,
  },
  {
    version: 68,
    description:
      "Team: with the last look at each folder, where git's record of its checkout's branches stood, with a turn's check, what the next engine goes on with, and the reset a session stopped by a usage limit waits for",
    up: (db) => {
      db.exec("ALTER TABLE team_folder_looks ADD COLUMN head TEXT");
      // What a check has so far, written with each look (GoesOn, src/team-baselines.ts). Null: it can't be gone on with.
      db.exec("ALTER TABLE team_turn_checks ADD COLUMN goes_on TEXT");
      teamProviderResetsSchema(db);
    },
  },
];

/**
 * Rebuilds a table with one part of its definition replaced: SQLite has no other way to change a CHECK. The new
 * table is made from the definition the ledger itself records (so columns added since are kept), takes every row in
 * its order, and gets back each index and trigger exactly as recorded. Triggers on other tables that name it are
 * text and are left as they are, which is why the rename runs in SQLite's legacy mode: the default mode refuses to
 * rename while another table's trigger names a table that is, for that one statement, gone. For a migration's own
 * transaction: a failure undoes all of it.
 */
function redefine(db: Db, table: string, from: string, to: string) {
  const definition = (db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined)?.sql;
  if (!definition?.includes(from) || definition.split(from).length !== 2)
    throw new Error(`The ledger's ${table} table isn't defined as this migration expects.`);
  const rest = db
    .prepare("SELECT sql FROM sqlite_schema WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY rowid")
    .all(table) as Array<{ sql: string }>;
  const head = /^CREATE TABLE\s+"?(\w+)"?/.exec(definition);
  if (head?.[1] !== table) throw new Error(`The ledger's ${table} table isn't defined as this migration expects.`);
  const count = () => Number((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
  const rows = count();
  db.exec(`CREATE TABLE ${table}__rebuilt${definition.slice(head[0].length).replace(from, to)}`);
  db.exec(`INSERT INTO ${table}__rebuilt SELECT * FROM ${table}${/WITHOUT\s+ROWID\s*$/i.test(definition) ? "" : " ORDER BY rowid"}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec("PRAGMA legacy_alter_table = ON");
  try {
    db.exec(`ALTER TABLE ${table}__rebuilt RENAME TO ${table}`);
  } finally {
    db.exec("PRAGMA legacy_alter_table = OFF");
  }
  for (const r of rest) db.exec(r.sql);
  if (count() !== rows) throw new Error(`Rebuilding ${table} lost rows.`);
}

/**
 * The columns of the ledger that hold a project's id, which is its canonical root folder; for a task's record, the key
 * in its text. They answer one question, which projects the ledger names at all (Projects.onlyProject), and only the
 * ids are read. A table that gains such a column is added here: test/known-projects.test.ts reads the schema and fails
 * until it is, or is excused there with a reason (a digest, a checkout, a folder that was only registered once).
 */
export const PROJECT_COLUMNS: ReadonlyArray<readonly [table: string, column: string, key?: string]> = [
  ["agent_contact_consents", "root"],
  ["agent_project_directions", "from_project"],
  ["agent_project_directions", "to_project"],
  ["agent_project_folders", "root"],
  ["development_branches", "project"],
  ["development_failures", "project"],
  ["development_integrations", "project"],
  ["development_notices", "project"],
  ["development_overlaps", "project"],
  ["development_projects", "project"],
  ["development_reruns", "project"],
  ["development_resolutions", "project"],
  ["development_runs", "project"],
  ["development_targets", "project"],
  ["initiative_incarnations", "root"],
  ["knowledge_enrollments", "root"],
  ["organized_workstreams", "project"],
  ["session_places", "project"],
  ["session_purposes", "project"],
  ["team_execution", "project"],
  ["team_prompt_handoffs", "project"],
  ["team_runs", "project"],
  ["team_target_events", "project"],
  ["team_unbound_places", "project"],
  ["work_claim_requests", "project"],
  ["work_claims", "project"],
  ["work_delegations", "project"],
  ["work_designations", "project"],
  ["work_guidelines", "project"],
  ["work_offers", "project"],
  ["work_policy_decisions", "project"],
  ["work_project_settings", "project"],
  ["work_reviews", "project"],
  ["work_task_history", "body", "$.project"],
  ["work_tasks", "body", "$.project"],
  ["workstream_batches", "project"],
  ["workstream_bindings", "project"],
  ["workstream_import_groups", "project"],
  ["workstream_session_choices", "project"],
  ["workstream_session_matches", "project"],
  ["workstream_task_placements", "project"],
  ["workstreams", "project"],
];

/**
 * Migration 39's note of the files read before there were turn records, and whose they are: the log a session names,
 * and any with its id in their path (a sub-agent's under the session's folder, or a copy of its log: which of the two
 * isn't known until a line of it is read).
 */
export function noteFilesRead(db: Db) {
  if (!db.prepare("SELECT 1 FROM files WHERE offset > 0 LIMIT 1").get()) return; // nothing was read yet
  interface Known {
    key: string;
    file: string | null;
    updated_at: number | null;
  }
  const sessions = new Map((db.prepare("SELECT key, file, updated_at FROM sessions").all() as unknown as Known[]).map((s) => [s.key, s]));
  const byLog = new Map<string, Known[]>();
  for (const s of sessions.values()) if (s.file) byLog.set(s.file, [...(byLog.get(s.file) ?? []), s]);
  const note = db.prepare("INSERT INTO session_files (session, path, own, before_at) VALUES (?, ?, ?, ?)");
  for (const { agent, path } of db.prepare("SELECT agent, path FROM files WHERE offset > 0").all() as Array<{ agent: string; path: string }>) {
    // (Codex puts the id after the date.)
    const names = path.split(/[\\/]/).flatMap((part) => [part.split(".")[0], part.split(".")[0].slice(-36)]);
    const its = new Set([...(byLog.get(path) ?? []), ...names.flatMap((id) => sessions.get(`${agent}:${id}`) ?? [])]);
    for (const s of its) note.run(s.key, path, s.file === path ? 1 : null, Math.min(s.updated_at ?? 0, Date.now()));
    if (!its.size) note.run("", path, null, null);
  }
}

/** The version this Agent Connector writes. */
export const SCHEMA_VERSION = Math.max(1, ...MIGRATIONS.map((m) => m.version));

/** Refuse a newer ledger before openDb sets its journal mode or creates any baseline objects. */
export function supportedVersion(db: Db, migrations: Migration[] = MIGRATIONS): number {
  const current = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) || 1;
  const latest = Math.max(1, ...migrations.map((m) => m.version));
  if (current > latest) throw new Error(`The ledger is schema version ${current}, newer than this Agent Connector (${latest}). Update Agent Connector.`);
  // A version number says what a ledger has only along one line of development. Where a version names what it makes,
  // a ledger that claims the version without it came from another line: nothing is read from it or written to it.
  const absent = migrations
    .flatMap((m) => (m.version <= current ? (m.makes ?? []).map((table) => ({ table, version: m.version })) : []))
    .find(({ table }) => !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table));
  if (absent)
    throw new Error(
      `The ledger says schema version ${current}, but it has no ${absent.table} table, which version ${absent.version} adds in this Agent Connector. It was made by another line of development and is left as it is.`,
    );
  const drafted = migrations.find(
    (m) => m.draft && m.version <= current && db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(m.draft.table, m.draft.column),
  );
  if (drafted?.draft)
    throw new Error(
      `The ledger's ${drafted.draft.table} table has the column ${drafted.draft.column}, which version ${drafted.version} doesn't have in this Agent Connector. It was made by a draft of that version in development and is left as it is.`,
    );
  return current;
}

/** Applies the migrations a database hasn't had yet; returns the versions applied. */
export function migrate(db: Db, migrations: Migration[] = MIGRATIONS): number[] {
  const current = supportedVersion(db, migrations);
  const applied: number[] = [];
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (m.version <= current) continue;
    writeTransaction(db, () => {
      m.up(db);
      db.exec(`PRAGMA user_version = ${m.version}`);
    });
    applied.push(m.version);
  }
  return applied;
}
