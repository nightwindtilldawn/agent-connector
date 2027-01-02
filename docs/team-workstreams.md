# Independent workstreams in Team

[ADR 0009](adr/0009-team-workstream-independence.md) extends [the Team coordination loop](team.md). This feature is opt-in per project. A new or upgraded project still uses one run at a time. The owner can enable independent workstreams when Team and agent claims are on and the project is idle.

## Operating the room

1. In Team, find **Coordinator** in the overview panel and confirm **Enable independent workstreams**. Return to **All Workstreams** for leaders, goals, progress, assignments, blockers, plan decisions and turns remaining. The overview has no send destination. Open the project leader's conversation separately.
2. Open a workstream, choose a leader and confirm the scoped role preview. Start a run with a goal and a turn limit. Choose distinct sessions in another workstream and repeat. A vacant leadership position has no fallback. A paused or leaderless run still owns the workstream.
3. Review plans separately. Two streams can each have revision 1 and the same local task key. A new proposal supersedes only its author's pending proposal in that run. Replacing a leader invalidates that leader's pending proposal. Owner revisions and approved tasks survive. Check the recipient when returning to a draft.
4. Pause, resume, change a limit or stop by run. Stopping suppresses further automation and preserves the history and existing claims under their normal rules. **Pause all** retains its global meaning. Turning Team or claims off ends all the project's runs together. An outdated list of affected runs requires a refresh.
5. For a delivery with unknown status, inspect the client before confirming it has stopped and there is no queued work. Confirmation releases the handoff hold. It does not refund a turn, undo delivered text or stop a process.

## What separates runs

```mermaid
flowchart TD
    P[Project policy and optional project leader] --> T[Unified Team page]
    T --> A[Workstream A · scoped leader]
    T --> B[Workstream B · scoped leader]
    A --> R1[Run A · goal, plan revisions, turns]
    B --> R2[Run B · goal, plan revisions, turns]
    R1 --> W1[Participants A]
    R2 --> W2[Participants B]
    W1 --> G[Existing delivery and resource checks]
    W2 --> G
    G --> J[Journal, receipts and turn records]
```

The project leader keeps the project designation. There is no parent run, coordinating authority, shared turn allowance or automatic increase. Session organization, workstream grouping and conversation tags grant no rights. The owner's active target includes project, scope, run or absence, designation, session and a monotonic revision. A changed target requires a new decision. Agents still need the right session identity, project, role, action and current task revision.

Membership comes from the active run's leader, named workers and reviewers, pending offers, active claims and reviews. A transaction that would put a participant in a second scoped run fails as a unit. A session's generation changes on departure and re-entry, even if it later leads the same run. A queued handoff, uncertain delivery or an active turn can hold it after stop. Returning to the same run requires every pending item to belong to that run. A previous membership helps locate the owner for reconciliation. It cannot turn an intervening ordinary message into run work. In an opted-in project, a native delivery to a session that has never joined a run also holds its verified checkout. That placement is stored separately from turn charges and is discarded with the message. An unresolved handoff retains its own checkout until reconciled. Ordinary messages between nonparticipants continue to use normal messaging permissions.

```mermaid
sequenceDiagram
    participant S as Sender
    participant M as Messenger
    participant L as Ledger
    participant C as Client
    S->>M: Message or reply
    M->>L: Capture both endpoint generations and original exchange
    M->>L: Check contact, placement, eligibility and live membership
    alt Native admission
        M->>L: Reserve once against receiving run
        M->>L: Recheck after waits and before dispatch
        M->>C: Deliver to original recipient only
        C-->>L: Started, refused or uncertain
    else Direct pull
        M->>L: Recheck the exchange, no new turn
    else Ambiguous or stale
        M-->>S: Hold or refuse without rerouting
    end
```

A scoped sender cannot start an unmetered turn in an unassigned session. A paused sender cannot spend a different run's allowance. The receiving run pays once for an admitted native delivery. Definite refusal returns the reservation once. Uncertainty retains it. An owner reply uses no Team turns. A reply waiting for its client cannot settle a blocker. A prompt already accepted by an external client cannot be recalled.

A conditional owner message reserves its own project, workstream and run, including the absence of a run. Another scope cannot use that session while the handoff drains. A mixed delivery involving a single-run project remembers its original run or the absence of one before the first wait. A replacement run cannot pay for that delivery.

A reply still waiting for a local dispatch callback cannot be cleared, even if the client is idle and the run has stopped. An opaque channel receipt for an already reserved reply can arrive after Stop or Off. The connector keeps this ID separately from closed Team facts and deletes it with the hold. After restart the owner still cannot clear a reply while the channel says it is waiting or taken, or while that status is temporarily unreadable. Messages that are still being dispatched or are known to be queued must also drain before confirmation becomes available. If a non-wake delivery becomes uncertain, the owner's confirmation remains available even after the message journal expires. The connector rechecks the client and the turn log and refuses to release a known active turn. Confirm only after independently checking the native queue. The decision is audited, survives restart and leaves the original debit intact. An uncertain wake uses its existing dismissal control.

