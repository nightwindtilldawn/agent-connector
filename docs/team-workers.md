# Delegated workers

Worker provisioning is off by default. Enable workstream execution and designated offers, start a scoped run and approve its plan. In the desktop Team page, expand **Worker delegation**. Choose an approved task and its named leader. You can authorize specific existing sessions, one or more reviewed native provider and model choices, or both. Explicitly consent to replacing the displayed named worker if the task already has one. No authority comes from a leader role alone.

The owner chooses a lifetime of 1–60 minutes, 1–4 simultaneous temporary workers and up to 12 total starts in the run. A lifetime longer than an hour, up to 24 hours, is available only while the run has a [Team autonomy](team-autonomy.md) policy: the delegation never outlasts that policy, and ends in the same statement that withdraws it unless a new revision lasts as long. Every grant checks its limits against the run's shared history, including other grants. Start limits cover native creation. Reuse remains subject to the per-task allowlist and the project's offer and claim limits. Review retained settings before adding each choice. Native previews expire after two minutes. Repeat the review for a stale preview. No credential or preview reaches a leader.

## From request to release

1. A corroborated scoped leader calls `team_workers` with `action=list` and the run, task, revision and designation from `list_tasks`. A mutation also requires a unique request ID. Repeat exactly the same input to read the receipt after an interrupted call.
2. Without a grant the leader can request `help` or `request-review` with a brief reason. The owner sees these in the panel. Dismiss a request or act through the existing settings and reviewer controls. A request grants no role and starts no session.
3. With a live grant, choose a listed worker for `assign`, or choose a provider and model for `create`. A provider is eligible only through its explicit blank-session adapter. The first adapter is Codex on Windows. Its existing launcher checks the model, installation, retained permissions, project and Provider Managed billing and verifies a new blank transcript. The Capability Registry's startup information is advisory. Managed launchers that can reuse an existing session require the owner.

   Claude Code on Windows is the second adapter, through the same contract (in development, tested only with stand-ins for the client: no real Claude Code terminal has been started by a leader). It opens an interactive terminal under a session id made for that launch, in the reviewed project, with a model the pinned installation offered and no prompt. Nothing counts as a worker until Claude Code's own table of live sessions shows that id in that folder and its plugin has checked in. A native prompt Claude Code shows first, such as trusting a folder, waits for the owner in that terminal: the creation stays waiting until it is answered, and the leader can cancel it. Because the owner can type into that terminal, a created worker is offered its first task only while it is still blank, and that is asked twice: on the way to the offer, and again in the very step that makes it, with nothing awaited in between. Two things must both say so. The ledger, for any provider: no turn of the session is on record and it has used nothing. And the adapter: the launch is its own, in that folder, and Claude Code's own folder has no transcript for that conversation, read at that moment and not from anything that has to be indexed first. A terminal somebody used first is an ordinary session from then on and is never offered work as a created worker. **Not verified, and open:** the model Claude Code really runs. It is given the chosen model on its command line, and its records show the model only after a first turn. The adapter says this of itself (`modelUnverified`), so its contract is the narrower one: everything a blank worker is asked for except a confirmed model. A worker of it is delegated only where the owner ticked **Create this worker without a confirmed model** for that provider and model in Worker delegation. Without it, and without the owner's acceptance for the run, the engine refuses the delegation and creates nothing. The owner accepted the narrower contract on 27 December 2026 as an explicit opt-in for each run ([ADR 0011](adr/0011-team-autonomy-decisions.md)): see [A model confirmed after the first turn](#a-model-confirmed-after-the-first-turn) for the opt-in, the read of the model and what a difference does. The adapter's note beside the choice says that the model isn't confirmed.