If a workstream wake-up is already answered or unanswered when its delivery becomes uncertain, the wake-up stays settled. Its delivery can still hold the session. The owner can confirm that delivery has drained, even after journal expiry. If a client reconnects and reports the pending submission, confirmation waits until that evidence clears.

The scheduler shares the machine limits. A live turn or outstanding queue in a conflicting checkout can block delivery across runs past the ordinary folder wait. Separate verified Git checkouts can proceed. Unverifiable placements serialize. This protects work admitted by the connector. It cannot lock editors, outside processes or merge conflicting changes on different branches.

## Delegating help

Only the desktop owner can give a worker grant. A leader can request help or an independent reviewer without receiving launch authority. The owner chooses the approved task, permitted reusable sessions, any replacement, and the provider and model choices offered by eligible native adapters. Review retained settings before granting. Limits cover the grant's lifetime (1–60 minutes), simultaneous workers (1–4) and total creations (up to 12). Run-wide usage counts toward the limits. A leader cannot raise them.

A corroborated current leader uses `team_workers` for the approved task. Use `list` for current choices and a stable logical request ID for each change. Repeating the same request returns its recorded result. A different request under the same ID fails. A permitted blank start consumes a slot before dispatch. Reuse or creation is distinct from assigning work. The normal offer, contact, claim, billing and review checks still apply. Reviewer requests require an independent appointment. A worker cannot create a further tier of workers.

Only an adapter declaring the blank-worker capability can create a session. The launcher rechecks its installation, chosen model and reviewed settings. A native conversation that might be a reused owner session cannot be adopted. Cancelling an uncertain start quarantines it. Inspect the client and reconcile from the worker panel. Retiring a temporary worker releases delegated use when idle. Native conversations and their transcripts remain under owner control. No session is terminated solely because it shares a folder.

This adds no memory authority. Manual access, the owner's Project Trusted rule, fresh identity checks, exclusions and private revision sharing stay governed by [ADR 0006](adr/0006-project-trusted-memory.md). A launch, display placement, delegation, registry observation or billing check cannot grant memory access.

## Upgrade, restart and rollback

- Before an upgrade, pause starts, drain native queues and make a consistent offline backup of the ledger and application data. Keep the previous binary with that backup. Test the upgrade on a copy first.
- Migration 46 adds project execution policy, membership generations, target history, owner handoffs and delivery bindings. It replaces the project-only index with a scoped partial unique index plus the single-mode project guard. No pre-existing run, task, revision, message or debit is reclassified. Migration 47 adds worker grants, requests and transition history. There is no automatic grant or opt-in.
- Migration 48 updates the view used for owner confirmation of unresolved deliveries. It includes uncertain deliveries bound to a workstream whose wake-up has already settled. It changes no stored wake-up, delivery or debit. A binary that supports only version 47 will refuse this ledger.
- During a single-mode run, the connector remembers a verified native recipient’s project and checkout while the journal entry exists. Idle single mode keeps a per-session receipt while Team is enabled. It makes no extra folder lookup. At opt-in, its pending messages keep their individual session holds even without verified placement. A known outstanding prompt keeps its own project from switching until the client confirms idle or the owner reconciles uncertainty. Neither ordinary routing nor turn charges change. A pending pre-upgrade prompt can lack reliable placement. Migration preserves the hold on that session and never assigns a guessed run. If no single historical debit identifies a project, the owner can find an unplaced, uncertain delivery marked **project unknown** on the opted-in overview. That warning is shared across opted-in projects. Check the client and queue before confirming it. One decision clears the same hold everywhere.
- The desktop reply channel uses the same owner recovery controls as journal deliveries. It does not charge a Team turn. Switching Team off freezes outstanding reply records. Stopping a single-mode run also freezes an unresolved owner reply to a blocker. A late receipt cannot rewrite the closed run. On re-enabling, verify any uncertain receipt before releasing that session. A grant revocation stops new delegated offers to a temporary worker, including an attempt through the ordinary assignment tool. Previously accepted claims keep their usual rules. The temporary duty must be explicitly released before ordinary reuse.
- On restart, inspect unsettled messages and worker receipts before reusing sessions. Stored limits and histories survive. Worker authorization tied to live client checks expires on restart. Incomplete launches are reconciled conservatively. Never repeat a launch merely because a response was lost.
- Old project-only start and leader commands cannot start or change a scoped run. An old page that cannot read the scoped project must refresh. Existing run-specific emergency controls remain available. The updated page requests `GET /api/v1/working-state/runs?project=…&scoped=1` and sends mode, start and scoped leader decisions to `POST /api/v1/working-state/runs/scoped`.
- To roll back behavior, stop new starts, reconcile outstanding workers and messages, end the runs and wait for the clients to become idle. In **All Workstreams**, under **Project execution**, confirm **Return to one run**. This preserves historical scopes and all owner decisions. The same binary can re-enable them later.
- A previous binary refuses the newer schema. For a binary rollback, stop the engine, preserve the upgraded ledger separately, reconcile writes made since the backup, and restore only the matching pre-upgrade data and binary. Never edit the version marker, remove the new index by hand or run two binary versions on one ledger.