4. A successful start returns a creation ID and waits. Open the conversation in its native client if needed. Call `list` until its exact session is eligible. On each `list` and `assign` the engine itself asks the adapter that made the session whether it is ready, so this works with no page open. An adapter that can't be asked, or a terminal somebody used first, is not listed and offers nothing. Send `assign` with that worker and grant. This makes an ordinary designated offer, subject to contact approval and Ask. An explicitly authorized replacement releases only the unavailable named reservation in the same transaction as its new offer. No active claim can be taken. The normal Team scheduler checks the pending offer and consumes one turn only on delivery. A pending Ask card waits for its owner.
5. Use `cancel` with the creation ID to quarantine an in-flight or waiting start. To `retire`, withdraw any outstanding offer through `assign_task` and let current claims, reviews and turns finish. The leader can release only workers it created. A native session remains the owner's. Agent Connector never closes it or deletes its transcript.
6. Revoke a grant in the panel. Open delegated offers expire with it and existing claims keep their ordinary rules. A restart ends no grant that still stands and takes none up by itself ([After a restart](#after-a-restart)). A stopped run, revoked grant or restart cancels reservations that never reached the launcher. Once dispatch is possible, a missed acknowledgement, late success, changed leader or uncertain identity retains capacity until the desktop owner verifies the native client and explicitly releases the duty. Inspect the original run in history after stopping it. Resolve every outstanding start before downgrading. No automatic retry, grant renewal or budget increase occurs.

The grant creates no access rule, placement, reviewer appointment or memory permission. A session independently covered by an existing Project Trusted rule can qualify under that rule. Existing Manual, excluded and private knowledge protections still apply. Created helpers cannot recursively provision. The helper and the assigning leader remain in the task's review separation history.

## Through the run

These parts are the owner's decision 3 of 27 December 2026 ([ADR 0011](adr/0011-team-autonomy-decisions.md)). They are built and tested with stand-ins for every client. Nothing here gives a leader more than the owner's grant does: how many at once, how many in all, which reviewed choices, until when. With no grant nothing changes.

### The number of workers

Both bounds are counted over the run's whole history, whichever task's grant a call names. The leader raises its number of workers by creating one and lowers it by retiring one it created, as often as it likes, up to the number at once and the number of starts in all. `list` answers `limits`: the two bounds of the task's grant, how many created workers hold a place now (`open`) and how many starts the run has used (`started`). No call of a leader's carries a bound, and nothing a leader does changes one. A start that may have reached the client holds its place until the owner releases it, as before.

A grant is still for one task. The owner gives one for each task the leader may staff. Not built: one delegation for every task of a run.

### Another approved choice

`list` answers each choice of the grant with `available`, and where a worker can't be created on it now, one word for why:

| `reason` | Why | What changes it |
|---|---|---|
| `unavailable` | Its client, its billing connection, its installation or the project isn't as the grant needs it now | Itself, when that is so again |
| `inactive` | After a restart: it wasn't compared again yet, couldn't be, or was retired | A later call, or a new grant ([After a restart](#after-a-restart)) |
| `not-accepted` | Its model is confirmed only after a first turn, and the owner's acceptance isn't there now | The owner's acceptance |
| `model-differs` | A worker of this run ran another model on it | Nothing in this run |

A creation refused for any of these (`choice-unavailable`, `model-not-accepted`, `model-differs`) takes nothing from either bound. The leader names another choice of the same grant. The engine never puts one choice in another's place, and a provider and model the owner didn't approve together is no choice (`model-not-permitted`).

### After a restart

A grant that still stands in the ledger is not revoked by a restart, and nothing is done under it either. The engine holds a grant's reviewed starts in memory, so after a restart it holds none. Until it does, every act under the grant is refused (`grant-inactive`).

Before anything is created under it again, each choice is compared with what was written down when the owner gave the grant:

- the project, by the same identity the grant was given for;
- the adapter's contract: it still offers a blank worker, and still reviews settings or still doesn't;
- the provider's billing connection and the client's availability;
- the installation, by the adapter's own name for it. For Codex and Claude Code that is the path, the identity of the file and the identity of the folder it is in: the three things the pin holds it to while the engine runs. So a file of the same name in another folder, another folder at the same path, and a file written again where it was each read as another installation. The shared code only asks whether the name is the one written down. It is no digest and no version, and an equal name grants nothing the owner's grant didn't;
- the model, among those the client offers now;
- the settings a session would keep, by a fresh review of them, where the adapter shows any;
- the owner's acceptance of an unconfirmed model, where the adapter needs it.

These are the checks the owner's own delegation passes, each made again, in the same order, with nothing taken from before the restart:

| The owner's delegation (preview, list, settings, delegate) | After a restart (`NativeStarts.resume`) |
|---|---|
| The project is a verified one, and still is at each step | Its identity is read now and must be the one written down, and still is after each wait |
| The adapter is registered, offers a blank worker and a list of models | The same. One that no longer does retires the choice |
| An adapter that can't confirm its model needs the owner's acceptance | The same, as it stands now |
| Billing is ready and the client available, before and after each wait | The same |
| The client's list is read once, and the installation it was read from is still current afterwards | The list is read now. The installation must be named, by the name written down, and still current afterwards |
| The model is one of that list | The same, in the list read now |
| The adapter is the same object after each wait | The same |
| The settings were shown for this adapter and model, and are the ones a session will keep | They are read again now and must be the ones written down. An adapter that showed settings and shows none now, or the reverse, retires the choice |
| The preview is two minutes old at most | There is none. The time that counts is the grant's own end |

The start that results is the same kind of object as the delegated one, and is held to everything it read at each later step: at the creation, right before the client is reached, and at the offer.

This happens on the leader's next `team_workers` call for that task, after the call's own checks of who is calling, and never from a timer: no client is asked anything for a caller that may not act, or with nobody asking. Two calls at once make one comparison. The grant is read again afterwards, so one that was revoked or ran out meanwhile gets nothing.

A grant for sessions the owner listed, with no choice to create on, has nothing written to compare and no client to ask. It is taken up at the same call, after the same reading of the grant and its scope, and the run's history says so. No worker is created under it. Each listed session is checked at each act as it always was.

| What the comparison finds | What happens |
|---|---|
| Everything reads the same | The choice is held again, bound to what was read now. The grant's end is the one the owner gave, and both counts are what they were |
| Another installation (an upgrade, a rollback, another path), an installation the adapter doesn't name, a model no longer offered, other settings, another project, an adapter without the contract, an adapter that now confirms the model at another time than when the owner reviewed the choice | The choice is **retired** for this grant, in the grant's own record, and the run's history says so. It isn't asked about again, also if the old installation comes back. The owner reviews the choice again in a new grant |
| The client or its billing connection is unavailable, the list can't be read, the acceptance isn't there | The choice waits. It is asked about again on a later call, a minute later at the earliest |

What a restart never does:

- **Revive.** A grant that was revoked or ran out stays so, also one that ran out while the engine was stopped. A grant given before this version is ended by the upgrade itself, whatever it was for, as every start of the engine ended every grant before: also one for listed sessions only, which names no choice.
- **Reset.** The end, the starts used, the places held, the run's turns and its billing limits are read where they always were.
- **Launch again.** A reservation never reached a client and is cancelled. A start that was on its way may have, so it is quarantined and holds its place until the owner releases it. The same request sent again returns its receipt.

A worker that was created before the restart and still waits is offered work only after its choice was compared again, and only while its adapter and the ledger still say that its conversation is the blank one that was made for it.

**An offer that was made before the restart** is no new act. The leader finished it while the grant was in force, to a session that is there. It stands and ends with its grant in the ledger, exactly as while the engine ran, whatever the engine holds for the grant:

- While the grant is neither revoked nor past its end, the session can take the offer under the offer's own rules: contact approval, Ask, the claim limits and billing. Taking it starts no session and asks no client, and nothing is compared for it. The leader need not call first.
- Once the grant is revoked, or ran out, also while the engine was stopped, the offer ends with it.
- A choice that is retired by the comparison ends no offer that was already made, as an installation that changes while the engine runs ends none.
- The worker keeps its place until the leader retires it or the owner releases it.

What is written down to compare with (`team_worker_grants.pins`) is given to no agent and no page. It approves nothing: only a choice the grant itself names is compared.

### When the leader changes

A delegation is the leader's it was given to. It ends in the statement that changes the run's leader: a start that waits is held for the owner, and the next leader asks for a delegation of its own.

The owner can tick one exception in the delegation itself, off by default: **Whoever this run's own policy makes its leader may go on with this delegation.** It applies only when the engine hands the run on under a [Team autonomy](team-autonomy.md#when-the-leader-is-gone) policy that stands, because the leader is gone.

- **The same delegation goes on**, in the transaction that hands the run on: its id, task, choices, listed sessions, bounds, starts used and end are as they were. Nothing is added, and no client is asked. The run's history says so once (`worker-grant-passed`).
- **Nothing is held for the successor.** At its first `team_workers` call each choice is compared with what the owner reviewed, as after a restart. One that reads differently is retired.
- **Anybody else gets nothing.** With the tick or without, the delegation ends where the owner or the project's coordinator names the next leader, where the owner removes the leader or ends its access, and where the run ends. The ledger itself refuses to change a delegation's leader without the engine's own act for that change, under the policy that stood.
- **It ends there where it couldn't be used at that moment**: it ran out, the run has no turn left, its task changed or left the workstream, or the successor is a worker a delegation started.
- **The former leader is refused** when it returns, under the designation it had and under the new one. The run goes back to it with the delegation only by another handoff of the engine's.
- A worker that waits can be offered the task by the successor. An offer the former leader made that nobody took ends with its role, and the worker keeps its place until the successor retires it or the owner releases it. A start that was on its way to its client is held for the owner.

### After going back to a checkpoint

Putting an earlier ledger back ([development coordination](development-coordination.md)) is no restart. A delegation was given for the ledger as it was, and that ledger isn't there any more.

- **Every delegation that stood is over**, whether the checkpoint knew it or it was given since, and whatever is left of its time. It stays on record. No engine that starts afterwards takes it up, and the owner delegates again.
- **What was started stays started.** Every request a leader made and every start under a delegation stay as they are now, also those made after the checkpoint: a session that was started outside is there whatever the ledger says. So the run's count of starts doesn't begin again under a new delegation, and the same request sent again is answered by its receipt and starts nothing.
- A start that waited holds its place until the owner has looked, as when a delegation is revoked at any other time. What never reached a client is cancelled. Offers made under a delegation end with it.
- **A run that began after the checkpoint isn't there any more**, so nobody could look at what was held for it. That is released: it takes no working-session place and holds no session. The request stays on record as its receipt, with "released" in its history.
- Going back to a version from before this one keeps the same records. What was written down to compare with has no place there and waits beside the ledger, as other records of that kind do. It comes back with its delegation, which is over.

### A model confirmed after the first turn

Some adapters can't confirm the model a new session runs before its first turn, and say so (`modelUnverified`). Today that is Claude Code's. The shared code knows only that property, not the provider.

- **The owner's opt-in, for one run.** `POST /api/v1/workbench/team-workers` with `{ "action": "accept-models", "run", "choices": [{ "id", "model" }] }`, from the desktop app only, accepts the named choices for that run, and `withdraw-models` takes it back. Each is a line of the run's own history. It is no grant and creates nothing: a worker still needs a delegation with that choice. A choice of such an adapter is delegated either with this acceptance or, as before, with the owner's tick on that choice of that grant. **No control on the Team page gives the run's acceptance yet**, so in the app the tick is still the way.
- **Two acceptances, never read for each other.** The tick belongs to one choice of one grant. It is written with that grant, stands as long as the grant does, ends with it and covers no other grant, also none for the same choice. The run's acceptance is no part of any grant: it is the run's history that says whether it stands, and the owner can withdraw it. Each check that would let such a worker take its first turn reads both from the ledger for itself, and keeps nothing of an earlier answer: when the grant is given, when a worker is created (before the client's sessions are listed, in the step that opens the creation, and again right before the client is reached), when a created worker is offered its first task (on the way to the offer and in the step that makes it), and when a choice is compared after a restart (before the client is asked and after it answered). So a withdrawal counts from the next of these checks: under a grant that went by the run's acceptance nothing more is created (`model-not-accepted`), a worker that still waits is offered nothing, and after a restart the choice waits. Under a tick all of that goes on. An offer that was already made stays. The owner's view shows both: `accepted` for the run, and `ticked` for each grant.
- **The read.** Once a created worker's records name a model (what the engine already indexes of its transcript), the first model named is compared with the approved one by the adapter itself (`sameModel`: for Claude Code, the picker's alias or full id against the full id that ran). What was approved, what ran and whether they are the same are written once for each creation into the run's history. It is read on the leader's next `team_workers` call for a task with a grant and when the owner opens Worker delegation, and again after everything such a call waits for: a record that arrives while a client is being asked counts in the very step that follows, and is written down whether or not that step is then refused. A model the session is changed to later isn't followed.
- **A difference.** From then on, in that run, no worker is created on that choice, a worker that waits on it is offered nothing, no grant is given for it, and the owner's acceptance of it counts for nothing and can't be given again (`model-differs`). Storage refuses the same for any statement that would open such a creation. Other choices and other runs go on. The worker that ran the other model keeps the work it holds, and an offer that was already made to another worker on that choice stays: ending either is the owner's.
- **Limits.** A comparison the adapter can't make reads as a difference: for Claude Code, an alias that names no family in the id that ran. Not qualified against a real Claude Code: the comparison and the read both need a live run with the owner's own authorization.

## Headless sessions

A leader can also ask, through `team_run`, for a headless session on a choice whose adapter declares them, take the same session up again and end it. The engine takes a named reviewer's headless session up again for another review round. Both go through this delegation and nothing else: the same grant, bounds, reviewed choices, receipts and rules after a restart, and a resume counts as a start. `list` marks such a choice and such a creation with `headless`. See [Headless sessions a leader manages](team-headless-sessions.md).

A session's client is reached for one resume at a time. While a resume of a created session is on its way to its client, `retire` and `end-session` are refused for that creation (`session-resuming`), and the owner's release of the creation is refused until the resume has answered, also where that resume was cancelled or its delegation ended while its client was still being reached. While a resume of it is held as uncertain, `retire` and `end-session` are refused (`session-held`) until the owner has released that attempt in Worker delegation. A creation that was never resumed is retired and released as before. `cancel` is unchanged.

## Verification

`node --test test/team-workers.test.ts` uses a synthetic native adapter and an isolated composed engine. It covers desktop authorization, request replay, both caps, availability and contact failures, role and identity loss, expiry after dispatch, failed or ambiguous launches, retirement, Ask, review separation, restart, and a single wake debit. The replacement checks change the selected worker after the owner reads the task and bring the old worker back during both the recipient lookup and the creation inventory. The cleanup checks stop, revoke and restart during a stalled reservation and find both held and pending assignments after 115 later requests. Real provider qualification and real spending are outside these tests.

For "Through the run" the same file makes a second engine on the same ledger for each restart, with two synthetic providers. It covers a grant taken up with its own end, counts and receipts; an upgrade, an unnamed installation, other settings, a model no longer offered and a lost contract, each retired and not brought back; a provider asked again a minute later while the leader creates on another choice; revoked, expired, withdrawn, stopped and earlier grants staying ended; a restart in the middle of a start; a revocation during the comparison and two calls at once; a record that names a choice the grant doesn't; the number of workers raised and lowered across two tasks and a restart; the run's acceptance, its withdrawal and the tick; and a model read once, a difference recorded and held by the engine and by storage. `test/native-resume.test.ts` checks each difference at the adapter boundary and Claude Code's comparison. `test/team-worker-upgrade.test.ts` upgrades a ledger from the version before.

Added after the design review: the same file puts a checkpoint back with the real restoration (`restoredLedger`) on a temporary ledger file, for a delegation the checkpoint knew and one given since, and shows the delegation over, the later start on record and held, the same request answered by its receipt, and a new delegation for one start in all refusing a second one. With either of the two restoration rules taken out that test fails. It also covers the tick and the run's acceptance apart at the grant, the creation, the offer and the comparison, with a withdrawal during each wait; a grant for listed sessions only through a restart; and an offer made before a restart, taken up while the grant is dormant or its choice retired, and ended with a grant that was revoked or ran out. `test/native-resume.test.ts` reads the installation's name of real temporary files: the same name in another folder, the same file in another folder at the same path, and a file written again. `test/team-worker-upgrade.test.ts` goes back to a ledger of the version before and forward again.
