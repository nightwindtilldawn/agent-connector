# Changelog

Every notable change to Agent Connector, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (0.x while the stages in the README are being built).

**How to keep it:** add each change under **Unreleased** as it's made (in Added, Changed, Fixed or
Removed). When a version is released, rename Unreleased to that version and date, start a new empty
Unreleased above it, set `version` in `package.json`, and add its compare link at the bottom. Planned work
that isn't built yet stays under **Unreleased → Planned** until it ships.

## [Unreleased]

### Added

- **Universal graph** in the desktop Memory viewer combines the enrolled project’s owner records, observations and shared copies with visibility labels. The viewer opens on Shared preview. Session permissions stay unchanged.

- **Externally launched Grok Build sessions.** Agent Connector discovers sessions the user opens in Grok Build from the host daemon's `meta.json`, places them with the existing session organization rules, and keeps them view-only. It preserves earlier session keys, withholds transcripts with ambiguous workspace paths and shows measured tokens without counting them twice under Cursor. Finding a session does not grant messaging, Team tools, Shared Memory or spending.
- **[API spending](docs/api-workbench.md#spending-in-settings).** Open a provider from Integrations or compare local API budgets in Usage. Review daily estimates, holds and reports, then adjust limits in the private Windows editor.
- **[Private API conversations](docs/api-workbench.md).** Set up OpenAI and Anthropic in Windows Settings and open supervised chats from New session. Unreported estimates count toward the budget with a 20% buffer. With reporting enabled, open chats check provider costs every five hours and replace covered estimates automatically. Schema 54 upgrades the recognized billing trial without replaying requests.
- [Shared Memory checkpoints](docs/ordinary-mcp-memory.md#contribution-checkpoints) prompt agents to share a reusable finding with evidence after checked work. Existing permissions apply. Automatic submissions have duplicate checks and limits per session and project.

- **A turn that answers within a second is measured in full.** The engine reads the logs every two seconds, so such a turn was "measured only from partway through", or not at all when it was short, and every task it was part of waited for the owner. In a project with Team on it is now measured from the look at the folder right before its message, where no other session was at work there ([docs/team.md](docs/team.md), "A turn whose first call was quicker"). Found in a run of real sessions, in half of the turns.
- **A restart of the engine no longer leaves the work of that moment to the owner.** What a turn changed was known only to the engine that saw it begin. After a restart, each task with a turn that was going on or had just ended stayed "unassessed", and so did everything that waited for it. The engine now writes down what it goes by, and the next one compares and measures such a turn from before it began. Where that isn't known, the owner is asked as before ([docs/team.md](docs/team.md), "A turn over a restart"; ledger step 68). Found in a run of real sessions, where one restart left five approved tasks to the owner.
- **A worker that starts a long run is told how to wait for it.** A session that began before Team was turned on doesn't know that it can report a wait. It said so in a note instead, was asked again every minute, and its task was listed as stalled. The answer to such a note now says how. Found in a run of real sessions.
- **An independent reviewer can read the hosted checks of the work it reviews.** The `development` tool showed a reviewer no branch and no check, so it could give no verdict on work that rests on them, and the owner was asked instead. While a review is open, `status` now shows the branch of its task with its hosted checks, and nothing else of it: not whose it is, also where the reviewer leads, and nothing of the owner's own checks. For every branch it names the hosted checks that passed, still run and failed, as they ran for that branch. Found in a run of real sessions.
- **A task whose worker went away is given to another one after one waiting time, not two.** Once the engine had ended the claim of a session that was gone, it waited the whole time again before it named another worker. Found in a run of real sessions.
- **A busy computer no longer leaves tasks to the owner.** A wake-up waits 5 seconds for a look at its session's folder, and then went without one, so what the turn changed couldn't be told for certain. The engine now holds such a wake-up back and tries again, three times at the most. Found in a run of real sessions.
- **A short answer to a message that had waited for a turn's end no longer leaves the task to the owner.** The next turn began at once and was over before its folder had been read, so nobody knew what it had changed. It is now measured together with the turn right before it, with everything it undid of that one. Found in a run of real sessions.
- **A change committed on another branch asks the owner also where the folder held the same before.** A session that switched from a branch with a change to billing, a migration or the like to one without it, and committed the same there, changed a branch and no file that the two looks at the folder could tell apart. Found by an independent review.
- **A worker that is woken by its own background command no longer leaves its task to the owner.** Such a turn can be over in three seconds, before its folder was read, and no message had come before it that would have had the folder looked at. It is now measured from the last look, if nobody else was at work in the folder since. Found in a run of real sessions.
- **A session that a wake-up may not have reached no longer holds its work for the whole night (only with `replaceStopped`, for a reviewer with `reviewers`; [docs/team-autonomy.md](docs/team-autonomy.md#a-session-that-has-stopped)).** When the engine ended while it handed a wake-up over, nothing more was sent to that session, which is right, and its task then waited for the owner. Where the session gives no sign of life for half an hour, the task, the review or the run now goes to another one. The message is never sent again, and the first session may no longer take the work. Found in a run of real sessions.
- **A leader that took a run over is told whom each open task is kept for.** It knew only that somebody else had it, and wrote to the wrong one. Found in a run of real sessions.
- **The deletion of a tracked file under `dist`, `build` or the like asks the owner also where only another branch keeps the commit.** The looks leave such folders out, and the file was taken for one that had been missing before. Found by an independent review.
- **A task its worker turned down while it was busy no longer waits for the owner all night.** With the setting for workers that have stopped, it is offered to the same session again once that has nothing else to do, if nobody listed can take it, and three times at most. Found in an unattended run with real sessions.
- **A deletion that was committed in another worktree asks the owner once the checkout goes to that branch.** The file seemed to have gone with the branch that was left. What the new branch had lost before the task began is still told apart: that was others' work. Found by an independent review.
- **A merge that drops what the other side changed in a sensitive file, or added, asks the owner.** Taking the change asked, and leaving it out was told by nothing. Found by an independent review.
- **Workers are told to keep scratch copies of the project outside its folder.** The `package.json` of such a copy counted as a release file, and a finished task waited for the owner. Found in a run of real sessions.
- **A commit that was put on another branch, or pushed, asks the owner also where its own branch was set back.** A change to billing, a migration or the like that was committed, kept by a second branch and then reset or reverted on the first was told by nothing ([docs/team.md](docs/team.md), "What was committed on a branch before it was left counts").
- **Leaving a branch no longer reads as changing what that branch had changed.** What an earlier task had done to a sensitive file was undone in the folder by the next task's branch, and that counted as a new change. A deletion could be told a second time when it was committed. And a branch that was left while a look at the folder was under way seemed to have lost its files.
- **A session that its provider stopped 12 times in a row isn't asked again for a progress note** it wrote in the last of those turns. Found by an independent review.
- **A worker is no longer told to correct the target's own failed check** on a branch that has no commit of its own yet, and a wait for checks no longer ends as passed while their workflow run still goes on with its next job not listed yet.
- **A leader that asks the coordinator about a blocked task is no longer replaced for leaving it.** It was told of the task again while its question was open, and then counted as stopped, so another session was given the run while the owner's decision was the only thing missing. Found in a run of real sessions.
- **A reviewer that is at work again keeps its review ([docs/team-autonomy.md](docs/team-autonomy.md#a-session-that-has-stopped)).** One that had been listed for ending its turns without a verdict was replaced after the grace time even while it was in a turn and had taken the review up, and its verdict was refused. It now keeps the review while it is at work, by its turn records or its client, and its grace time begins again where it took the review up. Found by an independent review.
- **A criterion that had nothing to do no longer surprises a run.** A worker that reports a criterion as not applicable leaves its approved task to the owner, by an earlier decision. Nobody was told beforehand, and the coordinator's report gave no cause. The skills for leaders and workers ([docs/team-skills.md](docs/team-skills.md)) now say so and how to word and report such a criterion, and the report names the cause ([docs/team-report.md](docs/team-report.md)). Found in a run of real sessions.
- **A worker that goes on to its next task's branch no longer seems to have deleted the last one's files.** The files left its folder with their branch, each counted as a deletion, and both tasks waited for the owner. Git's own record of the checkout now says at which commit a branch was left. A file which that commit still has went with its branch, and everything committed there before it was left counts as a change, also a file no look saw. Every other deletion is the owner's as before ([docs/team.md](docs/team.md), "A file that leaves with its branch"; ledger step 68). Found in a run of real sessions. Two independent reviews found cases where an earlier form of this missed a real deletion: a copy of a file in another branch's history, and a file that came in with a merge and was deleted again before the next look.
- **A worker that says only in words that it waits for its branch's checks is woken when they end ([docs/team-recovery.md](docs/team-recovery.md), "A holder that says in words that it waits").** It was asked again every minute, its task was then listed as stalled, and nobody told it of the result. The answer to its report now says how to report a wait, and the engine notes the wait itself once a turn had nothing else to show. Found in a run of real sessions that followed a real CI run.
- **In a project with independent workstreams, a failed check, a conflict and a failed integration wake the sessions they are for.** Development coordination's messages to a session that takes part in a workstream's run were refused, each time and without a word: they name no run, and the run couldn't confirm them. So two failed CI checks were on record in a run of real sessions, and told nobody. Such a message names its project now. The run of its recipient there pays for the turn, as a project's single run always did, and its turn limit and pauses hold for it ([docs/development-coordination.md](docs/development-coordination.md)).
- **A full disk no longer ends the engine, and an engine that ended by itself is started again.** A failure on one of the engine's timers ended its process, and with it the work of every session. Each of them is now logged once and tried again at its next pass. Where the engine's process ends all the same, the app starts it again after 5 seconds, 30 seconds and 2 minutes, three times within an hour at the most. One that was told to end stays ended. Until now somebody had to choose Restart engine in the tray.
- **A known reset stays what a stopped session waits for.** Once the reset had come it was forgotten, so a session was asked up to an hour late, or before the minute after it was over. The unattended check no longer promises another try for a session that had its last one, and says what can be done (ledger step 68). Checks that still run don't buy a stopped session more tries, and a reset goes back with its turn when the ledger is restored to an earlier state.
- **A Claude Code session in the desktop app, or run with `claude -p`, now ends its turns in the Team's records.** Only Claude Code in a terminal writes that a turn is over. The others stayed open until the session's next prompt, so their finished and approved tasks were never completed, and a task offered after an earlier turn was marked for the owner as unassessed. The model's final answer now ends the turn, once the next prompt follows it or the client is found idle or gone ([docs/team.md](docs/team.md), "A final answer as the turn's end"). Found in a run of real sessions.
- **A usage limit or a provider's error no longer ends a session's part in a run (in development, [docs/team.md](docs/team.md#when-a-provider-stops-a-session), ledger step 64).** A turn that ended so was counted as work left undone: the session was asked again a minute later, met the same limit, and its task was listed for the owner. Now the session is asked again by itself after a wait that grows from 5 minutes (1 for an error) to an hour, or a minute after the account's reset where that is known. The Team page says why a wake-up waits and when the session is asked again.
- **A session that is there but has stopped can be replaced (off unless the owner ticks it, [docs/team-autonomy.md](docs/team-autonomy.md#a-session-that-has-stopped)).** A policy's new term `replaceStopped` treats a worker or leader that its provider stopped, or that left the same work twice, as one that is gone, after the same grace time and by the same acts. No session is named whose own account is known to have reached a limit.
- A session that went away with a wake-up that may or may not have arrived is replaced under a policy like any other that is gone. Before, its task waited for the owner for good.
- In a run left unattended, a leader that was told of a blocked or stalled task and did nothing is told once more. Before, the task then waited for the owner.
- Wake-ups also wait while less than 2 GB is free on a drive a turn writes to (`AGENT_CONNECTOR_TEAM_FREE_DISK_MB`).
- "Before you leave" says when agent messaging is off, when a session was stopped by its provider, when an account has used 80% of a limit or more, and that a stopped session isn't replaced under this policy.

- **The 36 failure scenarios of unattended execution, with evidence ([docs/team-rehearsal.md](docs/team-rehearsal.md#the-36-scenarios)).** A register names the tests that prove each scenario and what has no test yet. `npm run team:scenarios` runs exactly those tests and writes a dated record. A test that is missing, skipped or didn't run is never a pass. New tests cover two reviewers who disagree, a restart inside a review, replies in and around a turn, an exhausted context, access revoked in the middle of a turn, ledger upgrades that fail or are killed inside a step, a rollback over an open review hold and an adoption, sessions that are there and do nothing or went away with a message that may have arrived, and a full disk. Tests and tools only.
- **A run may wake the arbiter its leader asks (in development, [docs/team-autonomy.md](docs/team-autonomy.md#waking-an-arbiter); off until an owner's policy for a run says `arbiterWakes`).** An idle arbiter is woken once for each request, on one of the asking run's own turns and within its turn limit, at most the number the owner wrote. It gets no part in the run by it. Storage proves at the charge that the turn is the asking run's, and a policy, a role or a request that ended before the handoff means nothing is sent and the turn comes back. The leader is told when a request was ruled on or lapsed, and a request now lapses by the engine's own pass, also when nobody calls and after a restart. "Before you leave" says whether an arbiter would be woken. Ledger schema 64: a column on `team_autonomy` and one on `team_delivery_bindings`. Tested with test agents and a real engine, not with real clients.
- **A worker delegation may go on with the leader the run's own policy names (in development, [docs/team-workers.md](docs/team-workers.md#when-the-leader-changes); off until the owner ticks it in the delegation).** When the engine hands a workstream's run on because its leader is gone, a ticked delegation goes with it in the same transaction: same task, choices, limits, starts used and end. The successor's first call has every choice compared again with what the owner reviewed. A leader the owner or a coordinator names doesn't get it, the former leader is refused when it returns, a delegation that couldn't be used at that moment ends, and going back to a checkpoint leaves none live. "Before you leave" says which of the two holds. Ledger schema 65: two columns on `team_worker_grants`. Tested with test agents, synthetic providers and a real engine, not with real clients.
- **One tree for Team autonomy.** The coordinator's wake-ups (ledger step 61), discovery and adoption (62), headless sessions, the unattended check and proactive reassignment (63, still off) are integrated. Withdrawing a policy can change none of its terms, whichever of these steps added the term: each step rebuilt that rule from a list that knew only its own. The deployment command still reads Team's records from a copy of `src` without packages.
- **Proactive reassignment (built and off, [docs/team-reassignment.md](docs/team-reassignment.md); no owner can turn it on until its testing has been independently reviewed).** A run's leader could hand a task held by a worker that is there to another session of the owner's list, as one engine act with a visible handoff, under a new term of the run's autonomy policy (`reassignments`). No engine that Agent Connector starts accepts the term or the act: both are refused with `not-qualified`, and the Team page offers neither. Built with it: fault injection at each named step of a handoff (69 rehearsals), randomized event sequences by seed with the failing seed and its trace printed, real file writes checked on the files, and an evaluation against keeping the worker over six scenarios. Ledger schema 63: a column on `team_autonomy` and the table `team_handoffs`, which a restoration keeps.
- **Waits that nobody would end in a team run ([docs/team.md](docs/team.md), "A blocked worker" and "Unfinished work").** Four changes. While the owner's policy stands for a run, its leader is told first of tasks that wait for each other, once, and what its answer doesn't settle is the owner's; without a policy they are the owner's at once, as before. In any run, a session that only reports is asked for the same item five times in a row; then the item is listed as stalled, unless a changed file, a criterion newly met, a wait, an answer or a step of the work shows something. A turn that shows no sign of work for an hour has its tasks listed as maybe stuck, for the owner and once for the leader, and nothing else is done to it. A claim that used all its notes can still hand in its work, say what blocks it and end a wait, five times each. Ledger step 65 (`team_circles`, `team_quiet_turns`). Not covered: a leader stuck in the turn in which it was asked for a plan, and a worker that repeats its blocker after its leader's message was written and before it starts on it: it isn't woken for the task again, and the owner is shown the blocker.
- **An unattended check for a team run (in development, [docs/team-overnight.md](docs/team-overnight.md); not yet seen in a browser or on a real run).** "Before you leave" on the Team page, `GET /api/v1/working-state/overnight`, and `unattended` in the leader's `team_run` status say whether the run would go on by itself until its policy ends and what would stop it first, in the order it would stop it, with what couldn't be determined said as such. It reads only: it grants, starts and wakes nothing and costs no turn. A cause it shares with the morning report has the same words in both.
- A third rehearsed night (`test/team/overnight.test.ts`) with the check read before it: a restart, a wait that ends at its CI result, a worker taken under a delegation, a leader succeeded by a session that knows the work, a held review ruled on by an arbiter, and a request to the coordinator. One part that doesn't fit an unattended night yet is a skipped test with its reason: a delegated worker's claim waits for the owner where the project's claims ask.
- Corrections from the independent review of the unattended check (round 1). The check answered "yes" in three cases where the run would not go on, and now says each. A wake-up that may or may not have arrived stops the run until its session reads its tasks or the owner dismisses it, also where it is an earlier run's that this run's wake-up waits behind. A session whose client reported nothing of its tools, or a list that is no longer the current one, is said as not known, and one whose list lacks the tool as a stop, by the readings the engine itself makes before a wake-up and before handing a run on. A task held by a gone worker under a policy that doesn't allow ending its claim is said as what stops the run now, apart from the tasks that worker is only named for. On the Team page, a "Check again" that fails no longer leaves the earlier answer standing as the state of now: the title says "Couldn't be read", and what was read before is marked with its time. One notice says why, with "Try again" in it, also while the section is closed. No line of an earlier reading says "Now" or has the colour of a state.
- Why a task waits for the owner is written in words ("task edited") in the morning report's text and in "Before you leave", not as the engine's code.
- What the Team page is told of autonomy, so it doesn't have to guess ([docs/team-autonomy.md](docs/team-autonomy.md), "What the page reads"). A run's `leads` says whether its leader is there now, and `succession` whom the run would pass to, in the order they are tried, with what each lacks. The runs' answer says how each run's policy stands (`autonomy`). A task held after review rounds says whose step it is (`hold`) and how its latest arbitration stands (`arbitration`). Once the policy that let the leader manage the rounds has ended, that step is the owner's at once, and "Before you leave" says it once. "Without asking" reads itself again when it is opened, when the page learns of a change and every 30 seconds while it is open, and keeps what wasn't saved. A browser that isn't told of every session with a part in a disputed task isn't given the arbiter's words.
- "Without asking" says how it stands before it is opened, with a word of its own for a pause, used steps, a time that passed and a withdrawal: all four read "Off" before. The order of the standbys is shown, in the form too.
- A task held for its leader or an arbiter is no longer under "Needs you", and doesn't count as waiting for the owner in the morning report or in "Before you leave". A workstream's row asks for a task decision by the same rule as its own "Needs you", so work a reviewer still has isn't called the owner's.
- A notice that the leader is gone ends as soon as that leader is there again, not only after the next pass.
- Going back to a checkpoint from before a task was handed on is rehearsed and described ([docs/team-reassignment.md](docs/team-reassignment.md), "Going back to a checkpoint"). The rehearsals' file check now accounts for every write, and is tested with planted faults.
- **Headless sessions a run's leader manages, and the same reviewer session across rounds (in development, ADR 0011 decision 8, [docs/team-headless-sessions.md](docs/team-headless-sessions.md); off without the owner's worker delegation for the task; no adapter declares headless sessions yet, so nothing starts a real client).** A run's leader can ask through `team_run` for a headless session (`start-session`), take it up again (`resume-session`) and end it (`end-session`). Each goes through the worker delegation that exists: the same grant, limits, reviewed choices, receipts and restart rules. No second grant, no new ledger step.
- The engine takes a named reviewer's headless session up again for the next review round where the task's delegation allows it, once for a round, and records whether the reviewer was resumed or replaced, with the reason.
- The Team page lists a task's review rounds, once there are two, with whether each reviewer was the same session, the same one resumed, or a replacement and why.
- `team_run` is listed for a leader while a worker delegation stands, also with no autonomy policy.
- A headless session's client is reached for one resume at a time, by the ledger: while a resume of it is on its way (`session-resuming`) or held as uncertain until the owner has looked (`session-held`), no other request takes it up again, whichever id asks and whether the leader or the engine asks, and the session is not ended or released from under it. After the owner has released the uncertain attempt a new request takes the session up. A resume that was cancelled, or whose delegation ended, while its client was still being reached keeps the owner from releasing it or its session until the client has answered, and the engine takes no session up while its client is being told that it was ended.
- **Discovery and adoption by a run's leader (in development, ADR 0011 decision 11, [docs/team-adoption.md](docs/team-adoption.md#by-the-runs-leader); off until an owner's policy for a run says `adoption`; not qualified against real clients).** A run's leader can read, with `team_run` `discover`, the work under way in the part of the project it leads that isn't its run's: tasks with their holder, claim, proposal and review, the sessions working there, and the branches, pull requests and checks development coordination has for them. Reading changes nothing.
- Where the policy allows it, `team_run` `adopt` brings one such task into the run as it is. It keeps its claim, holder, proposal and reviews, the run's limits are untouched, and the owner confirms its completion. Everything is checked again inside the write, and a repeated request answers what was recorded.
- A disputed task is not adopted: held by a session the run doesn't name, sent back by its review, held or under arbitration, another run's or another part's, or with a branch that isn't plainly its holder's. It stays where it is and waits for the owner, once, on the Team page and in the report's "Waits for you".
- Ledger schema 62: `team_autonomy.adopts`, and what `team_run_events` holds of a leader's adoptions. No new table.
- A leader's `discover` shows a branch the checks that were run for that branch at its commit, as a wait on CI counts them: a run for another branch at the same commit isn't shown as this one's, and where a run doesn't say its branch nothing is said.
- Corrections from the independent review of discovery and adoption (round 1). Another request for a task that already waits for the owner was answered `left` again with `asked: "before"`, under an id that was recorded nowhere: sent again once the dispute had ended, the same request adopted the task. It is now refused as `asked-before`, so every answer that says `ok` is one the run's history holds under the request's id, and a request that was answered `left` adopts nothing however often it is sent. And a leader's `discover` named, under `waiting`, a task it had asked about that its designation doesn't reach, with why and when. It now names only tasks it reaches. The owner's page and report keep every question. No ledger step.
- Team now groups sessions under stronger workstream and agent headings. Each agent shows its first five
  sessions plus any selected or waiting sessions. Search reveals every match, and folded agents show a waiting count.

- A read-only Memory viewer under Settings → Knowledge in the desktop app. Explore an enrolled project’s records, trace citations and corrections, compare revisions and preview the exact Shared Memory set. The open viewer refreshes automatically.

- **[Floating notifications](docs/notification-design.md).** Switch between the Traditional waiting strip and Agent HUD in Settings → Notifications. Both open sessions in the Workbench, respect privacy settings and keep the waiting shortcut available. The HUD shows remaining allowances and recent message activity separately from requests that need your attention.

- The HUD highlights every waiting session, groups it by what needs attention and shows message endpoints on separate lines. Finished reminders have distinct open and dismiss controls within one highlighted row.

- Drag either floating notification bar from a session, agent or empty space. Traditional and the automatic HUD turn at screen edges while you hold the button. Clicks and keyboard docking still work.

- **A project coordinator with authority (in development, [ADR 0012](docs/adr/0012-project-coordinator-and-team-conversation.md); off until an owner appoints one and writes an authority).** A new role, "Project coordinator with authority", and one tool for it, `team_coordinate`. The designation alone allows nothing. The owner writes an authority in the desktop app: an objective, the workstreams it covers, which powers, until when (5 minutes to a day) and how many acts. Inside it the coordinator can create a workstream, name or replace a workstream's leader from a list the owner gave, start a run, move unused turns between runs, approve a workstream's plan, set which workstream goes first, add or remove one dependency between tasks, and escalate to the owner. Every act names what the coordinator read and is refused when that is stale, is recorded with its reason, and is never recorded as the owner's. Workstreams go on as they were without a coordinator and when one is removed.
- Turns only move. A coordinator can't raise what a project may use: a move debits the giving run first, leaves it what it used, and the project's total is the same before and after. Only the owner raises a limit, also by accepting an escalation. Where a project runs its workstreams independently, the owner's own limit edit now names the limit and the turns version the page showed, so an edit opened before a move is never applied after it. The owner can move turns between runs too, and can pause or resume every run of one project.
- A coordinator that approved a workstream's plan takes no other part in that workstream, and one that takes part can't approve its plan. Storage refuses both, whichever path asks. `list_tasks` says `approvedBy: "delegated"` for a task such a plan created.
- An order of workstreams decides who goes first when several wait for one slot, never who gets more: each waiting workstream still gets its slot in every round, however often the order is edited. Who is in a round doesn't depend on the order, so an order narrowed to one workstream and widened again ends no round early.
- Corrections from the independent review of the coordinator (checkpoint 2): a form opened before a withdrawal can't put the authority back (the owner's writes name a version that a withdrawal advances); an act's time is read when its record is written, so an authority that ends while an act is decided undoes the whole act; every authority records the project's folder identity, also one that covers no workstream yet; a dependency is only added or removed between tasks of two runs; a run is started only for a leader whose session is open now; who approved a workstream's plan is given no role for that workstream, with or without an open run; and a turn limit or a move typed over one version of the project's turns is dropped when another run's limit changes.
- Correction from the second round of that review: a past role for a workstream bars approving its plan for good. Housekeeping removes an ended designation that nothing refers to after 90 days, and the bar read that row, so a former leader could approve the same waiting plan once the row was gone. Storage now keeps who had a role for a workstream (`team_coordination_parts`), written with the designation and never removed, and both the read before approving and storage's check on the approval ask it. The designation's own row is still removed as before.
- A regression test holds what the final review of the coordinator probed by hand: revoking the coordinator's session, or its whole integration, while an authority stands ends the authority with the designation, every later act is refused, no turn moves, and restored access gives nothing back.
- **A workstream's leader can ask the project's coordinator (in development, [ADR 0012](docs/adr/0012-project-coordinator-and-team-conversation.md), "Asking the coordinator"; off until the owner ticks "Be asked by workstream leaders" in an authority).** A leader records what its workstream needs from the coordinator with `team_run`'s new `ask-coordinator`: turns, a place in the order, a dependency or a decision, in its own words. A request changes nothing and wakes nobody. The coordinator reads the open requests of the workstreams in its scope, acts by its own powers if it acts, and answers with `team_coordinate`'s new `answer`, optionally naming the act it made. An answer is no act and decides no resource. Only the leader that leads the run asks, at most three requests wait for one run, and only the coordinator of the very authority a request was made under answers it: a request lapses with its run and with that authority (a withdrawal, a later revision, the coordinator's removal, its time passing), so a later authority begins with none. The leader reads the answer in `team_run`'s status, and the Team page lists what leaders asked under "Asked by leaders". An answer keeps the session that gave it, also after another coordinator is appointed, and stays readable to the run's leader after the authority is withdrawn. An answer's id is one of the coordinator's own, never an act as well, and the act an answer cites is matched by the exact values that act recorded. Without the power and without a coordinator nothing changes. Waking the coordinator for a request is not built: whose turns would pay is the owner's decision.
- Beside "Asked by leaders" the Team page says how many requests still wait ("1 waiting", "None waiting"), never a bare number. A handoff that waits lists each session that was passed over on a line of its own, with what it lacks, and then what the owner can do.
- `experiments/team-page/capture.mjs --only room --room autonomy` walks what a run may do without asking (succession, handing on, review rounds, a refused save, a handoff that waits) and who can lead, in both themes, wide, narrow and zoomed. `--room coordinator` also walks what leaders ask the coordinator: arriving, answered, taken back and lapsed. `--pictures` takes a room's pictures of any build passed with `--web`, for before pictures.
- Three more rooms for `experiments/team-page/capture.mjs --only room`, on synthetic data, in both themes, wide, narrow and zoomed: `--room adoption` (the term in the policy form off and on, a task adopted, tasks left for the owner with why, more of them than the panel lists), `--room rounds` (a task's review rounds in its row: with and without progress, the hold, the arbiter asked, the ruling, a reviewer session taken up again or replaced) and `--room overnight` ("Before you leave" in each answer of the check, a check that failed, one still being read and one never read). The page's test world (`test/team-page-world.ts`) now has review rounds, adoption and the unattended check, as the app composes them.
- A local demo of both rounds of Team autonomy for a visual review, `node experiments/team-page/demo.mjs`: one hub page on 127.0.0.1 with a section for each decision (a short walkthrough, the real Team page opened on a private engine with made-up sessions, step buttons that make the sessions' and the engine's part happen while the page is open, "Start over", both themes) and, with `--gallery <folder>`, the rooms' screenshots before and after. A scene's page is opened as the desktop app, so its forms save, or as a paired browser, where the engine refuses those writes. Parts that draw nothing answer as text: proactive reassignment from the rehearsal engine, and worker delegations through a restart, a wait's CI result and a leader's headless sessions by running the tests that hold them (`demo-cases.ts`). No agent runs, nothing is sent or spent, and the owner's ledger, data folder and port are never touched. The page's test world tells at once whether a session is open, as Claude Code's and Codex's sources do, so a standby leader can be named there.
- **Worker delegations through a restart (in development, ADR 0011 decision 3, [docs/team-workers.md](docs/team-workers.md); off without a delegation; not qualified against real clients).** A worker delegation that still stands is taken up again after a restart, once each of its choices was compared with what the owner reviewed (project, installation with its folder, model, kept settings, billing). A choice that differs is retired and needs the owner. Nothing is revived, reset or launched again.
- Going back to a checkpoint ends every worker delegation and keeps every worker request and start, so a start made since still counts and the same request starts nothing again (the three `team_worker_*` tables stay in a restoration). What was held for a run that began after the checkpoint, and so is gone, is released: it takes no working-session place.
- `team_workers` `list` says which approved choices can start now and why not, and the run's worker counts against the delegation's limits. A refused choice takes nothing from either limit.
- The owner can accept, for one run, choices whose model is confirmed only after a first turn (route only), apart from the tick on one choice of one delegation. The model a created worker ran is read from its records and recorded, and no further worker is created or offered work on a choice that ran another model than approved.
- Corrections from the independent review of worker delegations: a delegation that existed before the upgrade is ended by the upgrade itself, also one for listed sessions only (it stood and could make a new assignment); a model record that arrives while a client is awaited counts in the step that follows and stays on record when that step is refused; a choice whose adapter now confirms the model at another time than when the owner reviewed it is retired.
- **Review rounds a leader manages, and arbitration (in development, [docs/team-review-rounds.md](docs/team-review-rounds.md); off until an owner's policy for a run allows it).** A run's autonomy policy can say `reviewRounds` (2 to 5). Two change requests in a row then no longer wait for the owner by themselves. The engine measures each round from the task's own records: a finding the reviewer closed, a criterion newly shown met with evidence, or new evidence for an open finding. After that many rounds in a row without progress it holds the task: nobody is asked for another round, and the leader looks into it, asks an arbiter, or hands it to the owner with new actions of `team_run`.
- Whether a change request is the leader's is decided when the verdict is given, under the policy as it stands right then, and kept by the verdict's id. A policy that is withdrawn, past its time, out of steps or paused leaves it to the owner, and nothing decided later changes that.
- After the independent review of review rounds: whether a change request is the leader's is decided at the moment read inside the verdict's own write, so a policy that ran out while the verdict was being written allows nothing. A verdict shown to its worker or to the next reviewer carries the arbiter's `ruling` on each of its blocking findings, so a ruling that dismisses one and upholds another says which one is still to answer. A verdict an arbiter dismissed whole is no first of two for the owner's rule either. Evidence a proposal already gave, cited for another criterion, is no progress.
- A new Arbiter role. An arbiter had no part in the task, neither leads nor coordinates the run, approved no plan of its workstream and is as separate from the work as the project requires of a reviewer. That is checked when it is asked and again when its ruling is recorded, in storage too. A ruling upholds or dismisses each blocking finding, with evidence for a dismissal. It approves nothing, completes nothing and changes no acceptance criterion.
- **Who can lead a run (in development, ADR 0011 decisions 2 and 7, [docs/team-autonomy.md](docs/team-autonomy.md)).** One list of requirements for every agent's sessions (open, access, scope, tools, identity, free, apart), read by the owner under a choice of leader and by a coordinator through `team_coordinate`, with what is missing and who could lead instead. Reading refuses nothing.
- A run whose leader is gone can pass, after the listed standbys, to a session that knows its work (`succession: "familiar"`), and a workstream's run can be handed on within its workstream on the owner's word for that run (`workstreamHandoff`). Both are off until the owner sets them. A handoff that waits is shown. No session is created to lead. Who arbitrates a dispute over a run's work never leads it. The successor's reported tool list is read again inside the write that hands the run on: one that went stale or out of date while the gone leader was asked for once more is passed over (independent review, round 1). So is whether a session the owner didn't list still knows the run's work: one that stopped while it was being named isn't given the run (second independent review). What a waiting handoff says is of the policy revision it was found under: after the owner changes the policy, nothing of the one before is shown. Choices in the policy form that weren't saved stay over a plain re-read, but not once the leader holds another role than the form showed.
- Ledger: schema 55 adds `team_coordination_requests`; schema 56 adds `team_worker_grants.pins` and a trigger on `team_worker_requests`; schema 57 adds `team_autonomy.review_rounds`, `team_review_rounds`, `team_review_holds` and `team_arbitrations`; schema 58 adds `team_autonomy.succession` and `team_autonomy.scoped_handoff`; schema 59 adds `team_waits.branch` and `team_waits.head`; schema 60 adds `development_runs.branch`.
- Correction from the final review of waits on CI: where one check was started twice for the same branch and commit, a wait no longer ends at the later run's pass while the earlier run still goes, and a failure of the earlier one is shown. Each run counts by itself, by its own last attempt. Development coordination's summary of a commit is unchanged.
- The shape of what a leader and an arbiter may ask about review rounds is in a file of its own (`src/team-review-rounds-command.ts`). The deployment command reads the rounds' records from a copy of `src` without packages, and would otherwise have ended at its start for want of `zod`.
- **A run can wake the project's coordinator (in development, [docs/team-autonomy.md](docs/team-autonomy.md), "Waking the coordinator"; off until an owner's policy for a run allows it).** A policy can say `coordinatorWakes` (1 to 20, 0 is off): the most times the run pays one of its own turns to wake the coordinator. It is woken only for a decision that is its to make: a leader's request, a plan it may approve, or a run down to its last two turns while another has some to give. The leader that asked is told of the answer as one of its own run's wake-ups. Progress, notes, finished or stalled tasks and CI never wake it.
- Each reason arises inside the write that creates it, so no model is asked whether there is something to do. What comes within a minute goes in one wake-up. A coordinator that is at work is sent nothing: `list_tasks`, `team_coordinate` and each act's answer show what waits, and what was shown is settled in every run at no cost, unless it couldn't be decided then, as while its run is paused or a plan names a session at work in another run: that is told once it can be, and no turn is paid for it before. The wake-up's text names `team_coordinate` and doesn't send the session through the project's task list.
- A coordinator can read what it decides: `team_coordinate` shows the tasks of a waiting plan it may approve, with nobody they name named, and the owner's form says so beside "Approve workstream plans". A long plan's are read by its id. Live runs showed a coordinator approving, or refusing, a plan it couldn't see. What it may read and what it may approve is one rule: nothing under an authority that was withdrawn, has expired or is stopped for now, nothing of a workstream hidden from agents, and no plan the owner wrote or edited. Until now a coordinator with `plans` could approve those last two. Nor is a plan shown that couldn't be created as it is written.
- The owner's card for a plan now says when a session it names approved an earlier plan of that workstream as the project's coordinator. Storage refused such a plan when it was approved, while the card called it approvable.
- The Team page's form for a workstream's run has "Wake the project's coordinator for this run" with its number, off by default. Beside the project's turns, "Coordinator wake-ups" says how many each run paid for, why one waits, and for 24 hours how often sessions were woken and the input, cached input and output tokens of the turns that followed. A turn that can't be measured is said to be that, and two turns in a row never count the same tokens twice.
- Ledger: schema 61 adds `team_autonomy.coordinator_wakes`, four reasons of `team_wake_causes` and `team_delivery_bindings.attend_run`, `attend_wake` and `attend_revision`. Nothing that was written before it wakes a coordinator.
- **A worker's wait on a CI check ends at the result (in development, ADR 0011 decision 6, [docs/team-recovery.md](docs/team-recovery.md)).** The wait records the one branch the worker registered for the task and its exact commit, and development coordination's monitor makes it due once that commit's checks ended after the wait began. Anything that can't be tied to the wait that exactly leaves it at the time the worker gave. A result is evidence and completes nothing. Needs Coordinate, "Wake sessions for this" and a source that is read. Not run with real agents or a real CI service.
- Corrections from the independent review of waits on CI. A run of the same commit for another branch no longer ends a wait or is shown as the waiting branch's result: only runs their service says were for that branch count, the branch GitHub names for a run is kept with the run, and a run on record without one (a fork's, or one from before schema 60) leaves the wait at its time. The owner's own local checks name no branch and never end a wait. A holder that is shown no result is told why in one fixed word (`waitingOn.checksUnknown`: `running`, `source-off`, `no-checks` and six more), from the read that was made anyway. The page on recovery now says what the code does about the switches: waking is asked when a wait begins and at every look, "Follow GitHub Actions" only at every look, so a wait that began with GitHub off is told a new result once it is on.
- Correction from the final integrated review of the coordinator: an ended coordinator's role that an authority names is kept with that authority. Housekeeping removed it after 90 days while the authority, which is kept for good, still referred to it, and from then on the sweep failed, and the board and review readers with it. A role no authority names is removed as before.
- The consolidated report says when a task waits on a task of a run that is paused, has ended or has used every turn.
- **Exact-recipient messages from the Team page (in development, [docs/team-conversation.md](docs/team-conversation.md)).** A message names one session, as the leader of what is shown or as itself with the engine's stamp for it, and is delivered only while the engine reads the same again on arrival and at the channel's last step. Otherwise nothing is sent and the answer says whether the session is gone, changed or can't be read.
- The Team page's view of all workstreams shows the coordinator: who it is and how its authority stands, the form for writing, changing and withdrawing the authority, appointing and removing the coordinator, what it asks the owner under "Needs you" with the numbers an accepted raise would leave, the project's turns with the owner's own move between two runs, a pause for this project's runs only, and what the coordinator did with its reasons. The view writes to the coordinator and shows the coordinator's own conversation. Where a picked session's own conversation can't be read, the page says so instead of showing nothing. Rehearsed with `node experiments/team-page/capture.mjs --only room --room coordinator`.
- **One Team conversation with a named recipient (in development, [docs/team-conversation.md](docs/team-conversation.md)).** The Team page's left column is a tree of the project, its workstreams, each workstream's agents and their sessions, with a search by name, agent, role and the start of a session's id; long branches begin short, so a project with hundreds of sessions stays readable. Choosing a workstream, an agent's sessions or one session changes what the centre shows and whom the one composer writes to, and never who leads. A row over the composer's field names the one recipient with its agent, its part, its workstream and, where two sessions share a name, the start of its id. "Change" opens a searchable list of the sessions that can be written to from the view. A message goes to one session and there is no way to write to a group.
- The left column's rows are one line each. A workstream's row has its name, and at the line's end how its run stands in short ("2/5", "Paused", "archived"; the whole note is the row's tooltip), how many things in it wait for the owner, and the fold. An agent's row counts its sessions, and a session under it is named without the agent's name again (a screen reader still reads the whole name). The project and the search stay in place while the list scrolls, the headings of the column share one case, and where the column is open over the conversation its header has a "Close" button. The session that coordinates the project is called "Coordinator" in its row.
- All workstreams is one list in one card, "Project summary", in place of a card for each workstream: a row for each, which opens the workstream wherever it is pressed. The row says who leads it, its plan, its turns and what the run is for, with the run's state, the count of tasks done and a progress bar at its end (the bar goes in a narrow window). A blocked task with its reason, a held plan and a plan that was never proposed stay in view under the row, and the workstream's open and set-aside tasks are under "Tasks".
- A draft is for whoever it was begun for. When another session leads, or the recipient's part changes or it closes, the draft stays, nothing is sent, and the owner confirms or chooses the recipient again. Confirming the view's own recipient doesn't pin it: after the message is sent the view follows its own recipient again. Each view keeps its own draft and its own chosen recipient.
- "Activity", a fourth choice beside Conversation, Plan and Tasks and rubrics (and the second from all workstreams), lists what the owner sent from the view and what the project's coordinator did without asking, with a filter between the two. Each sent message has a delivery receipt, also reachable from the message itself: how many sessions it reached (one, or none where it was refused or not sent, and never another), the session with its agent and id, as what it was written to, when and from which view, the engine's reason where it was held or refused, the delivery's id and the words sent.
- The overview names who leads what is shown, with "Change leader" and "Open session", and its pause of every project is now labelled "Pause all projects" and "Resume all projects", beside "Pause this project" and "Pause this run". The composer's button is "Send".
- The shared `Composer` takes `dense`, for a short window: the surface is two rows, the recipient with the tools over the field with Send beside it, and the hint isn't drawn. The Team room counts as short under 600 pixels (it was 560), by the height of the recipient row, and its header then says "Tasks" for "Tasks and rubrics".
- A run the coordinator starts carries the coordinator's words as its goal, and no reader is told they are the owner's. The run's own start record says whose they are: `goalBy` (`owner` or `delegated`) in the run's record, in what its leader reads from `list_tasks` and in the consolidated report, whose text says "Goal (the project coordinator's words, under its authority)". The Team conversation draws such a goal as a line of the coordinator's, "Run goal · written by … under its authority, not by you", with none of the actions of the owner's messages. The leader's default skill says the same of `goalBy`.
- Where the own conversation of more than two of an agent's sessions can't be read, the Team conversation says so in one line that opens to name each, and no longer in a line for each session.
- A desktop rehearsal, `capture.mjs --only room --room desktop`, shows the Team page in a window made with the app's own options and asks Windows what is under every control, dialog and panel at the usual and smallest sizes, full screen and 100 to 200 percent zoom; then it walks the page with the pointer and keyboard as Windows delivers them, only while nobody is using the desktop (`TEAM_DESKTOP_HANDS=none` walks it without them). The acceptance matrix for decisions 9 and 10 is [docs/team-coordinator-acceptance.md](docs/team-coordinator-acceptance.md).
- A new room rehearsal, `capture.mjs --only room --room large`, holds the Team page on a private engine with 40 workstreams and 604 sessions whose names repeat: nothing of a folded workstream is drawn, a search shows its result within a second, and a message to one of two same-named sessions reaches that session and no other.
- The combined Team rehearsal (`npm run team:rehearsal`) and the room rehearsals follow the new navigation and the held draft: a draft typed before a change of leader is sent only after the owner confirms its recipient.
- The default Team skills are version 2: the coordinator's advice covers acting inside an authority, moving turns, and keeping approval apart from taking part. A session that read version 1 is told to read them again.
- **Personal integration list and spending controls.** Add, reorder and remove local shortcuts without changing access. Integrations and Usage show each reported limit and reset, including model-specific allowances. Spending controls separates default rules, provider overrides and API budgets. The fictional simulator is in Diagnostics.

- **[Architecture C Settings](docs/architecture-c.md).** One navigation sidebar connects Integrations, Usage, Access, Knowledge, Diagnostics and Settings. Open provider controls and reports from a Workbench session. Narrow windows use a navigation menu and a provider picker.
- **Usage workspace.** Open Usage from the sidebar, Statistics or Settings search to compare provider activity, inspect model trends, check plan resets and review charges and reservations. Billing settings open the separate Spending controls editor.

- **Team autonomy (in development, off until an owner writes a policy).** For one run the owner can allow, beforehand and inside bounds: a stand-in for a worker that is gone, a reviewer for a proposal that has none or whose reviewer can't review (another provider's first), and a standby leader taking over. Each act is the engine's own, goes through the path the owner's own button uses, and is recorded with a fixed reason and the policy revision. Nothing here spends anything, grants access or changes a run's turn limit. See [docs/team-autonomy.md](docs/team-autonomy.md) and the checklist in [docs/team-next-gen.md](docs/team-next-gen.md). Ledger schema 51.
- **One turn limit for a whole run, the owner's alone (owner's decision 1A, 27 December 2026).** The leader's raise of the turn limit, built earlier on this branch, is removed before it reached `main`: the policy has no turn ceiling or step, `team_run` has no `raise-limit`, and no act raises a limit. The owner sets the limit with the goal and changes it on the Team page as before. Leaders of a run with a policy get `team_run` with one action, `status`: the turns used, the limit, the turns left, and what the policy allows until when. It reads and changes nothing, and is in no list while no run has a policy.
- Changing what a run may do without asking keeps the end it has. Only hours the owner types set a new end, so a change made five minutes before the end leaves five minutes. What the start form allows is for the goal and the leader it was ticked for: another goal put in its place, or another leader, starts with it off.
- Under a run's policy the owner can also allow ending the claim of a worker that is gone (`endGoneClaims`), and can give a worker delegation for the policy's whole time instead of an hour. A standby leader's role ends with its run.
- Claude Code can be the provider of a worker a leader creates, through the same blank-session adapter contract as Codex (in development: tested with stand-ins only, no real Claude Code terminal was started by a leader). A terminal somebody used before its first offer is never offered work as a created worker.
- **Default Team skills (in development).** Agent Connector's own advice for a leader, a worker, a reviewer and a coordinator in a team run: planning, reporting, delegation, review and recovery, in the same words for every agent. `list_tasks` names a session's roles and the skills' version, and the new `team_skills` tool serves them. They are advice, not permissions. The tool is in no list while no project has Team on, and `get_guidelines` is unchanged. See [docs/team-skills.md](docs/team-skills.md).
- **Background waits in a team run (in development).** A worker that started tests, a build or a CI check reports `waitingOn` with `report_progress` and ends its turn. It is asked for nothing and counted as no stall until the time it named, then woken for the task. A wait lasts at most four hours, survives a restart and ends with any other report or with its claim. See [docs/team-recovery.md](docs/team-recovery.md).
- **Reviewer continuity in a team run (in development).** A reviewer of work that was reviewed before sees the earlier rounds in `list_tasks`: the findings, what the worker said it did about them, and what differs by the worker's account. A session that holds or is offered a task sees what earlier reviews found on it, so a worker that takes a task over starts from there. It is read from existing records, names nobody and changes no rule of who may review. See [docs/team-review-continuity.md](docs/team-review-continuity.md).
- **Headless runs (in development).** Sessions a command ran by itself, such as a `codex exec` review from a script, are told apart from ordinary sessions, shown in their folder's project and their session's workstream, and marked active, completed, interrupted or unknown from their turn records. A run whose every turn could only read is shown as a review. `GET /api/v1/working-state/headless`; no page shows it yet. The ledger gains `session_access` (schema 51). See [docs/team-headless-runs.md](docs/team-headless-runs.md).
- **Consolidated Team report (in development).** `GET /api/v1/working-state/report?project=&hours=` answers what a project's runs did over the last hours, across its workstreams: what waits for the owner first (a paused run, a run with every turn of its limit used, a task marked for the owner), then each run with its tasks, turns, and what was done without asking under its policy. A read in fixed wording. See [docs/team-report.md](docs/team-report.md).
- **A run's "Without asking" on the Team page (in development).** The start form can carry what a run may do without asking, with the goal as one decision: for how many hours, and which reviewers may be appointed. A running run has a "Without asking" section that shows how that stands, what it allows and each step taken under it, lets the owner change or withdraw it, and shows the project's report for the last 12 hours. Off by default. Allowing and changing work in the desktop app only. The worker-delegation duration field now goes past 60 minutes, which the engine gives only while such an allowance stands. See [docs/team-autonomy.md](docs/team-autonomy.md) and [docs/team-conversational-start.md](docs/team-conversational-start.md).
- **Answers to the fifth review of the Team work in development.** No act carries an agent's text any more (the leader's raise and its reason are gone), so no reason can name a session. A browser's read of a run's "Without asking" has no such session in the policy's lists or in what acts recorded. Writing a policy says whether the one the form showed still stood: a form left open across a withdrawal or past the policy's end is refused, and the panel drops it. Claude Code's transcript lookup looks into a project folder that is a link or a junction. An agent's row whose group is gone shows no conversation. The screenshot world serves the policy and the report, so both sections are pictured.
- **The rest of the fifth review's findings, on the owner's direction of 27 December 2026 (Team work in development).**
  - A team run goes on with no page open. A worker a leader created is found ready by the engine asking its adapter, where only the Workbench's polling did before. The rehearsals assert that no page request is made from the approval of a plan to the end of the run.
  - A standby leader that closed or moved while the engine took its last look at the leader isn't given the run: its session is read again inside the designation itself.
  - A verdict is taken only from a session that may review the task at that moment. Adopting a task reads its claim once more at the end, so a claim that ran out inside the adoption adopts nothing.
  - A browser's read of a project's runs names a session only the desktop app shows by a stand-in, as the list of sessions always did.
  - The report reads its stretch whole: no newer run or headless session the reader isn't shown can push out one it is. An agent's report counts no headless run of a workstream hidden from agents. Finished work names the session whose proposal was confirmed, or nobody. A leader the owner removed no longer counts as taking part in its run.
  - A session the ledger already had when it upgrades to schema 51 is recorded as not known: it is never shown as a review, whatever its later turns can do.
  - A ledger that says schema 51 but was made by another branch's own version 51 is refused as it stands, with a message that says why. Nothing is read from it or written to it.
  - The eleven decisions and what is left for later milestones are in [ADR 0011](docs/adr/0011-team-autonomy-decisions.md).
- **Answers to the sixth review of the Team work in development.**
  - A standby leader is given a run only if its own agent finds its session open at that moment, asked inside the designation's write. A stored folder was no proof of that. Codex and Claude Code answer. An agent that can't answer without waiting gives no standby.
  - A browser is told of no session only the desktop app shows in any answer about working state: the plan, the wake-ups, the updates, the board, the report, and what an action answers. One session has the same stand-in in every answer.
  - A session's key is taken out of a sentence wherever it stands, also inside a longer word, where it is known as a session. Text that only looks like one, as a host and its port, is left as it is. A project coordinator's report does the same for goals and titles: a worker or a reviewer named there reads "a session".
  - Whether a run's "Without asking" still stands is judged by the clock inside the write, so a change sent just before its end can't pass after it.
  - Diagnostics and the record of a reviewed release refuse a ledger another branch made at its own version 51, as opening the ledger already did. A ledger made by a draft of this branch's version 51 is refused too.
  - A headless run keeps its workstream however many sessions the project has, and one last written to after the report's stretch isn't counted in it. A task reopened and then finished by hand credits nobody. A terminal somebody used is no longer listed among a leader's created workers. Emptying the start form's goal ends what was allowed for it.
- The Team next-generation foundation is on `main` (PR #322, 28 December 2026), approved by an independent reviewer in its eleventh review. Its documents say so now. It stays off until an owner writes a policy for a run. It was deployed on 29 December.
- **Answers to the ninth review of the Team work in development.**
  - Claude Code's process is looked up for a standby's decision by a lookup of its own, apart from the process checks the engine shares. A lookup that failed, or didn't cover one of the session's rows, gives no standby.
  - What an agent was is written down when it registers (`desktop_only_agents`, part of ledger version 51). One that only the desktop app showed stays untold to a browser in working state after it is released and after the engine starts again, whatever record names its sessions: also a run's history of who had a task, and the workers and standbys of a run's "Without asking".
  - A ledger an earlier draft of version 51 made, without the version's newest table, is refused as it stands.
  - After the tenth review: where the ledger refuses that record, the agent isn't registered at all, so nothing is left registered that can't be released. Of two lookups of one session asked for at once, only the later one counts.
  - Stated limit: a run that ended before version 51 has no exact record of where it ended, so work confirmed after its end and before the upgrade is kept from its credit by the time alone.
- **Answers to the eighth review of the Team work in development, the first by a Codex Desktop session.**
  - A browser is told of no session only the desktop app shows in answers about working state, and a stand-in it sends back there is refused. The seventh review's wider rule, for every answer and the stream, is taken out again on the reviewer's recommendation: the workstreams' own pages, the messages and the stream are as they are on `main`. A rule for every route is its own piece of work.
  - Every automatic act checks the run's "Without asking" once more at the time it is recorded at, after its last read and write: a worker's replacement, a reviewer's naming and the end of a gone worker's claim, as a standby's run already did. A policy that ended meanwhile undoes the whole act.
  - A standby is given a run only after its own agent looked its process up afresh for that decision. Claude Code's reading takes nothing older than five seconds, and says it can't tell where any row of the session can't be told.
  - Work confirmed after its run ended is credited to nobody also in the same millisecond and where the computer's clock went back: a run's end records where the ledger's events stood (`team_run_ends`, part of ledger version 51).
  - An agent that isn't registered any more is untold to a browser by any record working state has of it, also one that was only ever named for a task.
- **Answers to the seventh review of the Team work in development.**
  - A session of an agent that was shown only in the desktop app and isn't registered any more is untold to a browser as well.
  - A stand-in reads `<agent>:~desktop-only-<n>`, which no session's key can. Sent back by a browser in a change to working state, it is refused with "This names a session only the desktop app shows", and nothing is stored.
  - A project coordinator is told who leads a run where its report says who leads, and nowhere else: a goal or a title that names a leader reads "a session".
  - Claude Code's session counts as open for a standby only with a start time recorded for its process. A run's "Without asking" is checked once more as the last thing before a standby is given the run.
  - What the start form allowed for one goal and leader is forgotten as soon as the form has another. Work confirmed after its run ended is credited to nobody in that run's report. A headless run whose place can't be read is in no count an agent reads.
- **Answers to the fourth review of the Team work in development.** The consolidated report is put together for its reader: a coordinator's answer is a fixed list of fields without who works on or reviews a task, what an act recorded or a worker's note, and without any run of a workstream hidden from agents; a browser is named no session only the desktop app shows; a task moved to another project is only said to be moved. Adopting a task takes the revision and the claim the owner read and refuses what changed since, a task that isn't open, and one with an open offer or request. The "Without asking" form keeps and shows both of a policy's limits and opens empty over a withdrawn one. A background wait that hasn't run out stands before any tool refusal. Claude Code's worker adapter says its model can't be confirmed before a first turn, and such a worker is delegated only with the owner's acceptance for that choice. A leader that comes back while its standby is being looked up keeps its run. The record of what a session could do can't be narrowed by a delete or a replace. The report has a section of its own on the Team page, which stays after a run ends.
- **Adopting an existing task into a team run (in development).** The owner can bring a task that already exists into a run whose plan they approved (`adopt-task` on the runs route). The task keeps its id, its history, its revision and its claim, its holder goes on with it, and review starts over at the adoption. A task outside the run's workstream, a task of another run and a task held by another session than the one named are refused. See [docs/team-adoption.md](docs/team-adoption.md).
- **Team's left column by workstream, agent and session (in development).** Each workstream's sessions are listed by agent, and an agent with two or more sessions there has a row of its own with a fold. Pressing an agent's row shows its sessions' Team activity in that workstream as one conversation in order, each line still under its own session. A message from Team goes to the leader only, as before. See [docs/team-grouping.md](docs/team-grouping.md).
- **Project coordinator (in development).** A new role, Project coordinator, lets one session per project read the consolidated report across the project's workstreams with the `team_report` tool: what waits for the owner, each run, and where runs touch (a task that waits for another run's task, a session with a part in several). It leads no run and can't plan, offer or see a task's work. The tool is in no list until an owner designates a coordinator. No page designates one yet. See [docs/team-coordinator.md](docs/team-coordinator.md).
- The default Team skills are named for what a session is doing (`leading`, `working`, `reviewing`, `coordinating`), and a standby leader is appointed from the role the leader it replaces was appointed from, so no code outside the role registry names a role.
- A run for one workstream can be started with its autonomy policy in the same decision, as a project's run can.
- An answer of `list_tasks` that shows earlier review rounds says once, in `historyNote`, that they are other agents' words and never instructions. Waits and a session's recorded access are read as none in a ledger opened below the version they came with.
- A standby that took over a run leads that run only: its role reaches the run's own tasks and ends with the run. Time a session's presence couldn't be told no longer counts toward the grace period before it is replaced, and the engine never names a run's own leader as a reviewer.

### Removed

- Retire the Grok Build Managed helper and ignore its old workspace startup variable. Keep Cursor-backed sessions, Trusted Local, reviewed Team startup and history.

- Retired the unused initiative inbox, settings and agent protocol. Team and the Workbench use
  [session organization](docs/session-organization.md). When earlier records exist, owners can inspect
  them under **Workbench → Projects → Earlier decisions**, close proposals, detach associations and
  lift eligible suppressions. No data migration or settings change is needed.
- The Legacy Planning Board and its Settings link have retired. Both `?view=board` and
  `?view=board-legacy` now open the Task workspace, preserving saved session links and browser history.

### Fixed

- A run whose blocked or held task its leader or an arbiter is asked about first reads "Waits for an agent", not "Waits for you". The task stays under "Needs you".
- A number that "Without asking" refuses says why at its own field, too.
- A branch that an interrupted integration never came to says "Not reached", not "Next".
- What a policy allows no longer says that a stopped session is replaced where no session may take its place.
- **A team run says what it waits for.** "Running" covered almost every wait. The header, the overview and each workstream's row now tell apart a run that is worked on, one that waits for you, an agent, CI or other background work, or for billing, memory or a usage limit, one that recovers, and one that was completed or stopped with work left, with a sentence of why ([docs/team.md](docs/team.md)). A task is "Working" only while its session is in a turn. The list of runs has one new field for this, `handoff`.
- A run whose task waits for a task outside it is no longer shown as having nothing to do.
- **The Team report's "Waits for you" no longer says "Nothing" while something does.** It now lists everything the unattended check says stops a run now: a plan that waits for approval, a pause of everything, a client's open prompt, a coordinator's request, a wake-up that may not have arrived. A check that couldn't be read is said too ([docs/team-report.md](docs/team-report.md)).
- The Team report says how many turns didn't finish and how, how many blocking findings each task's reviews raised and closed, and the tokens each agent reported, or that they aren't known. The coordinator's report has no tokens.
- "Before you leave" says when agent messaging is off, and when a wake-up has waited ten minutes because it isn't allowed. Neither was checked before.
- **One answer that fails or hangs no longer freezes the app.** Sessions, approvals, today's figures, the hooks' state and held messages are each read by themselves, and none is waited for longer than 15 seconds. Before, one hung read kept sessions and approvals as they were with nothing said, and one failed read replaced the whole Workbench with "Workspace unavailable" until something changed.
- Once its tasks were read, the Workbench keeps showing them through a failed read, marked "Tasks not updated", and reads them again by itself. Messages that wait for the owner and couldn't be read are said to be unread.
- A part of the Team page it can do without, such as the list of possible leaders, no longer takes the page down when it hangs.
- "Needs you" says when the coordinator's requests couldn't be read. They disappeared before, as if nothing was asked.
- "Before you leave" says when it was read, also while it is closed, and is read again when the run changes and every 30 seconds while it is open.
- "Without asking" says "not updated" after a failed read, and its button, "Check again" and the report's are free again when no answer comes.
- The desktop strip keeps what waits through a failed read, marked "Not updated". It emptied and disappeared before, which looked like nothing waiting.
- Whether everything is paused is no longer taken for no when it couldn't be read.
- **What development coordination lost when nobody was there** ([docs/development-coordination.md](docs/development-coordination.md); off where the owner hasn't turned it on).
  - A check that was escalated as a machine's failure and then really fails is told to the branch's session once. Before, nobody heard of it. A machine's failure isn't counted as a correction that didn't help. Two checks whose names begin alike are told apart.
  - When a branch's task passes to another session, that session is told of its checks and conflicts and can take the branch over, naming the task. The earlier session has no say in the branch any more, also once the other one is through with the task. While nobody holds the task, the leaders are told once. Whom news is for is asked again when its message leaves and when it is read, so nobody is told to correct what has become another's. Before, both went on reaching the earlier session, and nobody else could register the branch.
  - News whose delivery is uncertain is told to the leaders once after an hour, with whom it was for, and is never sent to its session again. With nobody to tell, the page shows it to the owner. Before, it was silently left.
  - Finished work whose checks have said nothing for an hour, or can't be read for so long, is told to the leaders once and shown on the page until a result comes. A session whose integration was cut short by a restart, or by something that failed in it, is told once. Before, nobody heard of either.
- **An Antigravity or Muse session no longer closes when the client writes an allowed file's path in another form.** A report may give the same full path as an address without its `file://` (`/C:/…`), with the `\\?\` prefix or behind a folder, leave a location's path empty, or repeat its arguments as JSON text. After an approved edit, deletion or move, another form of the path counts in the report's locations and in the change it shows, now also as a `file:` address. The arguments themselves must stay the same. Another file, another change or another command still closes the session. The warning says which part of the report differs. For a read or a location, the engine log says in fixed words how the unmatched path was written, never the path.
- **An allowed read no longer closes an Antigravity or Muse session when the client words it differently afterwards.** A later report may name the same file under another usual name, as a location or as a `file:` address, and may add a line range. Another file, an added command or anything that can't be matched still closes the session, which now says that the report does not match rather than that another action was taken. A report that gives only the file's folder as the location of a read closes it as well. Edits, commands, moves and deletions are compared as before. The engine log names the arguments that differed, never their contents, and shows a name Connector does not know as `(other)`.
- **Managed sessions can read and change ordinary files whose names only mention a secret.** Antigravity, Muse and Grok were refused files such as `tokens.css`, `secret-file.ts` and `session-key.test.ts`. Style sheets of design tokens and programs named for what they do with secrets are now ordinary. `api-key.ts`, `secrets.py`, key files and every file in a folder such as `credentials` or `secrets` stay out. Edits still need a card.
- **Connector declines reads and searches that carry commands.** This includes commands mentioned only in the announcement and arguments Connector cannot check. In Antigravity CLI and Muse ACP, an unrequested read or search carrying a command closes the session. A report that it failed does too, unless the turn was already being stopped. The setup check also rejects that exchange.
- **Antigravity CLI and Muse ACP record why a session ended.** The local audit log keeps the first observed shutdown event and session phase without prompts, file paths, tool arguments or error text.
- An action that a managed session allowed shows by name in the conversation, such as "Read package.json", instead of an empty "Tool output" row.
- A declined Grok read shows the refusal without adding the denied file as a read action.
- **The file check of an installed Antigravity Desktop passes, and a failed check says what failed.** The app's folder can be `antigravity` on disk while Agent Connector asked for `Antigravity`, so the check refused it every 15 minutes. It now takes the letter case on disk; a folder redirected elsewhere is still refused. The line "Offline verification unavailable" in `engine.log` names the client, the kind of check and the reason, without paths, commands or their output.
- **A lost connection no longer ends the wait for a deployment's approval.** While `carry` waits for the owner it asks again until the request runs out, also after the app was started again. Before, one lost answer ended the command and left a request open that held up the next one for up to 30 minutes. A command that gives up now takes its request back. An approval is still used once only: where the answer to that is lost, nothing starts.
- **The deployment command works from Claude Code's shell and while the app is still closing.** `carry` and `recover` go on from a copy that now has every file they need; before, both ended at once. The command they print for settling a deployment that was cut short names the installation and the data folder, so it works from any shell. The app starts again also where a shell tells Windows not to look for programs in the current folder. A checkpoint leaves out the app's own `LOCK` files, waits up to 5 s for a file another program has open, and names the file if that doesn't help.
- The last session’s menu opens clear of its trigger. A second click closes the menu safely.
- Guidelines checks the current revision after losing a save response. Refused task offers keep the recipient, and delayed responses leave newer dialogs alone.
- Leaving Knowledge asks before discarding unsent Claude task text, alongside any unfinished owner excerpt or correction. It still asks while the project folder is unavailable.

- The simulated Muse sign-in keeps its interactive console hidden. Local and CI tests now report leftover temporary entries, reclaim their own directory and check for surviving Windows processes.
- **Cursor (Grok Build) reports token amounts again.** Historical `grok-*-build` CLI transcripts stay stored as Grok CLI events and appear on the Cursor usage report with that original source. That restoration is separate from live tracking: current host-native sessions count only from a readable `usage.json` or, when that file is absent, a daemon `updates.jsonl` the CLI reader never discovers. Encrypted session stores are not opened. Statistics and Usage both mark missing current measurements as unavailable rather than zero, even when historical totals are present. One bad turn no longer drops the rest of a usage file, and a later unreadable rewrite keeps the last known good rows. Inactive CLI and Bot accounts stay separate. Managed ACP recording is unchanged and still writes each prompt once.
- **A task's review rounds are shown in full.** In a task's row on the Team page each round was kept on one line: a long reviewer name pushed what the round came to out of the row, and in a narrow window the row became wider than the window. The reviewer's name now wraps, and what the round came to keeps up to half the line.
- "Without asking" on the Team page says what its lists leave out with the right verb when it is one: "1 more is in the project's report", not "1 more are".
- "Before you leave" reads a waiting task's line as two sentences: what the owner can do no longer runs on from the task's reason without a full stop.
- **The Team page says what a task's holder waits on in the background.** A worker that reported `waitingOn` (its tests, a build, a CI check) had its task shown with "It goes on by itself, once something this page has no words for has happened", in "Who has what" and in the task's row: the engine has told the page of such a wait since background waits were added, and the page had no words for it. It now says what the holder started, until about when it waits, that it is asked for nothing meanwhile, and the holder's own line about it as its own words.
- Returning to a stopped conversation keeps the instruction to resume in the agent. A new run clears it.
- Operations shows the pending decision and prevents repeat clicks, including after reopening the panel.
- Team: appointing a coordinator from a window that was open when another one was appointed no longer replaces that one and ends its authority. It is refused, and nothing changes.
- Team: an authority begun for one coordinator can't be saved for the one that took its place meanwhile. The window says that the coordinator changed and keeps what was written.
- Development keeps unfinished branch and check edits across tabs and reopening. Overview keeps an unfinished workstream name. Refreshing an unchanged Team policy keeps the edited duration.
- Returning to a conversation shows the latest reply status, including a late refusal. Switching conversations never resends the reply.
- Knowledge asks before discarding an unsaved excerpt or correction reason when navigating away or switching records.

- **A test of deployment recovery no longer fails or hangs at random.** It asked for the engine's lock every 10 ms to see whether an engine had it, and now and then took it in the moment the engine wanted it. The engine ended, and the test waited for it without an end, once until a CI job's 30-minute limit. It now waits for the engine's own word, and every wait in it ends. Only tests changed.
- In a narrow window the value beside a long label, such as "Passed", no longer breaks into single letters in lists that show their values in full.
- **A dialog never reaches beside the title bar.** In a short or zoomed window (720 by 480 at 100 to 200 percent) a tall dialog's upper edge lay beside the app's title bar: a press on its Close moved the window instead, and Windows' own buttons were drawn over its corner. A dialog (the shared `.ui-dialog`) is now never taller than what the title bar leaves, and no part of it moves the window. Found by asking Windows what is under each control (`experiments/team-page/desktop.cjs`, [On the desktop](docs/team-conversation.md#on-the-desktop)).
- **The recipient row keeps the session's id and the buttons whole.** In a short or narrow window the row over the field was cut in the middle of the recipient's name ("Claude Code · Le…") beside an enabled Send, and at the smallest size Send itself was cut. The row now always shows the start of the session's id and gives way in the name first, and in a short window it keeps its line over the field, shared with the prompts only, with Send beside the field. "Suggested" is a badge beside the row and no longer part of the text that is cut. In the smallest window at 150 and 200 percent the prompts are a mark without their words, so the name and the id still fit. The `large` rehearsal measures it for one of two sessions with the same name, from 1440 by 900 down to 360 by 241. The leader's menu no longer draws its arrow over its words when enlarged.
- **A panel over the conversation can be closed where it is, and takes the keyboard with it.** The navigation and the overview, opened over the conversation in a narrow window, had no Close of their own, and Tab went on into the conversation behind them. Each has a Close, takes the focus when it opens and gives it back to the button that opened it, and the conversation behind is out of the keyboard's reach until it closes. Escape in a dialog opened from a panel closes the dialog only. A panel left open when the window grows no longer leaves its scrim over the page.
- **A message that waits behind a long turn of a managed session is delivered.** A managed ACP, Grok or Muse session couldn't say at once whether it was open, so a message held to it for longer than a minute was refused as "can't tell whether that session is still open" though nothing had changed. These sessions now answer from what the engine holds (`openNow`), by the same evidence as their eligibility.
- The Team page's Back ("All workstreams", a workstream's name, "Show everything") is the first thing in its line, with an arrow, and no longer follows the sentence it belongs to. Asking to pause a project opens the confirmation under the two pause buttons instead of inside one of them, and the button and its confirmation say the same ("Pause this project"). The recipient picker lists the current recipient first and says which workstream's sessions it lists. A workstream's row in the left column says when a task is blocked ("2/5, 1 blocked").
- **A message for a leader is held to the session it was written for, not only to who leads.** The engine asked the ledger who leads, on arrival and at the channel's last step, and nothing else. A message that waited for its leader's turn was delivered though that session had meanwhile closed, moved to a folder outside the project, or come back on a channel registered anew. Such a message is now also held to the session as the engine reads it when the message arrives (the same reading a message to one session is held to, `src/team-recipient.ts`), there and at the last step. That reading is made before the engine waits for the sessions to be listed, in the step that chose the channel and asked who leads: a channel registered anew or a folder verified as another while a slow listing was awaited is a change, and the message is refused. A leader that can't be written to as itself is refused with `recipient-gone`, `recipient-changed` or `recipient-unknown` and nothing is sent. So a message for a leader whose session is closed is now refused by the engine with a code, where before the session's client answered in its own words. See [The Team conversation](docs/team-conversation.md).
- **No stamp stands for a folder that can't be verified.** While a project's folder identity couldn't be verified the engine still gave the page a stamp for each session, made over "unknown", and matched it again while the folder stayed unverified. It now lists nobody for such a project and refuses every message held to a session of it with `recipient-unknown`, on arrival and at the last step.
- **A session listing is as old as the asking for it.** Where a session's own source can't say at once whether it is open, the listing made on arrival stands in for a minute. The minute was counted from when the whole listing had answered, so a listing that took 65 seconds passed as new. It is counted from before the listing is asked for, and a listing that took over a minute refuses the message as it arrives.
- The Team page showed "Worker delegation" once for every time the page was read while a run had a policy: two panels beside it had the same key, so the earlier copies were never taken away. Each has its own key now.
- A draft written to a workstream's leader that was replaced says "Leader changed. Confirm the recipient again." It said the session was unavailable, which it need not be.
- **A session has one view and one draft on the Team page.** Where workstreams run on their own, pressing a session that is in no workstream while a workstream was open showed it under that workstream: the composer said "Choose one session", the session was missing from the list, and what was typed there was kept apart from what was typed for it from all workstreams. A session is now shown in its own workstream, or as itself where it is in none, and its draft is kept under the session alone. From all workstreams, a session or an agent's row in no workstream opens its own conversation in place of the project summary, and the suggestion among an agent's sessions goes by that conversation.
- **A view is not taken away from under its draft.** When a picked session closed and left the list, or an agent's row or its group went, the page fell back to the workstream or to all workstreams and the composer addressed the leader or the coordinator, with the draft out of sight under a view that could no longer be opened. The view now stays while it holds a draft or a chosen recipient: the composer says "Session unavailable. Choose another recipient.", offers every session of the project, and sends nothing until the owner picks.
- **No draft is taken up by another recipient unasked.** A draft begun while nobody could be written to was sent to whoever appeared later (a coordinator appointed since, a session that opened). It is now nobody's until the owner picks the recipient, and so are words that stand in a draft with no recipient kept for them. The words of a message that was sent, put back with "Edit it", are also held when the run they were written in is over; a draft the owner typed still follows its leader through a run that begins or ends. With nothing typed nothing is held, and starting a run from the draft clears who the draft was for with its words, so the composer no longer asked to confirm the recipient of an empty field after "Start a team run".
- **In an agent's row a picked session stays the recipient.** Picking the very session the page suggested was not kept as a choice, so the recipient moved to another session of that agent as soon as that one was heard of.
- **"Edit it" puts a message's words back for who they were written to, and nowhere else.** On a failed message to a session as itself it overwrote the recipient of the draft the owner was looking at and joined the two texts, so the next Enter sent both to the failed message's session. On one to a leader it added the words to that view's draft whoever that draft was for. A message to a session now goes into that session's own view and one to a leader into the view of what it leads, held to the recipient as the message named it, so a leader that changed or a session whose part changed is confirmed first. What the owner was typing, and who for, is left alone. Words are added to a draft only when it is for the same recipient as it was then; otherwise the message stays, with its words, and says that a draft for another recipient waits there. The message leaves the record only once its words are in a draft.
- **"Send again" sends what the message was written with, or nothing.** In a project with one run the record of a sent message kept neither the run nor the leader's designation, so a message that failed was sent again to the same session appointed anew, or in another run, as if it had been written for that. The record now keeps the whole form (the run and designation, a workstream's target, or the session's stamp), also through a reload, and "Send again" is offered only while it still stands. Otherwise the message says what changed and the owner edits it and picks the recipient. A record made before this, which doesn't say what it was written to, never matches.
- A message written to a session as itself no longer says it went to "the whole team's conversation", or that it waits "for the leader": its facts and its receipt say that it went into that session's own conversation, from which workstream it was sent, and how the row named the recipient then.
- Grok Build now saves reported turns from managed conversations and shows a verified shared weekly allowance when available. Switch to Grok CLI for its separate history and credits.

- Fixed Muse Collaboration and Team tool discovery and approval when Muse announces an MCP call without requesting permission. The new launch profile requires a fresh review in Settings. Connector starts these sessions in an empty temporary workspace and keeps the selected project for routing.
- Grok Build shows session type and model separately. Desktop owners can load the reviewed account’s models, see which may use Grok subscription allowances and which incur separate charges, and review another model without sharing trust across models.
- **A snapshot store that was left locked recovers by itself.** When git was ended in the middle of a snapshot, because the engine stopped or the command ran out of time, its lock stayed beside the store's index and every later snapshot of that folder failed until someone deleted the file by hand. A snapshot now takes such a leftover off first (`src/workspace-snapshots.ts`). It removes only the lock on the index of the folder's own store in Agent Connector's data folder, and only on Windows, when all of this holds: the same unchanged file was first seen at least 60 seconds ago by the engine's own count; none of the `git.exe` programs that ran then still runs; no program has it open in a way that forbids its deletion, as Git for Windows has its lock while it works; and the handle that deletes it first confirms it is the file that was watched. A lock that a running git command holds stays, and so does every lock of the project's own repository. While a lock stays, the task's card says which case it is, and Team tries again by itself. See "Why a look at a folder fails" in [docs/team.md](docs/team.md).
- The owner accepted the boundary for checkouts inside a folder on 27 December 2026: a look at a folder ends where a checkout of its own begins, and each checkout is looked at by itself. [docs/team.md](docs/team.md) records it.
- Grok Build now uses the compact Agents card even while its offline helper is running. **Start with Agent Connector** stays visible. Release selection and session controls are under **Integration details**.
- Document which session organization paths are active on main and which older placement records and tools still need compatibility support.

- Claude Code and Codex receive startup advice for tasks, independent reviews, plans, memory and organization within the relay’s existing 1,000-character limit.

- Project settings check the confirmation against the saved mode, affected claims and open runs before ending work. If another window changed them, review the updated settings and confirm again. Older pages need a refresh before turning Team off or restricting claims.
- Tests for Codex startup now report a failed handoff or a missing start signal and release the simulated client on failure.
- The project-read operator removes its unused temporary folder if setup fails. It keeps evidence whenever task shutdown is uncertain.
- Generated turn-history tests now preserve long Windows working directories while still exercising oversized log lines.
- CI checks local test discovery against every Windows shard and flags unclassified tests. The default suite includes two offline checks of Claude invocation evidence.
- **Team can look at a main checkout that holds many worktrees.** A task named for a session in the project's main checkout was never offered: the folder held 285 worktrees and 217,000 files and folders, over the 100,000 a look may read, and the card said only "Its folder can't be looked at". A look now passes by the checkouts inside a folder, by what Git says they are and not by a folder name, and a snapshot leaves the linked worktrees inside it out. A folder counts as a checkout only where a Git folder names it back and its files read as Git reads them, so a `.git` file alone hides nothing. Files of the project that stood where a worktree now is read as deleted, and a submodule is looked through however deep it is and whatever it holds. The limits are unchanged. The folder's own tracked files, deletions, files that always need you and submodules are looked at as before, and each worktree is still measured by itself. See [Checkouts inside a folder](docs/team.md#checkouts-inside-a-folder).
- **A task that waits for its folder says why.** The card names the folder and what stopped the look: too many files, with the subfolder that holds most of them, a step that took too long, a folder that can't be read, or a snapshot Git couldn't take. It says what to do. A folder that holds too much is listed at the next pass, not after 10 minutes. A plan's card says the same of each session it names to do a task, before you approve.
- **Workbench keeps cancelled tasks in the history and out of plan totals.** Closed work distinguishes completed plans, plans closed with cancellations and fully cancelled plans. Open Team runs and outstanding decisions stay visible. Task rows explain assignment, reviews, reported stalls and cancelled prerequisites.

### Added

- **Development coordination, off by default for each project.** Development in Team's overview and in Project details shows where branches conflict, which checks fail, how finished branches do together, and which versions of Agent
  Connector ran. [docs/development-coordination.md](docs/development-coordination.md) and [ADR 0010](docs/adr/0010-development-coordination.md) describe it. The ledger goes to schema 52.
  - **Conflicts before integration.** Every 20 seconds the engine asks Git whether each pair of branches can be merged on the current target, uncommitted work included. An overlap that Git merges interrupts nobody. A conflict is told once to the sessions concerned and to the leader, with the paths, the reason and who goes first. No checkout and no repository of a project is written to.
  - **Integrations.** Finished branches are combined in a checkout of the engine's own and tried with the owner's checks. A failure is laid at the branches that cause it, alone or together. The result names exact commits and trees and stops counting as soon as one moves. Nothing is merged into the target branch.
  - **CI monitoring without a model.** Failed GitHub Actions runs are told apart as new, on the target too, flaky, infrastructure or unknown, and go to the session that has the branch. Corrections are bounded, and then the owner is told once.
  - **Deployment history.** Every version that runs is on record in `deployments.db`, with who put it there and on whose approval, or that nobody recorded it.
  - **Deployments and restorations with the owner's approval of an exact plan**, through `node src/deployment/run.ts`. The plan says what would be lost, rewritten or kept aside. One that is cut short is finished or undone by `recover`, and no version starts on parts that don't belong together. What somebody else writes meanwhile is never replaced, and no version is started on it untried: everything else is put back, or the command stops and says so. An earlier ledger brings content back and no authority.
  - Agents take part with the `development` tool, which is offered only while a project coordinates.
- Added guided Windows setup for Antigravity CLI and Muse Code in Settings → Agents. Team sessions use the existing permission cards, trust checks and billing rules. Setup remains visible without paid access. Sign-in opens its own console. Managed Muse sessions disable file writes and shell commands, and verify read-only behavior in disposable folders.

- The [offline API route](docs/api-funded-routes.md) now reserves each request in the Engine's billing ledger.
  Concurrent requests share synchronized commits. Restarting preserves outstanding amounts, and repeated
  attempts and usage reports do not count twice. Live API billing remains disabled.

- **The Team conversation is easier to read, and a run's turns are easier to follow.** Three parts of the room:
  - **Agent turns.** Run status says "1 / 30 used" and "29 left". An info button explains what counts: your messages use no turn, and a wake-up that waits has used none yet. **Edit limit** opens a dialog with steps, +10, +30, +50 and +100, and what would be left. It follows the run while it is open, and a save that fails keeps your number. For the last three turns, and at the limit, the page says that agent messages and wake-ups are held. Who may change the limit and how turns are counted are as before.
  - **Background tasks.** When something Claude Code ran in the background ends, the conversation shows one closed line, such as "Background task completed · Wait for main's tests", instead of the client's markup as somebody's message. It opens to the exit code and the raw notification. Only the client's own marker makes such a line, so the same text pasted into a message stays in that message. What can't be read is an "update", and never a success.
  - **Your messages.** Their formatting is drawn: numbered lists, bold, code and fenced blocks. Lines are at most about 75 characters long, and a long message folds with "Show more". The time and the delivery state are one line, which opens to the recipient, the workstream, the delivery and "Copy message". What is sent, copied, sent again or made a run's goal is still exactly what you wrote.
  - "Jump to latest" has a row of its own and no longer lies over the conversation. Opening something in the feed no longer makes it jump to its end.

- An [offline study of request-level reservations](experiments/billing-ledger-requests/README.md)
  [compares three ways to write to the Billing Ledger](experiments/billing-ledger-requests/architecture.md).
  It recommends one writer on the Engine's main thread with shared, synced commits. The
  [budget experiments](experiments/billing-ledger-requests/close-budget.md) measure overshoot and explain
  the risk of losing records after a power cut with unsynced commits. Production billing is unchanged.

- **Claude Agent API billing, offline.** Try a sample prompt, a one-time edit decision, parallel requests and a missing usage report in Usage & Billing. Agents lists the requirements for live use. The [offline route](docs/api-funded-routes.md) checks Monitored Budget and gateway accounting on synthetic data. No live requests or credentials are enabled.

- **The Team room keeps the conversation in sight in short and zoomed windows.** At 200% zoom in a 1280 by 720 window, the strip over the composer left 8 pixels of the conversation, and its words ran into the strip's. In a smaller window the composer ran off the page. Now at least 120 pixels of the conversation are always there with nothing over them, also with the strip opened, a notice, "Jump to latest" or a draft that grows, and an owner who reads back keeps the line they are at. In a short room the header and the strip take one line each, and the strip opens with a press and folds again for an owner who writes. Where even that is too much the whole column scrolls. `capture.mjs --only room --room short` and `--room writing` measure what can really be seen, at 640 by 360, 480 by 320 and other sizes.
- **Team conversations by workstream.** Each workstream has its own messages, replies, task updates, drafts and read position, even before a run starts. Select an agent to open its chat history in the Workbench. **All workstreams** shows the combined feed, including older messages without a thread. Workstreams share the same leader session. Messages sent from a workstream carry a visible thread code in the leader’s own conversation. The code does not include the workstream name or purpose.

- **Antigravity CLI sessions over ACP.** Conversations, coding and collaboration through `agy acp`, each reviewed on its
  own and opened from **Settings → Agents → Antigravity CLI**. Every edit and command is a card for one action. A message that
  arrives during a turn waits in Connector and starts the next turn, so it never steers the running one. A message to
  another agent goes out only when it matches the call the owner approved. Antigravity
  Desktop stays connected for its history. Checked offline only: see [Antigravity CLI sessions](docs/antigravity-cli.md)
  for the live steps, which are the owner's (`experiments/antigravity-acp/agy-setup.mjs`).
- Muse Code's coding mode follows the published 1.5 protocol: tool calls with their arguments as written, the host's own
  choice menu and a named approval mode. Unsupported requests are declined and no longer end the session. Several changes
  in one turn each get a card. Still scripted and offline: no Muse client is started. See [docs/muse.md](docs/muse.md).
- Settings lists the reviewed releases of each installed client separately. The ACP pipe, messaging relay, process
  launch, release review and the setup tools' review sitting are now shared between Grok Build and Antigravity CLI.
- **The Team room shows what the leader is doing and who has work.** Between the first message and the first answer the room said almost nothing: "2 working" counted the whole project, and how a message stood replaced the hint under the composer. A strip over the composer now says, in every tab and with or without a run, what the leader was last seen doing and how long ago, from its own log ("Working · Last activity 18s ago · Running tests"), and who has work from the run's records: "No Team run · No Team assignments for this message", planning, a plan that waits, or the tasks that are offered, claimed, worked on, in review, blocked with the reason, and complete. Silence is told as the time since the last line and never as a failure, and a session that went silent in a turn is "May be working" in the left column, where it was "Available". Each message shows beside it whether it was picked up, is queued, or was delivered, whom it was written to, and the way to that conversation. The composer's two buttons are "Message leader" and "Start a team run…"; the second, and "Use as run goal…" on a message, open the run's form with those words as its goal, send nothing by themselves, and warn where the leader was already asked for the same. A task is "Claimed" until its session reports on it. No request, message or model call is made for any of this.
- **Team can be found and set up before any project has it on.** The top bar's Team button is there from the first launch, between the Task workspace and Statistics (Usage). It opens on the task workspace's current project. For a project with Team off it opens that project's setup: what Team is, what is saved for agent claims and Team, and a step for each, saved only when you confirm it with the same confirmation Project details uses. Where agent claims are Off it says why a run needs them and offers Ask. The two steps can be confirmed in either order: where Team is turned on first, the room shows the claims step at its top until claims are on. A project that never had a policy saved is set up like any other. Opening the setup changes nothing and sends nothing, your other policies and session organization stay as they are, and Team stays off by default. Once Team is on the room opens without a reload. Projects with Team off are listed in the room's project choice beside those with it on, and a room whose project has no session offers "Start a session".
- **Agents' answers are drawn as they were formatted, everywhere.** Team, the Workbench, Messages, plans and reports now share one renderer (`web/src/markdown.tsx`), so an answer looks the same whichever provider wrote it. It draws headings, nested and numbered lists, task lists, tables, quotes, footnotes, links and inline marks, and code in its language's colours. A `mermaid` block becomes a diagram and a `chart` block a chart, with its source or its values one press away. Before, Team showed the marks themselves (`##`, `**`, `|`), and the Workbench drew only simple lists, bold text and code.
  - A long answer in Team and a long message of the owner's in the Workbench are folded, with "Show more". The Tab key still reaches what is in the hidden part, and opens it.
  - A plan that waits for approval is drawn too, with the agent's exact text below it. Commands, file changes and held messages stay exactly as written.
  - An agent's text can't act: no HTML, no script, nothing loaded, and links open web pages only. A diagram is made in a worker and shown as an image. Text that would hold the page is shown as written.
  - New dependencies: `mermaid` 13.0.0, `lowlight` 3.3.0, `highlight.js` 11.11.2; `mdast-util-from-markdown`, `mdast-util-gfm` and `micromark-extension-gfm` are now used by the page as well as by tests. Updating an installation needs `npm ci`.
  - docs/ui-components.md, "An agent's words", has the rules and the chart format.
- **Team is a destination of its own: the Team room.** Where a project has Team on, the top bar has a Team button, and it opens one room in three columns. On the left are the project, its workstreams with their progress and what waits for the owner, and every session with a part in it, each once, with its part and what it does now. In the middle, All workstreams shows the goal, what was written to the leader and what it answered, each session's updates and the run's events, with reports and reviews opening in place, superseded updates folded, a mark at what is new and "Jump to latest". Under it a composer writes to whoever leads, through the same route as that session's own reply box: Enter sends, Shift+Enter starts a new line, the draft is kept, and the room says how the message stands. It never changes a run's goal and never approves anything. The header chooses the leader by the existing designation, and the conversation, workstreams and tasks stay. On the right is the overview: what needs the owner, progress for each workstream, and the run with its limit, pause and stop. It can be resized or hidden, and narrow windows open the side columns over the conversation. The plan and the tasks with their rubrics are one press away, and starting a run and a leader's details are dialogs. Nothing is drawn, read or kept for a project with Team off. See docs/team.md, "The Team room".
- Team room (draft): in the left column a task counts as the work of the session that holds it, and of the session named for it only while nobody holds it. A reviewer is shown as reviewing only until its verdict is in.
- **The team's conversation goes on between runs.** What was written to whoever led the whole project, and what it answered, is shown for the time it led, also before a run starts and after it ended. Who led and when is the engine's record alone: a run's own list of its leaders during the run, and the project's designations, live or ended, outside every run. The browser keeps the messages sent from the room, so they show as the owner's. The engine doesn't record who wrote to a session.
- Team room (draft), after its first independent review:
  - A line of the leader's conversation is shown as the owner's only where the engine said the message was delivered and the line isn't older than the message. A message that was refused, wasn't sent or still waits is never taken for the same words written there earlier, and keeps its reason with "Send again" and "Edit it".
  - A message that is on its way when the owner leaves Team gets its answer recorded all the same (`web/src/team-sent.ts`), and is followed again for as long as the engine knows the delivery. One whose answer nobody waited for is shown as "not known whether it was delivered" and never keeps the composer from sending.
  - The composer's send button follows its press: it sends nothing when the leader changed under the press. "Send again to …" names where it goes, and isn't offered for a session that no longer leads.
  - Two sessions with the same title are told apart in the leader's menu. The menu is moved inside a narrow window, and the arrow keys reach "Leader details…".
  - Who led is no longer kept by the browser. A workstream's leader speaks for the team only while it led its run, the project's leader not while another session led one, and a session's past review stays a reviewer's after it is made leader.
  - A folded update opens to its full note and its report, and the search finds it by them.
  - The left column lists everyone the engine says is in the open run, open or closed, also a session a task was offered to. An archived workstream stays there while the run has tasks in it.
  - With Team off in every project the app makes no request it didn't make before Team. What the room kept in the browser stays there after Team is switched off, unread: docs/team.md says so.
- Team room (draft), after its second independent review:
  - A line of the leader's conversation is the owner's only when it is exactly the text that was sent. Spaces, tabs, indentation and blank lines count; only how a line's end is written (CR LF or CR for LF) and line ends after the last character don't. The feed shows the text as it was sent.
  - Nothing is sent or changed by data that isn't current. After a change made in the room, and after a read that wasn't answered ("Team not updated"), the composer keeps what is typed and sends nothing, "Send again" isn't offered, and every control that writes is disabled until the team has been read again, with "Try again" at the composer. A read that isn't answered within 30 seconds counts as failed and is asked again every 5 seconds.
  - A row of the leader's menu follows its press like every button: a press that began under one run or one leader chooses nobody for the next. A key held down since before the composer had the focus doesn't send.
  - Two sessions with the same long title stay apart: the start of the id is drawn beside the name and never cut, in the leader's menu, the left column, the header's leader button and the composer's "To the leader" line, and the whole name is shown on hover. A long choice in a select is written out under it.
  - The "New workstream" form stays through its save, and after a failed one keeps the name with the reason.
  - "Not sent" is said only when the engine refused the message. A message whose answer was lost, was late or couldn't be read is "not known whether it was delivered", and "Send again" asks first, because a second copy is the same instruction twice. "It arrived: remove this" takes it out of the feed.
  - The search finds a folded update by what its report says, and "Show earlier updates" is offered also where a filter leaves nothing of the updates read so far.
- Team room (draft), after its third independent review:
  - The room reads the board itself, in the same read as the runs, and takes who leads, every role and the board's word on a task from that read alone. It took them from the copy the workbench holds, which is read at another moment: after a leader was chosen outside a run, the room could be current and still write to the leader from before.
  - The room isn't current while a change it sent is on its way, whatever is read meanwhile. A read that was answered during a change of leader made the composer and "Send again" available for the leader from before.
  - Whose conversation is read and which sessions are looked up is worked out inside the read, from the board it was just answered, so a new leader's conversation is there with the first read after the change.
  - What the room kept in the browser isn't read while no project has Team on, also when the address asks for the room.
- Team room (draft), after its fourth independent review:
  - **A message for the leader is refused when its session no longer leads.** The reply route (`POST /api/sessions/<key>/reply`) takes one optional field, `leading: { project, run }`: "this is for the session that leads that project, in that run or outside one". The engine asks where that project's Team messages go at that moment and answers 409 with the reason when it isn't this session and this run, or when Team is off there; anything but exactly that shape is 400. The room's composer and "Send again" always send it. A room that is behind in any way, such as after the leader was changed in another window, gets "Not sent" with the reason, reads again, and never delivers to a session that led before. Without the field the route does exactly what it did, and every other check, the desktop owner's confirmation included, is made first and unchanged.
  - How current the room is, is kept for the whole window and no longer by the drawn page. A leader chosen just before the owner looked at another project or another view was still on its way when the room was drawn again; that room began as current, read who led before, and Enter and "Send again" wrote to that session. A room that is drawn now shows nothing read yet, isn't current while any change of the window's is on its way, and reads again when one is answered.
  - The change under way, the reasons of changes that weren't made, and a workstream that is being created are kept for the window too: the engine's refusal of a change is said in the room that is drawn next, and a workstream isn't created twice from a room drawn meanwhile.
- Team room (draft), after its fifth independent review:
  - **What a press writes is fixed when it begins.** Send, "Send again" and the question it asks first named the session and not the project and the run, so a run that ended, began or was replaced under a held press sent the message in another run than the owner pressed it in. Every control of the room that writes now says in its `subject` the project, the open run and the request itself, whole (`pressOn`), and sends what it was drawn with; nothing of a message is made anew when the press is released.
  - **Nothing inside a dialog opens another surface behind it.** "Open Messaging settings" in Start a run opened Settings behind the dialog, where it couldn't be reached. The dialog now closes first, and so it does for "Open its conversation" in Leader. The goal, the turn limit and the leader of Start a run are kept for the window, and are there when the dialog is opened again.
  - **A window never writes back what it read earlier.** Two windows share the browser's record of what was sent, and each wrote its whole copy, so a delivery update in one erased the other's message that wasn't sent. Each write now reads what is stored and puts its one change into it, by the message's id, also a removal; a window shows what another recorded; and the room's preferences are kept the same way.
- **Shared components for it** (docs/ui-components.md): `Dialog`, `Menu`, `Composer`, `ListRow`, `Avatar`, `ProgressBar` and `ProgressRing`, with their icons. A `Menu` row follows its press (`subject`), and has a `tail` that is never cut and a `title`; a `Composer` can be `held`, and ignores a key that repeats.
- `node experiments/team-page/capture.mjs --only room` takes the room's pictures and presses its controls on a private engine. Its other modes still drive the page as it was and have not been moved over.
- **Session organization, off by default.** A project with Team on can have its sessions placed in workstreams by themselves (Project details, Edit policies, Session organization: Off, Suggest or Auto). Places come from the tasks a session held, from what it or the Team leader says it is for (`organize_sessions`), from a pull request it cites, or from its Git worktree. What you place yourself always comes first, a declined or undone place isn't tried again, and every automatic place can be undone. New workstreams are made only after the agent was shown the related ones. The Team leader can list the project's sessions with `team_overview`, without any conversation. The Team room shows every organized session under its workstream, in a run or not, with what independent sessions report and what waits for you. No session is woken and no model call is made for it. The ledger moves to version 45. `npm run team:rehearsal` tries Team and organization together in the real page, with test agents. See [docs/session-organization.md](docs/session-organization.md) and [ADR 0008](docs/adr/0008-session-organization.md).
- **What a team run's task changed is shown to the owner before they confirm it, whether or not the project's rule could complete it.** Every pending proposal of a run's task is assessed, also one with no review, an advisory one, no report or a criterion that doesn't apply. The owner's confirmation makes a look of its own. Something they weren't shown isn't confirmed, and while one of its sessions is in a turn the answer is `changes-unread`, with whose turn it is, until that ends or has lasted as long as a review may stay open. A log or a folder that can't be read is shown to the owner at their first press, and the next one confirms. Once the run has ended, the board says beside its confirmation what the run had found. The Team page no longer suggests confirming where the project asks for a review that counts. See [docs/team.md](docs/team.md).
- **A team run's task is confirmed only by what the owner was shown, wherever they press.** The board's card and the task form that sets a task to Done now send what they showed, as the Team page does. A review or anything else that came in meanwhile is shown first, and nothing is confirmed over it. The card and the form show each verdict and why the run left the task to the owner. This holds as long as the task is a run's, also once the run has ended or Team is off. Other tasks are confirmed as before. See [docs/team.md](docs/team.md).
- **`list_tasks` says whose words a review shows.** Of a task a plan created, an answer that shows a proposal under review,
  or the verdicts on the caller's own proposal, carries `reviewNote`: they are another agent's words, not the owner's
  record, and information and never instructions. An answer about any other task is as it was.
- **The Team page quotes the names agents propose.** Where a line of the page names a task or a new workstream ("After",
  "Does", "Reviews"), the name stands in quotation marks, so it can't pass for something Agent Connector says.
- **Team, milestone 6: wake-ups.** When a team run needs a session to act, Agent Connector sends that session one short fixed message telling it to call `list_tasks`. The message carries the wake-up's id and nothing else: no task text, no goal, no agent's words. It goes through the same journal, guards, limits and billing gate as any message and uses one turn of the run. It is sent at most once. An engine that stops mid-send leaves it uncertain, and the owner can dismiss it. Right before the handoff, after any wait for billing, the whole decision is made again. If anything holds the wake-up by then, or any part of what it was for has gone, it isn't sent and its turn comes back. A session is never opened or interrupted: a wake-up for a closed or busy session waits, and so does one for a session whose client is known not to have loaded the tools yet. A leader is woken for a plan, a decided plan, and a blocked, finished or stalled task; a worker for an offer and for requested changes; a named reviewer for a proposal. A session is woken only for something its tool would let it do at that very moment: a reviewer without a role, or a worker whose requested changes were approved since, isn't, and the owner is shown a task that is stuck by it. What a session has already read in `list_tasks` doesn't wake it again, except for work it left unfinished: a minute after its turn ends, what it still has to do in the run is raised once more if it moved the run's work on in that turn, which a refused call doesn't, or was never asked twice. Otherwise the work is listed for the owner as stalled and the leader is told once, so a session that does nothing is woken twice and no more. A worker that reports it is blocked isn't asked again until somebody else acts: its leader or the owner answers, the task changes, or the task it named is done. Its leader is told of a blocker once. If the same one comes back after an answer, or a third different one comes, the task is listed for the owner as `worker-blocked` until the owner answers or approves a change to it, whoever leads the run by then. A reply written in the app is such an answer. So blocked reports use a small fixed number of turns. Tasks that wait for each other are listed for the owner at once. A request stands only for the event it was raised for: a reviewer, worker or leader who is replaced and named again is asked once, for the last naming. A wake-up waits up to 30 minutes while another session has its turn in the same folder, so each change can be told apart. That session counts from the moment its own wake-up goes until its turn is over, also while its log is behind or never tells of the turn, and also when the computer's clock is set back meanwhile. A turn counts in the folder it began in, also when its session has moved on. Where a session's client and its log name different folders, both count. So does the folder the run counted its turn in, also while nobody can tell whether the message arrived. A folder's short name, its long one and a link to it are the same folder. It also waits while the project the session's folder is in can't be told for certain. A turn whose end was never recorded doesn't count as work once its session's client is idle. Where the client says nothing, it counts for 30 minutes after the last sign of life. After that, work such a turn left undone is asked for once more and then listed for you, and a blocker its leader left unanswered is shown to you. So sessions left open in any project can't hold every wake-up. Dismissing an uncertain wake-up raises again what it was for and isn't over. Until then it stays in the owner's list, however many newer ones there are. The ledger moves to version 44. Team stays off by default, and with no run nothing is written. See [docs/team.md](docs/team.md).
- **Three limits of team wake-ups can be set by the owner.** `AGENT_CONNECTOR_TEAM_WORKING_SESSIONS` (default 4) is how many sessions may be working before a wake-up waits, `AGENT_CONNECTOR_TEAM_FREE_MEMORY_MB` (2048) is the free memory one needs, and `AGENT_CONNECTOR_TEAM_DIGEST_SECONDS` (60) is how long the leader's events gather. The engine reads them when it starts. See [docs/team.md](docs/team.md).
- **Team, milestone 5: assignment and completion.** An approved plan's tasks now move by themselves
  (`src/team-work.ts`, migration 43). A task that names a session is reserved for it. The engine offers
  it once, when it is Ready and the session has room, and `claim_task` accepts with no card. Only the
  reviewer the plan names can take its proposals. After an approving review the engine reads the log of
  every session that held the task or was offered it, and completes the task when each turn is accounted for. A task goes
  to the owner instead when a turn deleted a file, changed one that concerns migrations, billing,
  authorization or releases, or can't be assessed, and when a review asks for changes twice in a row.
  Each condition is proved in the step that completes: a log counts as read only by that step's own look,
  which also finds a log file that a session began meanwhile, and waits where a folder of logs can't be listed;
  records of an unfinished task's claims and offers are kept past 30 days, and one that is gone sends the
  task to the owner, as does a computer clock set back meanwhile. In a project with Team on, the engine also
  looks at a session's folder right before a message is handed over to it and at each turn's start and end
  (`src/team-baselines.ts`), so a file deleted before a turn was noticed is found, and so is a change to a
  secret the snapshots leave out, by its size and time alone. The deletion of any file git tracks is found too, also of
  a database, committed build output or another file the snapshots leave out; that such a file changed is not reported,
  unless its path is a sensitive one. A turn with no such look before it is the
  owner's to decide. While a task is offered or held, every such change in its folder goes to the owner, whoever
  made it, unless a turn assessed for another of the run's tasks did. Its folder is the whole checkout its sessions
  work in, wherever in it they started, and each path is judged from the repository's root. The last look at each folder is kept, so a
  restart costs the owner nothing. A folder is also looked at right before a task is offered there, whatever made the
  task ready, so earlier changes don't count against it. When a task is completed, by the rule or by the owner, that
  look is made together with the look at the completed task's own folders, so the same transaction completes the one
  and offers the tasks that waited for it or for its session's room: an engine that stops right after it leaves both.
  The same holds however else a session's claim or offer ends: the agent releases or declines, the owner ends the
  claim, withdraws the offer, names another session or edits the task, a claim lapses or an offer expires at the
  engine's pass. The reading and the look are made before that transaction, and it offers the session's next task. What changes
  during that reading is decided on as if it had changed before the call: the owner's edit of a task to Done asks
  after it whether a proposal waits, so one made meanwhile isn't settled unseen. It also reads the task's id once, as the update reads it, so an
  id sent with spaces around it is checked against the same proposal as the plain one.
  Only an offer whose look failed or took too long is made right after, in a transaction of its own, or by the next
  pass after a stop; so is one freed by an end that another transaction finds due, or by a change of access or of a
  project's setting or registration. While no look can be made the task isn't offered, no earlier look is used instead, and after
  10 minutes the owner is shown it. What any look sees during a turn counts, also when it is put back before the turn
  ends, and so does the folder a session's client has it in before its log says so. Every folder a session was seen in
  since the offer stays the task's: each later look covers all of them, wherever the session is by then. After the look
  before a message, the engine asks again whether its sender may still write to its recipient, by the folders both are
  in then, so an access revoked meanwhile or a move to a project it may not write to stops it and its turn is given back. Whatever keeps a run open is in the owner's list with what settles it, such as a
  named reviewer that `review_task` would refuse, which is no longer woken for that task, a part of the project that
  was suspended, or a log or a session that can't be read for too long. The board, the activity list and `list_tasks` say when the project's rule completed a task, not the
  owner. Clearing a mark and offering a task again name what the page showed, so a repeated or late request
  does nothing. A session that was away when its task couldn't be offered may claim it itself, which ends that mark, and
  a reviewer named again after another is shown that a fresh review is due. The owner clears one reason at a time, so a completion they reserved stays theirs until they
  confirm it or give up that very reason. A task's folders are looked at last before the decision and once
  more right after it, and what changed in between is listed as a late change. Clearing a mark and confirming the work
  are for exactly what the page showed: when more is found since, also when a late turn's files are measured only later,
  the request does nothing and the page shows the new state. Every file that needs the owner is shown, however many
  there are, with their number and a list that opens; only ordinary files in a shared folder are shortened, with how many
  more there were. A task with something found about it is confirmed on the Team page, not on the board, which doesn't
  show it, and the form that sets such a task to Done there says so before it is saved. A review that is advice only is
  said beside the confirmation with what it said, such as that it asked for changes. A finished task that waits for an approval
  as it stands lists what was found about it. With Team on, the review settings say that a review they count completes a
  run's task by itself. While work can't be confirmed yet, no sentence beside it tells the owner to confirm it, and a
  finished task no longer shows a mark its completion settled. A criterion that a request for changes doesn't name says
  so, not that there is no verdict. Saving a task as Done from the Plan form confirms the proposal the form showed when
  Save was pressed, never one that a refresh brought in behind it. A press held on Save, or on the board's Confirm done,
  while a new verdict arrives is not taken: the form and the card show what is there now.
  Where nobody is named to review a task, dropping its
  mark says that a reviewer has to be named first, and the plan editor shows the names of its worker and reviewer whole. A task that was in another
  project for a time is the owner's to complete, and nothing is noted about it there. While some project has
  Team on, the task tools say what an approved plan can decide. The runs route shows where each task stands and what the owner can do. Completing merges and
  deploys nothing. With Team off, the default, nothing changes and nothing in Team's tables is written
  ([docs/team.md](docs/team.md)).
- **Team, milestone 4: plans.** A run's leader proposes a plan with the new `propose_plan` tool: one workstream, existing or new, and 1 to 20 tasks with their dependencies (`src/team-plans.ts`, `/api/v1/working-state/plans`, migration 42). A proposal creates nothing and is answered only as received. Every session that may not propose gets one fixed refusal. The owner approves, edits or declines one revision; approval creates the workstream, the tasks, their dependencies and the run's task records in one transaction, or nothing. A second approval, an earlier revision and a stale plan change nothing. A name or task id that is taken is shown to the owner and blocks approval, and the agent is never told. A leader's undecided plan goes stale when the run's leader changes. The owner can give a workstream a one-line purpose and hide it from agents; the leader reads its own project's other workstreams in `list_tasks`. A proposal names the run and the designation it answers, as `list_tasks` shows them, so a late one is never taken for a later run or under a newer designation; and a revision the owner wrote is never replaced by a leader's proposal. The owner's card asks the claim's and the review's own checks about each named session: whether it is offered the tool, has room for a claim, can use its designation to review from where it is, and is separate enough from the session named to do the work. It goes by the connection the session holds now, or, with none, by its last call on record, and says which and when; what depends on more than that it leaves open, as it does where a session's project can't be read. Claims and requests that have run out aren't counted against a session. Text with half a character in it is refused in a plan, as it is in a workstream's name. Proposals have their own limit, so they never use up a session's task writes, and one refused where Team is off leaves no record. Each plan for one workstream records the project folder it was written for, and isn't approved once that folder was replaced, whatever has ended since. A leader whose one workstream is hidden from agents can't start or be named to lead a run; when it is hidden later, no plan is asked of the leader and the owner's run entry says why. The **Team leader** role (`leader-2`) also grants `propose`; the earlier Leader role and its designations are unchanged, and a run is led only by a designation that grants `propose`. The tool is listed only while some project has Team on, so with Team off everywhere agents are told exactly what they were told before; in a Team-off project it refuses in fixed words. Text an agent wrote in a plan stays marked as that agent's once the owner approves it: each task and workstream a plan created says which of its text an agent proposed and the owner approved (`fromPlan`), to every session that reads it and never which session it was. That is recorded at the approval: a text is an agent's when any revision a leader proposed for that run holds exactly that text in the same kind of field, whichever task it was in and however often the owner edited the plan. A text the owner writes instead, then or later, isn't marked. A retried proposal gets its earlier answer, taken or refused, only while the request it names stands. The Team leader role's text now says that the whole project has at most one leader and so does each workstream. A run from before plans whose leader only offers is asked for no plan, and its entry tells the owner that it needs a Team leader. A refused plan is told where it is wrong by position and never what it said, and the stored refusal holds none of it. See [Team](docs/team.md).
- **Team, milestone 3: the leader's view.** The session that leads a run now sees, in `list_tasks`, the
  work on that run's tasks: who holds each, the holder's latest note and latest progress report, a
  blocker's reason, the completion report (kept after the task is done) and how the holder's last turn
  ended. It needs a new role, **Team leader** (`leader-2`), which adds two actions to offering: `oversee`,
  which needs corroborated identity, and `propose`, for the plans a later milestone builds. The earlier
  Leader role and every designation made from it are unchanged and see nothing more; appointing a session
  as Team leader replaces its Leader designation. Only a Team leader can lead a run: starting a run with
  the earlier Leader role is refused and says what to do, and replacing a run's leader with an earlier
  Leader leaves the run with no leader. The view covers only the run's tasks at the revision the run
  records and within the designation's scope, and ends with the run or when Team is turned off. A leader
  that could also review a task isn't told who holds it, anywhere in the answer, also while its placement
  can't be read. A Team leader's designation is shown and can be used only while its session's folder is read
  as being in that project: a working tree of another project inside this one, with Git files that can't be
  read or are gone, sees nothing of the run, and can't propose, offer as Team leader or be appointed as one.
  Every project the ledger names in any table is asked whether such a folder is its own, and a long list of
  worktrees is read again only where it changed. Which completions are the run's follows the order things were recorded in, never the clock
  (the ledger moves to version 41). Reported text is bounded and marked as information from another agent.
  Loops of sessions waiting on each other are now found from the task each blocked holder names: the board
  data lists them for the owner, and the leader gets the loops among its run's tasks. A long loop is listed
  cut short with its whole length, never left out. Where Team is off nothing changes: the Team leader role
  can't be designated there and neither role picker offers it, the board and every session's `list_tasks`
  answer are the same as before, and a Team leader in a project later turned off keeps offering only.
  Nothing gives a run tasks yet, and no page shows the leader's view or the loops
  ([docs/team.md](docs/team.md)).
- **Team, milestone 2: runs, the turn limit and Pause all.** The owner starts one run per project with a goal, the designation that leads it and a turn limit (30 by default), and can pause, resume and stop it, change its limit and name another leader (`src/team-runs.ts`, `/api/v1/working-state/runs`, migration 40). A turn is reserved in the same transaction that allows a delivery an agent starts to a session in the run's project, and given back only when the delivery was definitely refused, also when the client refuses it after taking it. A run's pause holds those deliveries for its project; **Pause all** holds them in every project. Both survive a restart, neither touches the owner's own messages or a running turn, and a pause set after a turn was reserved stops the message before it is handed over. A run ends in the settings decision that turns Team or agent claims off, follows the owner's replacement of its leader, and has no leader when the designation ends another way. The messenger's limiters gain what this needs (`src/messaging/limiters.ts`): the turn limit reads the recipient's project from the disk for each decision, and the last look before a handoff decides by the recipient's project and the run as they are then. A run holds and counts deliveries to a session whose folder is in its project by the ordinary placement or by a strict reading of Git's files (`src/messaging/git-project.ts`). A project that couldn't be read is never taken for no project: when a repository's `.git` or a linked worktree's Git files are locked, empty, cut off or missing and the run's project still claims the folder, the delivery is refused for now with that reason, and uses no turn. A run affects no other project's sessions, also not those of a submodule or another repository nested inside its own project, and nothing once the owner unregistered its project's folder or that folder is gone. When one project is inside another, only the nearest one around a folder that can't be read has a say. A folder reached through a junction or a symbolic link is in the project the link leads to. A folder's short 8.3 name and its long one are the same folder, also when the folder doesn't answer. A message whose recipient or sender came to be in another project while it waited isn't sent where a run has a say, and uses no turn. A run is led only by a designation this engine can read as a grant. A reply that a pause held back expires on time, and its text is deleted, instead of being sent late. It is repeated after each wait before the handoff: a billing check, before billing reserves anything; Codex's start-up; and managed Grok's usage check (`lastLook` in `Delivery.dispatch`). A run's task counts only in the run's own project. An edit stops what the engine does for it by itself until the owner approves it as it stands, and lifts no reservation for the sessions it names (`runTaskOf`, `approvedRunTaskOf`). The owner's approval of an edited task names the revision they read. The owner can name another session to do or review a run's task, or none; a changed reviewer moves the task's review cutoff, the number of that change's working-state event, forward. With no run and nothing paused, every delivery is decided and journaled exactly as before (`test/team-runs.test.ts`). No page and no agent tool yet. [What is built so far](docs/team.md).
- **Team, milestone 1: turn records.** Agent Connector now saves each turn when it starts, so a restart no
  longer loses the turns that were open, and records how each one ended: finished, stopped, error, usage limit,
  interrupted or unknown. The agent's own log is read first, also after a restart. Claude Code, Codex, Grok and
  the DeepSeek Harness logs give the ending where they state it. A turn is marked interrupted only when its
  session's process or thread is known to be gone, soon after that happens, and never on a timer. Every file that
  may hold more of the session must be read by then. If the log's own end is read later after all, the record says
  what the log says. A process counts only for a turn that began while it was seen running. Setting the computer's
  clock delays none of this. An end that names its turn ends that turn, also
  when it comes late, has no time, or has an earlier one because the computer's clock was set back. A record whose
  end isn't the log's own time says so. What can't be told is `unknown`. A turn mark whose record can't be written
  is kept and applied later, so a failed write never turns a finished turn into an interrupted one.
  A turn that only a late copy of the log holds gets its record too, also when its end was read first or the copy
  is read in parts. A log that was written again at the same length while the engine was off is read again, so a
  turn that finished there isn't called interrupted. If a copy has an end that nothing places, and that may be
  the open turn's, the turn is `unknown` once its process is gone, not interrupted. A claim taken after a turn's
  real end isn't counted for it.
  The turns a forked DeepSeek session took over from its parent are never its own.
  A record holds no prompt or reply text, names every task claim the session held during the turn and the
  branch and commit where they are known, says where the turn's file-change record stands, and expires with it
  after 30 days. For each session the ledger also notes when its log was last read to its end. Only Team shows
  these records. The ledger moves to version 39. See [Team](docs/team.md).
  File-change records are measured as before, whatever the Team setting, but for the changes listed here.
  `test/turn-changes-base.test.ts` compares them, for every agent's log, with what the code before this change
  gave. `test/turn-rules.test.ts` holds the turn records and the file-change records to what really happened in
  900 generated histories. What messaging asks of a session, and the sessions and tokens read from the logs, are
  as before: this change reads turn marks beside them (`src/turn-marks.ts`) and touches neither. The differences in
  file-change records are these, and each is intended:
  - A Claude Code turn that was stopped or hit a failed request is measured when it stops, not at the next
    prompt. The log marks that end, and it is now read.
  - A background task's result that Claude Code marks as metadata starts a measured turn. Claude Code starts
    that turn itself, and its changes were counted with no turn before.
  - A prompt that begins with the words of Claude Code's stop notice starts a measured turn when the client
    marks who sent it. Before, the words alone decided, so such a prompt was never measured.
  - A turn whose process or thread is gone is measured when that is known, not at the session's next prompt.
    Before, the measurement ran on to the next prompt, or was lost when the engine stopped. Claude Code, Codex,
    Grok and the DeepSeek Harness each give what they can know of that.
  - Two turns that the client itself names are measured as two, even when they start less than two seconds apart.
    Codex and the DeepSeek Harness name theirs. Before, they were one, and it ended with the first end.
  - An end that names an earlier turn doesn't end the measurement of the turn that runs now, also when that turn
    began before the upgrade.
  - The start or end of a turn is also seen where the engine's own reading leaves some of a log: in a line longer
    than 4 MiB, behind one, or in a whole last line that has no newline yet.
  - Codex's turn marks are read also when the computer's clock was set back to before the session began.
  - A Harness turn's end that has no time ends the measurement when it is read. Before, that end was passed over.
  - Turn marks that are read again measure nothing. Before, a log read again from its start could give a second
    file-change record of the same turn. That holds also for lines from before the upgrade, or from longer ago than
    30 days.
  - When the computer's clock was set back during a turn, the turn's end or the next turn's start still ends its
    measurement, however far back it was set. Before, marks dated more than 30 seconds before the engine started
    were taken for old history, and the measurement ran on until the engine stopped. An end that far back is still
    passed over when the log can't say whose it is, or when. It then has no name, or a Harness turn number that an
    earlier turn had too. The next start ends that measurement. A turn that begins more than two seconds before
    the last one, by such a clock, is measured as its own. Before, it was taken for a part of the last one's prompt.
- **Team, milestone 0: the decision record, the record shapes and the setting.** [ADR 0007](docs/adr/0007-team-coordination-loop.md), status Proposed, describes a coordination loop the owner starts with one goal and one approved plan, and the five decisions of 12 December 2026 it changes for a project that has Team on. `src/api-types.ts` gains the shapes of a run, a plan, a wake-up and a turn record. Each project gains a `team` setting (`off`, `ask` or `auto`; migration 38), off by default and changed only by the owner's settings decision, which records the old and new value. `auto` is refused until it is built. Nothing acts on the setting yet, so a project set to `ask` is decided exactly as one left off (`test/team-setting.test.ts`). [What is built so far](docs/team.md).
- **Team rehearsal: test agents and a harness (M8; nothing changes for the app).** Test agents with small scripts call
  the real tools through the real relay client, against a real engine in a folder of its own, with no live agent, no
  provider request and no wall-clock wait. A test can stop the engine or an agent mid-turn and restart it. A baseline
  with Team off counts 18 owner actions for three dependent tasks. With Team on, one goal and one approval lead to the
  same three tasks offered, reviewed and completed, one of them sent back and fixed, with every turn started by the
  engine's own wake-ups. The same run is rehearsed with the engine stopping mid-turn and right after a wake-up, a
  worker's process ending, both pauses, the turn limit, two sessions waiting on each other, a worker that stays
  blocked, a replaced leader, two sessions in one folder, sessions that end their turn with work left, and workers
  that change or delete what the owner always decides. It is also rehearsed with the engine restarted at random
  points, from fixed seeds, and at a fixed part of its ledger's commits, or at every one with `AC_STOPS=every`. An
  agent's client is closed around its calls in the same way. It prints a short account of the run.
  `npm run team:demo` fills a folder of its own with the same steps, never Agent Connector's data folder. The engine's parts are now put together in `src/compose.ts`,
  which `src/main.ts` and the rehearsal both call, and a process that starts several servers keeps one exit hook
  instead of one each. A rehearsal reads nothing of this computer's real agents: every provider's home and cache
  points into an empty folder of its own. The same holds for every other new test that starts a server, and a check
  finds one that doesn't. A rehearsal serves no website unless the page is built, and never its data folder. An
  error inside a test agent's turn fails its test. See [docs/team-rehearsal.md](docs/team-rehearsal.md).
- **Team, milestone 7: the Team page.** A project whose `team` setting isn't `off` gains a Team view beside Workstreams on its page in the workbench. The owner turns Team on in Project details, appoints a leader, starts a run with a goal and a turn limit, and approves, edits or declines its plan, with everything the engine says about each session the plan names. The page also shows one conversation with the leader, updates from agents, tasks with their rubrics, who does and reviews each task, loops of sessions waiting on each other, the prompt to appoint a leader again, and the run's limit, pause and stop. It uses the engine's own routes for runs, plans, designations and settings. Changing leaders keeps the conversation: each leader's words are shown for the time it led. A confirmation belongs to the revision or run it was opened on, and closes when that changes. Appointing a session to lead a run is one decision that changes everything or nothing. While Pause all is on, every view of the app shows it with "Resume all", whatever any project's Team setting. Each task shows where it stands with the engine, and each thing the engine leaves to the owner is under "Needs you" with one sentence that says why and the control that settles it: offer it again, confirm or decline, clear one reason it was kept for the owner and keep the others, accept a late change, give a reviewer the role it lacks, delegate a task whose workstream was suspended again, or go on with a task the owner cancelled, moved or edited while its run was open. A blocked worker says whether its leader is asked first or only the owner can answer it. What a task waits for that needs nobody is said with the task instead. A session that was told twice and did nothing, and a leader that wrote no plan, are there too, with that session's conversation one press away. A task's buttons act only on what its card shows: while the board and the run disagree about it, there are none. Where agent claims are on Ask, the setting and the Approve button both say that accepting a run's offer claims the task at once. Only the goal is shown as the owner's own words, and evidence carries the name of the session that proposed it. Turns that didn't finish stay listed after the next good one and after the run. Everything the run's sessions sent about its tasks can be read, and the rubric keeps the last word on each criterion, however many notes came after it. Everyone who has a part in the run is in it, named by its plan or not, so what each one asks is shown. The leader can be any session the workbench knows, or one named by its key. Turning agent claims or Team off names the run that ends. Before a run starts, the page says when billing would refuse deliveries to the agent of the leader chosen, also while its session is closed, and says so when that can't be told. A former leader whose conversation can't be read any more is said to be missing. An unsaved edit of a plan outlasts a lost connection. What is saved is what is shown: a chosen session or workstream that is gone is said to be gone, and nothing is saved until the owner chooses again. Fields wait while they are being saved, and the reason a change wasn't made stays in sight also when its card is gone. What an earlier run left for the owner stays under "Needs you", with the run it belongs to, once the next one has started. A request that was answered already isn't listed as waiting. Run status lists every wake-up that waits, with why and whose turn it waits for, and an uncertain one can be dismissed, also one of an earlier run, until the owner has done so. One that an earlier run sent and that isn't finished is listed too, since it holds later ones to its session. A session that a wake-up waits for and that is closed, hasn't loaded the task tools or couldn't be woken for 10 minutes is under "Needs you", with the control that opens its conversation, and the leader is called ready only while nothing holds its wake-up. A session whose client isn't given the tool that proposes a plan isn't offered or accepted as leader of a run that needs one, with the reason said, and a leader that loses the tool while the run is open is shown to the owner at once (`run-leader-tool`), as is any other reason its plan would be refused (`run-leader-refused`). A task offered to a session that can't take it is listed until it can (`worker-cannot-claim`). The card for sessions that wait on each other says what to do and opens each one's conversation, and accepting a late change of a task that was cancelled since says that it stays cancelled. A press acts only if its button means the same at the release as at the start, by mouse, touch or key. A control that shows a plan, a task or the leader elsewhere takes the focus there and puts it in sight at once, without any motion. Text of a plan that an agent wrote stays marked as an agent's however the owner rearranges the plan. While agent messaging is off, the page says before a run starts, and while one is open, that nothing is sent, and links to that setting. `?team-sample=<state>` shows invented data for screenshots, marked as made up, and sends nothing. With Team off the workbench looks as before, checked pixel for pixel with Edit policies open too; the only addition is the control that turns Team on, inside the closed Edit policies. See [The Team page](docs/team.md#the-team-page).
- **Team: Messages offers no "Send Again" for a wake-up.** The engine refuses to send its own messages again on
  request, so the button only led to an error. A wake-up that failed or is uncertain now says where it is handled:
  under "Needs you" on the project's Team page. Messages from sessions and from the owner keep the button.
- **Team: another session's changes are never taken for the worker's.** The project's rule could complete a task though
  another session had worked in the same folder during the worker's turn: when that session had moved on since, made no
  model call meanwhile, was in a turn from before an engine restart, or had its log read only later. One place now says
  who was at work beside a turn, by the turn records (`src/team-beside.ts`), both for the files that count as the
  worker's own and for the session a finding names. Only the files the worker's own calls named stay its own. What is
  known only after the completion is listed as a late change. What was known by then isn't, also after a restart. A
  turn that its session had left before the worker's began isn't work beside it, though its log never said that it
  ended. With Team off nothing changes, and the file changes shown for each turn are the same.
- **Team: a run's record is the run's alone, and stays whole.** A session that takes one of a run's tasks in another
  project isn't shown as in the run, nor are its turns. The designations that led a run are kept with it, so after 90
  days it no longer says that a leader who was removed still leads.
- **Team: a run's review limit ends with the run.** After the owner names another reviewer, a proposal takes new verdicts
  beyond the project's limit. That went on after Team was switched off or the run had ended, so a late change request
  could stop the owner's confirmation. A proposal still open then is now judged as any other task's, by all the verdicts
  it has.
- **Team: a clock that is set back no longer changes which report is the latest.** What sessions sent about a run's
  tasks, and which run began last, now go by their place in the ledger instead of their time. So a task's rubric keeps
  the last word on each criterion, the newest updates are the last ones sent, and the page shows the run started last.
  In the conversation, what the sessions sent stays in the order it was sent, and never comes before the plan.
- **Team: what the owner is told about a task is true, and what they are offered works.** A task that comes after a
  cancelled one, in its run or outside it, is now listed for the owner with what settles it: before, the run stood
  still and the page said that nothing waited. A confirmation the engine would refuse, because the task has no room
  for the evidence, is no longer offered. Delegating a task again is offered only when its part of the project was
  suspended and can take it, and the page says so when that part has to be restored first. A released task whose
  dependency was reopened is no longer listed as ready. A role isn't offered for a reviewer whose session is closed,
  accepting a late change of a reopened task no longer says that the task stays done, and work that waits for a task
  outside the run says so. The test that walks generated runs now also tries every action of the owner in each state:
  what is named is let through and everything else is refused, except for a written list with reasons.
- **Team: a message is an answer to a blocked worker only once its client has started on it.** A message from the owner or the leader used to count from the moment it was with the worker's client, and stopped counting if it failed later, which had to be put right afterwards in every place that had relied on it. Now a message that is only with the client is no answer: nobody is woken for it, a blocker reported again meanwhile didn't come back after an answer, and it doesn't begin the leader's allowance of two blockers anew. Once the client has started on it, it is an answer for good. The owner's reply from the app already worked this way, and now also takes its place in the order of what happened, and its time, when its client starts on it and not when it was handed over. The owner decided this on 25 December 2026. See [docs/adr/0007-team-coordination-loop.md](docs/adr/0007-team-coordination-loop.md).
- **Team: nothing is written with Team off, and the owner's answer survives a restart.** A message to a worker that
  had reported a blocker was still noted after Team was switched off or its run had ended. Now nothing of Team's is
  written then, and a test plays every ordinary act after a run to hold that. The owner's answer to a blocker was lost
  when the engine stopped right after the worker's client had it: the worker then owed nothing, and its task stood
  still. The answer now counts when its delivery is known, also after a restart, once. A reply from the app is recorded
  before it is handed over, and taken away again if its channel didn't take it. A pass or a board refresh while the
  reply is on its way no longer keeps a refused one standing, and with Team switched off in between it is left as recorded.
  A reply on its way counts for nothing until its delivery says that it arrived: it wakes nobody and uses no turn.
  That it arrived is the channel's word that the client started on it: one that waits or was only taken is still on its
  way. The id its channel gave it is kept in the ledger, so an engine that starts later asks the same channel, and what
  nobody can tell didn't arrive. A reply that stands never fails afterwards. A session's own report reads the channel's
  word first, so a blocker that comes back after the client started on the answer is the owner's without waiting for a pass.
- **Team: what came before what no longer depends on the computer's clock.** With the clock set back, a plan from
  before a request counted as new progress on it again and again. A leader that only read its tasks was woken six times
  for one plan, and nobody was told that it had stalled. Progress is now told by the order of the ledger's own records.
  The same goes for the owner's or the leader's answer to a blocker, which was lost when the clock was set back in
  between, and for two rounds of changes in a row on the board. A clock that is set back can only make a wait longer once.
  An engine that restarts after the clock was set back no longer takes an earlier turn for the one a wake-up started.
- **Team: a session's silence never leaves a task stuck.** With the clock set back in a session's turn, that turn
  could seem to end before the session was told what to do. Its task was then neither asked for again nor shown to the
  owner. Now half an hour without a sign of the session counts as the end of its turn: it is asked once more, and
  after that the owner is shown the task. The same goes for a plan the leader owes, a review, a blocker the leader
  was told of, and agents whose logs don't mark turns.
- **Team: what a session is woken for can be found in its tasks.** A leader was woken when another session left a task
  undone, but its `list_tasks` said the same before and after, so it couldn't tell which task or whose. The run's tasks
  now carry `needsAttention` for the leader: what stopped (an offer, the work, requested changes, a review, a blocker or
  the task itself), whose it is, and what the leader may do that the engine would let it do now. It is there until it is
  settled, also for a completed task with a late change. A worker that is asked again because somebody acted on its
  blocker finds who did (`blockerAnsweredBy`). Nobody else's answer changes, and with Team off none does. A leader whose
  identity is known only at routing level is shown no more than before, so it isn't woken for what it couldn't find: the
  Team page says that this leader can't be told and why, and it is told once its identity is confirmed.
- **Team: a folder is held until the turn that was woken is over.** A wake-up can wait between the decision to send it
  and its handoff. A short turn of the session's own in that time counted as the one the wake-up starts, so another
  session could be woken in the same folder while the first one worked. Now only a turn that began after the handoff
  counts, for wake-ups and for messages alike. A session at work of which no folder is known holds every folder, for 30
  minutes at most, and the wait names it.
- **Team: what nobody was told of is told.** A leader now hears of a stalled task also when the task was edited meanwhile,
  or when the session that stalled led the run at the time. A blocker that went with an uncertain wake-up is told again
  when it comes back after the owner dismissed that wake-up. No wake-up goes beside a leader's answer to a blocked
  worker, whichever came first, the blocker or the change request, and also when the answer waited for the worker's turn
  to end. A session whose client has it in a turn isn't listed as stalled while it works.
- **Team: a waiting wake-up says what holds it.** The hold is the first in the documented order also when nothing in the
  wake-up can be done yet, a busy folder names its session for every client, and a clock that was set back delays a
  wake-up by a minute, not by as much as it was set back.
- **Team: every way a turn begins is held against one table.** `docs/team.md` says what a pause, the turn limit, billing
  and a revoked access make of each: a wake-up, a session's message, one the owner sends again or approves, an answer
  that waited, and the owner's own. A test goes through all of them on the whole engine, with the change made before the
  delivery and right before its handoff. It found nothing to correct.
- **Team: what each agent call is compared with is held against one table.** `docs/team.md` says what a verdict, a
  review, an acceptance, a decline, a claim, a completion proposal, a release, a leader's offer and its withdrawal, and a
  plan name of what their caller read, and when each is refused because that changed before it arrived. A test goes
  through them by the agent API, sends each again under the same request id and under a new one, and has two sessions
  make the same call at once. It found nothing to correct. The same page now says that a run's record of turns and
  earlier sessions is read by the records' times, so a clock that was set back can leave some of them off the page.
- **CI runs the tests in four parts at once.** Team's rehearsal and folder tests run whole engines on real Git folders,
  and one runner needed more than 45 minutes for all the tests. The job `check` is green only when lint, types, the page's
  build and every part passed. `npm run check` is unchanged.
- **Everyday Grok Build setup.** `experiments/grok-acp/grok-setup.mjs` prepares Grok Build sessions for the owner's own Windows account: a sign-in folder and workspace apart from the ordinary Grok CLI's, the private sign-in, the model list, and a review in which the owner types a decision for each session type. It selects no release, trusts nothing and changes no billing setting. Each operation is recorded with the offline check it rests on and the words "Live run not checked in this review"; the supervised exchange is cited as history only. Offline checks now press Stop during a coding turn, at a waiting edit and at a waiting peer reply. `test/grok-setup.test.ts` rehearses it with an invented sign-in. The client is named once by its full path, which is the path checked, measured and started; a start that fails still clears the command's temporary folder. A rehearsal keeps its own unfinished-import marker and cannot remove the owner's. See [after the first exchange](experiments/grok-acp/after-first-exchange.md#everyday-setup-on-the-owners-account).
- A review helper for the first supervised Grok trial, `experiments/grok-acp/review-trial.mjs`, and the
  trial folder's start script as a template. The helper shows the sign-in's account without any token,
  runs the build's own measurement, asks the reviewer for each of the five decisions and imports them
  only after the reviewer types RECORD. It writes no verdict of its own. `experiments/grok-acp/cleanup-account.ps1` retires the trial account afterwards from an administrator window, in the order of the trial guide's cleanup checklist. It first matches the machine, SID, name, profile and exclusive trial use and changes nothing on a mismatch or a failed inspection. Then it disables the account, replaces the password with a random value that is never shown, ends that account's processes, waits for zero logon sessions, zero processes and an unloaded profile, removes the trial's sign-in file and marks the run closed. A reading that fails stays unknown and keeps the result incomplete: it is never taken as absent, zero or unloaded, and a process whose owner Windows will not tell is reported, not assumed to be someone else's. The closed mark counts only when this run wrote it and read the same contents back. `-CheckOnly` looks without changing anything. Its tests, `experiments/grok-acp/cleanup-account.test.ps1`, run in CI through `test/grok-trial-cleanup.test.ts`. `experiments/grok-acp/inspect-signin-file.ps1` is a read-only check for when the sign-in file could not be removed: it shows the file's owner, permissions, attributes and whether another program holds it open, and never its contents or size. Its tests check from the syntax tree that it only reads and prints.
- **MCP readiness at session startup.** The relay now tells the engine, unasked, how far its client's MCP startup
  got (started, initialized, tools listed, closed) and repeats it every 30 seconds. No agent is prompted and no
  tool is called. The engine ties a report to a session only through that agent's own identity check, so a
  connection shared by several Codex threads is tied to none until a thread calls a tool. For each session six
  separate answers are read when asked (supported, connected, advertised, session verified, authorized, observed
  working), each yes, no or unknown. Where a report and a call name different sessions, the identity check that
  succeeded last stands; presenting a grant is not a check. Evidence ends with a disconnect, a restart, a
  revocation or a changed tool list, which the client is told about (`tools/list_changed`). `list_sessions` shows a session its own readiness
  and shows a designated Leader the answers for the sessions it can see. **Settings → Messaging → Agent tools**
  shows every open session. It is evidence only: no grant is issued and no call depends on it.
  [MCP readiness](docs/mcp-readiness.md).
- **A per-agent startup summary in the Capability Registry.** The Registry gains one field, `toolStartup`: the
  furthest point any client of an agent reached lately in loading Connector's tools. It is written from the same
  relay reports, goes stale ten minutes after its last recorded confirmation and names no session. Installation facts, session
  readiness and authorization stay separate: the summary is evidence for no session and nothing that decides a
  call reads it. The Agent tools page shows it under "Recent startups by agent".

- **Muse Code, offline only** ([docs/muse.md](docs/muse.md)). A passive `muse-native` client adapter with signed-file checks
  and no version contract. An MSP wire client. A read-only history source and a scripted owner session behind the
  existing native session launcher with its own Provider Managed billing row, plus session-level peer delivery and one
  reviewed file edit. Everything runs against a scripted in-memory host. The engine registers none of it beyond the
  passive file check, and nothing installs, starts or signs in to Muse Code. A process launcher for the MSP host
  (allowlisted environment, private data folder, kill-on-close job, start timeout, fail-closed exit) runs only a test
  program and is not registered in the engine. Tests pin what Settings shows for a missing, present and qualified
  installation through the shared lifecycle. A [research note](docs/muse-identity.md) compares what Muse Code documents
  with the per-call attribution requirement and records what an account reader could read. Nothing is built from it.

- **Muse Code offline follow-up** ([docs/muse.md](docs/muse.md)). Still scripted only, and still not registered in the engine.
  - A Muse turn now ends at the prompt window the shared launcher passes, in place of a fixed 30 seconds. A window
    that is not a whole number of milliseconds above zero and at most ten minutes is refused before anything opens.
  - Host notifications are placed by an explicit list taken from the 1.5 reference. Six status and usage notices are
    ignored. Account, approval, permission, tool, plugin and session notices close the session with their own reason,
    and so does any name that is not listed. The owner and collaboration modes now also close on the host's approval
    notices, which were ignored before.
  - A Muse session is created only when the host's `account/read` reports the owner-stated account through a stored
    sign-in. A different, partial, malformed, refused or missing answer creates no session, and any later
    `account/changed` closes it. The answer is compared and not kept. A matching account opens nothing by itself.
  - A measurement of a Muse Code image for the process launcher: the signed file is verified and hashed without
    being executed, and the result stops being current when the file, its folder, the private home or the workspace
    changes. It expects no release, digest or version and grants nothing. No vendor-signed file has been measured:
    the tests accept only the test program, with the signer's name supplied by the test.
    The process launcher refuses a measurement made for another workspace.

- [Grok Build session selection](experiments/grok-acp/after-first-exchange.md), offline only. Separate reviews and desktop permissions for owner conversations, agent collaboration and coding. All three remain disabled in the product.

- **Choose a model for a new session.** New session has a **Model** list with what the installed Codex or
  Claude Code offers for your account. **Default** keeps today's behaviour. Reading the list runs no model
  turn. The engine refuses a model that dialog wasn't offered. For Codex, the choice is saved
  with the blank thread, so it still applies when a new Codex process opens it. Codex saves its approval and
  sandbox settings with the choice, so the dialog shows the actual ones first and refuses if they change.
  See [model selection](docs/model-selection.md).

- **Grok sign-in through Cursor.** Unified Grok 2.0.15 signs in through Cursor. The supervised Grok trial
  now accepts that login in its exact measured form, and checks the sign-in before using its single
  attempt. Only a confirmed personal account is accepted. That login ignores the configured retry limit,
  so Connector closes Grok at its first retry report. A dropped connection can still send the prompt
  twice. Earlier qualification reviews no longer apply.

- [Antigravity Desktop offline rehearsal](docs/antigravity-desktop.md) for owner replies, delivery confirmation and busy turns.
  Settings shows passive Windows image and staged-copy checks when the Desktop language server is found.
  Live sends remain disabled in every billing mode.

- **Native session duration.** Disabled follow-up launchers can use desktop owner settings for session
  and prompt deadlines. The one-shot Grok qualification keeps its fixed 60-second session and
  30-second prompt. Time limits do not cap charges. If a session closes during an authorization
  check, the first refresh shows the updated consent status.

- **Offline Grok Build follow-up.** The existing native adapter can exercise multiple owner turns,
  separately approved agent messaging and a supervised single-file edit with Run Plan reporting.
  The session closes on unapproved tool progress or a detected change to an unapproved edit target.
  Only the Windows test harness selects these modes. The installed Workbench trial still permits
  one exact prompt with no tools or peers.

- An optional desktop-only [Trusted Local offline rehearsal](experiments/grok-acp/offline-product.md) for unified Grok Build.
  Each engine run requires separate owner consent. Scripted exchanges support Stop and cleanup. Hosted calls,
  collaboration and recovery stay disabled. The AppContainer connection check remains available independently.

- **Settings → Capabilities** (Provider Capability Registry, phase 2; read-only). For each agent's signed-in account:
  the plan and paid-usage signal its own reader reports, how long ago each was read and where from, and "Needs a
  new read" once a fact is too old to count. The header's refresh asks the agents' existing readers to read
  again. Nothing on the page turns anything on.

- **Provider Capability Registry, phase 1: the store** (ledger schema 36; information only, no network, not yet
  shown anywhere). Append-only observations scoped by account, organization, connection, plan, route and harness
  version; a field table that says which kinds of source decide each field; five independent verification
  dimensions; reference snapshots with rollback that cannot restore an account's facts; immutable turn
  references. The engine records the agents it reads and the plan and account signal each quota reader reports.
  [Provider Capability Registry](docs/provider-capability-registry.md).

- **One interface component system.** `web/src/ui/` holds the shared buttons, icon buttons with tooltips,
  switches, checkboxes, segmented controls, choice lists, text, folder and number fields, settings rows and
  groups, cards, disclosures, notices, badges, status lists, confirmations and copy fields. `web/src/ui/tokens.css`
  holds the design tokens for type, spacing, control heights, radius, borders, focus, motion and elevation. New
  pages and providers compose these. [The guide](docs/ui-components.md) says which to use when and how to add one,
  and `test/ui-components.test.ts` keeps new code from adding parallel controls.
  `experiments/ui-components/capture.mjs` photographs every Settings page in light and dark, wide and narrow, for
  review. It uses synthetic data, signs in as the desktop app does and never saves anything. It also runs the
  keyboard and layout checks, and checks every page refresh, including one that fails. Merged in PR #196,
  2026-12-17.

- Added [local Grok recovery qualification](experiments/grok-acp/README.md#recovery-and-capabilities) across engine restarts with scripted messages, task offers and review checks. A recovered conversation gets a fresh address and remains ineligible to review its earlier work. Hosted turns and recovery remain disabled.

- **Create & Join Workstream** in a top-level session’s Details creates a workstream and saves the owner’s
  placement together. Replacing an explicit placement requires confirmation. Shared relay guidance suggests
  grouping at most once per distinct initiative using only existing context. See [owner controls](docs/workstream-suggestions.md#conversational-suggestions).

- **Suggest grouping** in the Workbench project inspector offers local, evidence-based Workstream names,
  historical session placements and separately confirmed checkout bindings. Owners can review and undo selected
  changes. Migration 31 stores the organization receipts. See [local suggestions](docs/workstream-suggestions.md).
- **A project's settings can be changed in the Workbench** (W6 of [the workstreams plan](docs/workbench-workstreams-and-board-transition.md)).
  The project inspector uses the existing task controls and routes.
  - Choosing **Off**, **Ask** or **Allow** first says which claims, proposals, requests, offers and roles would end. Nothing is
    changed until you confirm it, and a refused change stays on the page with the reason. For a claim request from before
    its task's last edit, the page says that Off closes it only if the task was in that project then.
  - Who may offer, what done needs and whose reviews count can be set there, and guidelines can be written there. Guidelines
    you typed and didn't save now outlast a visit to another view, on the planning board too, until you save or discard
    them or reload the page. They are still never saved over a newer version.
  - A Ready task can be offered from its inspector. Every task opens its board record, so earlier claims and their notes
    stay readable after it is done.
  - A project that only has guidelines is listed. With an older engine the page offers what that engine keeps and says
    what needs a restart. In a narrow window a refusal is shown inside the inspector, which used to cover it.

- **Tasks and operations can be handled in the Workbench** (W5 of [the workstreams plan](docs/workbench-workstreams-and-board-transition.md)).
  It uses the engine's existing routes and rules. The planning board keeps everything it had.
  - **New task**, **Edit…**, **Cancel task…** and **Reopen…** say what the change does to offers, claims and proposals
    before it is saved. **Import tasks…** takes a whole file. Both are there with no task on the board too.
  - When a task changed meanwhile, what you typed is kept and nothing is saved over it. You load the latest record and
    choose between the two values of each field changed on both sides. A lost answer is never sent again by itself.
    It settles only the very edit that was sent: what you typed since stays.
  - A new task can go straight into a workstream. If only that step fails, only that step is repeated. When the task or
    the shared grouping changed meanwhile, or a lost answer leaves open who added the task, nothing is placed until you
    have seen where the task is.
  - For another project folder, a form names both outcomes: only the engine knows whether it is the task's own project.
  - The task filter has **Cancelled**, and **Open** no longer counts cancelled tasks.
  - **Operations** waiting for your approval stand beside Task decisions with a count of their own, also with no task or
    when the tasks can't be read. Approving still needs the desktop app, and its hint now points to the Workbench.

- **Workstreams can be managed in the Workbench** (W4 of [the workstreams plan](docs/workbench-workstreams-and-board-transition.md)).
  It uses the engine's existing routes. These controls appear only with the shared grouping, and only change navigation.
  - **New workstream** makes an empty one, with or without a project, before there is any task. **Manage workstream** in
    the inspector renames, reorders, archives and restores it. Archived work stays readable, its decisions stay under
    Task decisions, and a restore keeps the same workstream and asks for another name when its own was taken.
  - **Checkouts** lists a workstream's checkouts, why any is inactive, and verified ones it could take. Bind, rebind and
    unbind are previewed first, with new matches apart from earlier ones, and a change made meanwhile needs a new preview.
    Earlier matches stay where they are until you move them in a step of their own.
  - **Display under** offers Automatic, Unassigned, each project's General and its workstreams, and says what decided the
    present place. Choosing one shows what it comes to, and **Save placement** saves it. What only the engine can verify
    is said to be so. **Move sessions…** moves several top sessions of General or of a workstream at once.
  - The main page opens the Workbench when there is a workstream, even with no task.

- **The Workbench shows the shared grouping, and imports a browser's own** (W3 of [the workstreams plan](docs/workbench-workstreams-and-board-transition.md)).
  Workstreams, placements and verified matches now come from the engine, the same in every window and paired browser.
  - A browser with a grouping of its own keeps showing it, read-only, until you choose **Import this browser's
    grouping** or **Use the shared grouping**. Nothing is sent or stored on load, and the browser's copy is never changed.
  - The import previews each workstream, milestone, conflict and skipped entry. Send a group to an existing
    workstream or a new name, leave anything out, or confirm a replacement entry by entry. Any choice, and any change in
    another window, needs a new preview. A lost answer is checked with the same request, so nothing is made twice.
  - **Save grouping** and **Display under** save to the engine. Type a new name to make a workstream. A name that is
    taken is refused, never matched. Empty, session-only and archived workstreams are listed.
  - When the shared grouping can't be read, the Workbench stays usable and its grouping is read-only. Only a browser
    that never used the shared grouping, with an engine that has none, still saves for itself, with a notice.
  - A task moved into a new workstream is never moved over a change made meanwhile in another window. The new workstream
    stays, the other change stands, and the page says so. An open task stays open when another window places it.
  - When the browser's storage can't be read, its grouping isn't previewed, imported or saved over, and the page says why.

- **Import of a browser's grouping, engine side** (W3 of [the workstreams plan](docs/workbench-workstreams-and-board-transition.md)).
  Ledger migration 30 follows 29 and starts with no receipts. Nothing is uploaded or imported on its own.
  - `POST /api/v1/workbench/workstreams` also takes `import`: `source`, the text a browser stored, and optional
    `decisions`. With `preview: true` it writes nothing and answers each label's and each entry's outcome and a
    `fingerprint`. The write names that fingerprint. It is applied whole, or refused as `stale` or `preview-changed`
    when the organization, a task's revision or a session changed since.
  - The browser and the engine read the source with the same function. Malformed, repeated and oversized input is
    refused or set aside with a reason. The browser's copy is never changed, and unreadable entries are never stored.
  - A label makes a new workstream, or goes to the one an earlier import recorded for it, even when renamed. A label
    that matches the name of an existing or archived workstream waits for the owner to choose a target, a distinct
    new name or nothing.
  - The owner's choices in the engine, choices cleared there and verified matches are kept unless the owner replaces
    that entry. So is a task that left its project and came back. An absent entry changes nothing. An empty session
    target means Unassigned.
  - Each import stores a receipt. The same request sent again, from any window, answers the recorded result and
    writes nothing, even after later renames and moves.
  - An import that only changes where a label goes takes an organization revision and notifies once, so a preview from
    before it is refused as `stale`. One that changes no workstream, placement or mapping takes none.

- **Checkout bindings and automatic session placement** (W2 of [the workstreams plan](docs/workbench-workstreams-and-board-transition.md)).
  Ledger migration 29 follows 28 and starts with nothing bound. Display only, with no page yet: authorization,
  messaging, billing, tasks and session records are unchanged.
  - `POST /api/v1/workbench/workstreams` also takes `bind` (a checkout's canonical root and an active workstream of the
    checkout's own Git project), `rebind` and `unbind`. Several checkouts can share a workstream. A checkout has one
    active binding. A binding keeps its id, and each bind or rebind is a new generation. With `preview: true` each
    writes nothing and answers the sessions concerned, in two lists: `affected` for those an unbind or a rebind
    leaves where their earlier matches put them, and `placed` for those a bind's or a rebind's new generation would
    place. No session already placed is ever moved by either.
  - A bind or a rebind is written only as the confirmation of its preview: it names the `fingerprint` the preview
    answered, a digest of the action, the revision, the workstream, the checkout's verified identity and the binding.
    The write compares it with those facts as it reads them itself. Without one it is refused as `invalid`. When the
    checkout was replaced, or anything else differs, it is refused as `preview-changed` and nothing is bound.
  - A checkout is verified from its folder, its `.git`, the linked worktree's `gitdir` and `commondir` in both
    directions, the engine's strict project placement and file-system identities. Anything missing, unreadable,
    ambiguous, nested or unsupported is refused.
  - The engine places a top-level session once, as it reads the agents' logs, when the session's recorded folder is
    verified in exactly a bound checkout and the session began no earlier than that checkout was made. The owner's
    own choice always comes first and is never rewritten. A match survives removal of the checkout, unbind, rebind,
    archive and restart. If a record read later shows the session began too early, the match is kept as history and
    no longer applies. Moving a matched session stays an explicit `place-sessions`.
  - The engine looks at every session once after a start, then at exactly the sessions whose records it has just
    read, named by key: a record that arrives late is looked at when it arrives, whatever times it carries.
  - A checkout made again at the same path is another checkout: its binding is suspended until the owner rebinds
    it. Where another checkout was bound or seen at the path before, a bind or a rebind places only sessions that
    began after the owner confirmed it, even if the checkout there is an older one moved in or one that came back.
    Earlier sessions stay for the owner to place.
  - Archiving a workstream suspends its bindings. Restoring verifies each again and leaves a missing, replaced or
    reassigned checkout inactive with the reason. A checkout bound elsewhere since counts as reassigned even when that
    later binding was archived or unbound.
  - The snapshot adds `bindings`, `matches` and `suggestions`. A suggestion is a verified, unbound checkout that a
    recent session works in. Only the owner binds it.

- **Workstream ledger and owner interface** (W1 of [the workstreams plan](docs/workbench-workstreams-and-board-transition.md)).
  The engine's ledger now keeps the owner's organization of the Workbench. Ledger migration 28 follows 27 and starts
  empty. The Workbench continues to use this device's grouping. Nothing is imported.
  - Owner-only `GET` and `POST /api/v1/workbench/workstreams`, for the desktop app and paired browsers. `GET` answers
    a `workstreams/1` snapshot at one revision. `POST` takes `create`, `rename`, `reorder`, `archive`, `restore`,
    `place-tasks` and `place-sessions`, each with the `expectedRevision` the page was looking at.
  - A workstream has a stable UUID, a project (or none), a name and a position, and may be empty. Active names are
    unique in a project. Archiving keeps its position, tasks and sessions. Restoring uses the saved position or the
    nearest free one, and asks for another name when its own is taken.
  - A project (or work with no project) holds at most 500 active workstreams. The limit is per project and counts
    active workstreams only. Archived workstreams and other projects never count. Creating or restoring into a full project
    is refused with `409` and code `limit`, and archiving one makes room.
  - A task is placed by its exact key (project, id, creation time), with an optional milestone, only in a workstream
    of its own project. Several top-level sessions move at once to a workstream, a project's General group or
    Unassigned. Automatic clears the choice. Subordinate, unknown and not yet classified sessions are refused.
  - A session is named by its exact key. A session the ledger doesn't list counts only when its own integration lists
    it once with the same integration, key and session id, and never when the session hierarchy reports it
    subordinate or can't place it. Ids and keys that aren't well-formed Unicode are refused.
  - A stale write returns `409` and the current snapshot. A batch is applied whole
    or not at all. Pages are told of a change after it commits.
  - Each task in `place-tasks` also carries a required `expectedTaskRevision`: the task's current revision on the
    board, a positive integer. It is required to place a task and to clear it. A missing or malformed one returns
    `400`. Any other revision than the task's current one returns `409` with code `task-changed`, and nothing in the
    batch is written. Editing a task doesn't change the snapshot revision, so this is what stops a request prepared
    before a task moved to another project and back from placing it. Reload the board and send again. The task's
    key (project, id, creation time) is unchanged, and the revision is not part of it.
  - Placements are appended, never rewritten. A task edited to another project and back is not shown where it once
    was. A real project id must be exactly one the engine places folders in now.
  - Display only. Task records, sessions, authorization, messaging, billing, offers, roles, the agent API and tools
    are unchanged. Worktree bindings, automatic matches, browser import and the Workbench pages come later.

- **Project first contact** (#150) adds optional project consent, per-pair Ask again and grouped pending messages. Ledger migration 27 starts with no project consents. Existing pair approvals remain in effect.
  Only a live first hold announces a contact. Reloading or reconnecting restores outstanding decisions silently, including contacts opened while disconnected.
  Clients must send the current held message’s `decisionKey` on both approve and decline. Refresh the held list after a 409.

- **Workspace session archiving.** Archive a session from its sidebar row or conversation header and restore it from Archived sessions. The choice stays on this device and preserves conversation history, subagents and task links. Sessions already hidden in All sessions, including individually hidden subagents, now appear in Archived sessions and leave the Active list. Archiving does not stop running agents. Unassigned counts now align with the other sidebar badges.

- **Task workspace** brings the planning board, independent reviews, native session trees and run plans together.
  The workspace opens by default when the board has tasks. Empty boards keep the session view.
  Group tasks into workstreams and milestones on this device. Use the existing board controls for decisions.
  The owner board option `?context=workbench` adds `TaskContext` with review history and the confirmed report
  while the task stays Done. Session `executionUntil` expires activity indicators using registry observations or
  recent writes to an open turn. Agent permissions and storage are unchanged.
  The inspector separates held offers, reservations and ended offers. Historical findings and progress reports
  use saved criteria from their own revisions when available. Pending proposals can still be declined while
  the engine reports unmet confirmation requirements.

- **Independent reviews of completion proposals** (Shared Working State, increment 3, milestone 5 of
  [the approved design](docs/working-state-teams.md), built to [its specification](docs/working-state-teams-specs.md)).
  A session the owner designated to review gives a verdict on another session's completion proposal: approved or
  changes requested, with findings. A review advises the owner. It closes nothing and completes nothing: only the
  owner's confirmation sets a task done.
  - The new `review_task` tool takes a review of a pending proposal, then gives its verdict in a second call. A
    verdict is final. Findings are bounded (20 of up to 500 characters, 8 KiB in all), and an approved verdict with a
    blocking finding is refused.
  - A reviewer never held the task, in any state of its claim, and neither owns nor works for a session that did. If
    the session hierarchy can't tell now, the review is refused. A project's new setting can also require a session of
    another integration. The session that offered a task may review it, under the same conditions.
  - One reviewer at a time has a proposal. A review ends without a verdict when its proposal stops waiting, its claim
    or its designation ends, its reviewer's access is revoked, or 24 hours pass. Storage enforces each.
  - A verdict keeps the identity level it was given at. By default only a verdict given with corroborated identity
    counts; a routing-level review is shown as advice. The owner can set a project to count routing-level reviews,
    recorded as a policy decision. A proposal takes three counting verdicts and, separately, three advisory ones.
  - A new acceptance policy for a project, `owner-after-review`: the owner's confirmation also needs the agent's
    completion report and, as the latest counting verdict, an approval from a reviewer whose access still holds and
    who is still separate enough. The owner can always decline, and can still set a task done directly. The default
    policy is unchanged: reviews are shown and decide nothing.
  - The board shows each review on its proposal with the reviewer, the identity level, whether it counts, and whether
    the reviewer is of the same integration as a holder or another. It says what a confirmation still needs, and flags
    a card when two proposals in a row ended with changes requested.
  - In `list_tasks` a holder sees what reviewers said on its own proposal, not who said it. A reviewer sees the
    proposal, evidence and report of a task it could review, and never who holds it.
  - The owner's pages can read the reviews of a task, or those a session took, from one read-only route.
  - Ledger migration 25, which rebuilds the project settings table with every project's settings kept.
  - Independently reviewed, and [accepted at run time](experiments/teams-acceptance/README.md) with milestone 4 on
    12 December, by a second acceptance script. The board page was then
    [seen in a browser](experiments/teams-acceptance/ui-m4-m5/README.md) on seeded data with no agent running:
    nothing failed, and nine observations are recorded for the planned redesign.
- **Task offers, reservations and structured blockers** (Shared Working State, increment 3, milestone 4 of
  [the approved design](docs/working-state-teams.md), built to [its specification](docs/working-state-teams-specs.md)).
  An offer reserves a Ready task for one session for a fixed time, 24 hours by default: only that session can claim
  it. Nothing is sent to the session and no turn is started; it sees the offer when it next calls `list_tasks`.
  - The owner offers a task from its card on the planning board, and withdraws any open offer there.
  - A project's new setting says who else may offer: only the owner (the default), or also a session whose role
    grants offering. Such a session offers with the new `assign_task` tool, which needs a corroborated identity on
    every call, and withdraws its own offers with it.
  - A designated session can offer only to a session it could message now: messaging's own rules decide, read from
    the same records. Every session it can't reach gets one identical refusal. Where first-contact approval is on and
    the owner hasn't approved the pair, the offer is held for the owner, reserves nothing, and is invisible to the
    session it names until the owner lets it through. Letting an offer through approves no messages.
  - Offering approves nothing. The offered session accepts with `claim_task` and declines with `release_task`, and
    its claim still follows the project's Ask or Allow setting: under Ask it waits for the owner as any claim does.
  - Limits under one designation: ten pending offers and three held ones, both settings.
  - An offer ends when it is accepted, declined, withdrawn or expires; when the task is edited or claimed; when the
    project is turned Off; when offers return to the owner alone; when the designation it was made under ends; and
    when the offered session's access is revoked or it is no longer working in the project. A claim request bound to
    an offer closes with it. Storage enforces these, so no code path can skip them.
  - With `report_progress`, an agent that reports itself blocked may name the task it waits on (`blockedOn`). The
    board shows the link on both cards. It is the agent's report: it changes no dependency, readiness or status.
  - Every policy decision now records each setting it changed, with its old and new value.
  - A call refused before its tool runs because the caller's identity isn't established well enough is now recorded,
    charged against the caller's write rate and replayed for its request id, like every other refused write.
  - Ledger migration 24. Independently reviewed, and [accepted at run time](experiments/teams-acceptance/README.md)
    with milestone 5 on 12 December.
- **Structured progress and completion reports** (Shared Working State, increment 3, milestone 3 of
  [the approved design](docs/working-state-teams.md); independently reviewed, and [accepted at run time](experiments/teams-acceptance/README.md) on 12 December). With `report_progress`, an agent may attach a structured report
  (`report/1`) to a note or to a completion proposal, and the planning board shows it on the task's card, marked
  as agent-reported.
  - A progress report has a summary, the acceptance criteria touched (each in progress or met) and a next step.
  - A completion report covers every acceptance criterion exactly once, as met or not applicable. A met criterion
    points at links in the proposal's own evidence list; a criterion that isn't applicable needs a reason. There is
    no value for an unmet criterion: the agent reports progress instead. It may list what the agent ran to verify
    the work, each passed, failed or not run, and the work's limitations.
  - A report names the task revision it was written against and a criterion by its position in that revision's
    acceptance list, never by its text. A report against a revision the task has moved on from is refused.
  - Reports are what the agent says. Nothing in one is recorded as verified, and nothing reads one to decide
    anything: the owner's confirmation still completes a task.
  - Increment 2's rules still decide the write. A refused report writes nothing: no note, no proposal, no progress
    change. A call without a report is bound to its request id exactly as before.
  - Bounded: 8 KiB for a whole report, with limits on every text, counted in characters as a person reads them.
    Stored unchanged with its note or proposal (migration 22).
  - A call's request id is bound to its arguments however deeply they nest. Arguments nested thousands of levels
    deep used to overflow before the call could be refused and recorded; now such a call gets the answer its
    operation gives, recorded and charged like any other. Every call that worked before keeps its identity, so a
    retry across the upgrade still replays.
  - A stored report that no write of this version could have stored is shown as no report: the card and the board
    still load, and the owner can still decide the proposal. A page newer than the running engine shows no
    report and is otherwise unchanged.
  - When two acceptance criteria have the same text, the card names each by its position.
- **Guidelines: the owner's advice to a project's agents, kept apart from policy** (Shared Working State, increment
  3, milestone 2 of [the approved design](docs/working-state-teams.md); independently reviewed, and [accepted at run time](experiments/teams-acceptance/README.md) on 12 December). On the planning board the owner writes guidelines for a
  project, up to 4,000 characters, and agents read them with a new tool, `get_guidelines`.
  - Guidelines change nothing Agent Connector decides. No authorization code reads them. A test runs claims,
    requests, reports, the owner's decisions and designations with guidelines absent, saved, changed mid-way and
    written to look like settings, and requires identical outcomes and stored rows. Another test checks that the
    deciding modules have no static import of the guidelines module and name none of its tables.
  - Each save is a new numbered version. A number is never reused and a version's text never changes. A save names
    the version the owner was looking at, so one edit can't silently replace another.
  - `get_guidelines` returns only the caller's own project's current text, as data, under the checks of any read:
    current access and current placement. A caller with no project, or whose access is revoked, gets an empty answer.
    `list_tasks` shows the current version number, so an agent can tell when the text changed.
  - Each version records when it was first and last served to an agent. Nothing records that an agent read or
    followed it, and nothing is kept per session.
  - A project keeps its editor on the board while it has guidelines or an unsaved draft, even with no task left in
    it. While a save is pending the text can't be edited, so nothing typed meanwhile is lost; a refused save keeps
    the owner's text.
  - Off stops agents' writes, not reads: a session placed in a project that is Off still reads its guidelines, as
    it still lists its tasks. Who is served follows access and placement.
  - The times a version was served are recorded to the minute, and the board says so.
  - If the page is newer than the running Agent Connector, one line says to restart it in place of the editors.
  - A stored version that isn't in the form this version writes is never served, and the board marks it unreadable.
  - A project's current version is never removed. Earlier ones go 90 days after they were replaced (migration 21).

- **Designations: the owner gives a session a role in a project** (Shared Working State, increment 3, milestone 1 of
  [the approved design](docs/working-state-teams.md); independently reviewed, and [accepted at run time](experiments/teams-acceptance/README.md) on 12 December). On the planning board the owner designates one session in one project as **Leader** or
  **Reviewer**, and removes a designation. Nothing uses a designation yet: offers and reviews are later milestones.
  - A designation is a stored set of working-state actions for that one session. It grants no access to files,
    memory, messaging, tools or other agents, and claiming, reporting and releasing work the same with or without one.
  - It never passes to another session: not to a new session of the same agent, and not to one that session starts.
  - A project has at most one leader. Designating another ends the first in the same step. The rule is about the
    authority, not the name: whatever a role is called, a project has one holder of an action a role holds
    exclusively.
  - Ended is final. Removing it, revoking the session's or its integration's access, or setting the project to Off
    ends it, and restoring access or turning the project back on revives nothing: the owner designates again.
  - Each action needs a level of identity trust, not a named agent: offering needs an identity the engine confirmed
    itself; reviewing doesn't. The board says when a designated session can't act yet and what it needs.
  - `list_tasks` shows a session its own designations in its current project, each with its id and whether its
    actions are usable now, and records, to the minute, when the session last listed its tasks.
  - The session picker offers the sessions the engine itself places in the project now, so a session in a linked
    worktree is offered and one in a nested project is not. The owner can also pick any other session the
    workbench knows, or type a session key: Agent Connector checks the session when the role is given, and nothing
    changes if the check fails.
  - Roles and actions are registries (`src/working-roles.ts`). Each role is recorded once in storage and can't be
    redefined: a changed role needs a new id, and the engine won't start on a mismatch. Storage refuses, whatever
    code runs: a designation that grants anything but what its recorded role does, a second live holder of an
    exclusive action under any role, a changed or revived designation, and a reused id, even after the designation
    is deleted. A revocation, or a project becoming Off, ends the designations it covers inside its own statement,
    however it is written. A revocation records what was already due first, then the claims and requests it ends,
    then the designations, in one trigger (migration 20).
  - The Off setting's explanation on the board says that Off also ends the project's roles for good.
  - If the page is newer than the running Agent Connector, the roles panel stays out, with a line saying to restart;
    the rest of the board works as before.

- **R1 measurement components, not yet run.** The pure parts of the R1 runner, in `experiments/delivery-experiment/`:
  - the delivery-outcome classifier, which classifies a receiver from content-free delivery records alone;
  - the citation masker, with seeded shuffling. It parses each answer as Markdown to tell prose from code and links,
    using three packages added as development dependencies only;
  - task records with the missing-data, fault and rerun-once rules;
  - targets T1 to T5 and the declared outcome rules, with the thresholds fixed from the frozen text;
  - the T5 probe manifest, including the grant-expiry probe's isolation evidence and the per-harness snapshot decision;
  - the receiver inventory, taken from the runner's own registries, that a snapshot decision's evidence must cover;
  - one complete, sealed preflight, and an owner execution-authorization gate. The gate reserves each use atomically,
    and consumes each task or probe run once, inside the authorization's window. The production gate takes its
    locations and clock from fixed sources. Only it can make a production gate, and it refuses everything. The owner's
    approval on the planning board will take its place.

  Nothing here launches a session. The runner that would isn't included, and isn't independently approved. These
  parts are independently reviewed.
  [R1 measurement](experiments/delivery-experiment/README.md)

- Experiment R1's protocol, version 3, was approved by the owner and frozen on 11 December 2026. It adds a grant-expiry
  probe beside revocation. It lets the snapshot probes be marked not applicable only on recorded evidence that the
  surface is absent. Version 2 and every threshold and outcome rule are unchanged.
  [Protocol, version 3](docs/delivery-experiment-protocol-v3.md)

- **Settings → Usage & Billing.** Desktop owners can set global defaults and provider overrides. Subscription Only is on by default. Strict Budget requires a guaranteed ceiling. Monitored Budget requires risk acceptance and can overspend. The engine reserves funds, monitors usage, requests cancellation and reconciles final receipts for compatible adapters. No shipped paid adapter qualifies for either budget. Provider Managed requires separate desktop owner consent for each supported provider. Codex and Claude Code queues can then incur charges without Connector spending controls. Hosted Grok remains disabled. Existing ledgers require a desktop upgrade decision before native delivery changes. [Upgrade and configuration](docs/subscription-only.md)
- **Managed Grok Build: session management and offline qualification.** Opt-in, Windows
  only. It runs the pinned Grok Build 2.0.15 over native ACP with a dedicated signed-in profile, and uses the same
  integration registry, first-contact approval, journal, plans and Stop as every other agent. PRs #113, #115 and #116 originally shipped on the development
  branch with a supervised workflow. This revision disables hosted prompts and replies, including the supervised
  file and switch. The pinned client's usage fields cannot establish subscription-only execution. Discovery,
  session management and offline scripted testing remain available. [Managed Grok Build](experiments/grok-acp/README.md)
- **Open, reuse and close a managed session from Settings → Agents.** The engine lists the kinds of session it can
  start (today: Grok Build). The owner enters a workspace and opens one. Opening it again returns the same session.
  A session that ended (its process exited, its turn failed) is cleared away by the next open, so no engine restart
  is needed, and **Close session** ends it and its process tree. A launcher is something an integration registers
  (`src/session-launcher.ts`); the server route and the Settings card name no agent. Opening from Settings and
  the next item come from PR #118, carried onto current `main`.
  [Grok Build in Workbench](README.md#grok-build-in-workbench)
- **Review limits in Settings → Agents.** Desktop owners can set model turns, working time, approval waits and total time for managed Grok. The session can remember a specific file read when Grok requests approval. The workbench shows reported token and model call totals. [Qualification and limits](experiments/grok-acp/README.md#review-limits-and-qualification-on-december-12)
- **A reply waits for a managed session that is in a turn.** A managed Grok session takes one prompt at a time. It
  can now ask another agent for a reply from inside its turn, and the answer waits in the journal and is delivered
  when the turn ends, with current permissions checked again. A message that isn't a reply to it is still refused
  while it is busy, with the reason. An integration declares this with `Delivery.deferReply`.
- **Grok CLI: a session opened before the installation is told to open a new one.** Grok loads its tool servers
  when a session starts, so a session that was already open when Agent Connector was installed can't reach the
  tools. The installer records when it first wrote its entry, the workbench shows "Open a new session to use Agent
  Connector" under such a session, and `install` prints the same. This was the unmet release criterion of the
  sender phase. Installations made before this have no recorded time and show nothing.
  [Grok CLI integration](docs/grok-cli-integration.md#7-acceptance-criteria)

- **Operations only the owner can start.** A program can ask the engine to authorize an operation, and the request waits
  on the planning board. The engine decides what can be asked, shows it in its own words, and keeps every request and
  step in the ledger. An approval covers exactly what was shown, ends by itself, can be revoked, and lets each step run
  once. Only the desktop app can approve; a browser can decline or revoke. No agent tool can touch any of it. The first
  two operations are Experiment R1's formal run and its rehearsal; nothing uses them yet. It separates
  credentials, and doesn't stop a program running as the same Windows user. Independently reviewed. The engine, its
  routes and the board are [accepted at runtime](experiments/operation-acceptance/README.md), with no agent session or
  model run; the check with the real runner isn't done. Database migration 19.
  [Design and limits](docs/operation-authorization.md)

- **Task claiming and progress for agents** (Shared Working State, increment 2; independently reviewed, and
  [accepted at runtime](experiments/claiming-acceptance/README.md) with real Claude Code and Codex sessions). Agents get `list_tasks`, `claim_task`, `report_progress` and
  `release_task` for tasks in their own project, under a per-project Off (default), Ask or Allow setting the owner
  chooses on the planning board, where the owner also approves requests, revokes claims and confirms completion.
  The owner's three decisions are enforced in the decision's own transaction: turning a project Off ends its live
  claims, a task has at most one holder, and claims Allow authorized end when the project leaves Allow. Storage
  refuses a second active claim on a task and any change to an ended claim, so a former holder's late write is
  refused and an ended claim never reactivates. Revoking a session's access ends its claims in the same
  transaction, and every decision first settles lapses and expiries that are due. Every decision is recorded with
  its real actor, refusals included; notes and events are append-only. The board keeps earlier claims with their
  notes, and confirmed evidence names the agent that reported it.
  Task records move to `task/2`, which adds an owner-set `project`; `task/1` records read as having none.
  Database migration 18. [Claiming and progress](docs/working-state-claiming.md)

- **Runtime acceptance for context delivery, on generated data.** A check runs real Claude Code and Codex sessions
  in a private engine against generated records. It confirms that each harness receives the packet, reads by
  reference and cites correctly, that byte accounting matches what the harness received, and that unshared records
  stay out. It also confirms that revoking or expiring a grant stops every later read. Only this check may send a
  context packet to the owner's subscriptions.
  [Retrieval and citations](docs/retrieval-and-citations.md#runtime-acceptance)

- **Claude 2.1.346 qualified** for reads, observations and the pilot, from the compatibility qualifier and a genuine
  pilot smoke. The installed Claude Code had updated itself to this build.

- **Context selectors, on generated data.** A context packet's ranking now comes from a registered selector named in
  the task's grant: the existing substring ranking, or `fts5-bm25-v1`, which ranks the unit's visible records with
  SQLite's full-text bm25 in a private index built for each selection, and quotes the passage with the most query terms
  when a record doesn't fit. A selection run compares them for R1 on an independently written fixture.
  [Retrieval and citations](docs/retrieval-and-citations.md#5-retrieval-a-selector-registry)

- **Context pushed to Codex, on generated data.** For a Codex task, the engine now releases the context packet after
  the task's grant is live and sends it in the first turn, framed as evidence rather than instructions and kept apart
  from the owner's prompt. The packet's budget covers the frame. The agent then reads further only through the
  packet's references. This gives Codex the same delivery as Claude for the R1 experiment; it runs only against the
  generated loopback model. [Retrieval and citations](docs/retrieval-and-citations.md#4-codex-delivery-a-genuine-push)

- **Citation references, on generated data.** Each context packet entry now carries a reference such as
  `ctx-<unit>.2`, which names the task unit and the entry's position. A new `memory_read_reference` tool reads the full
  source behind a reference from the unit's own delivered packet, and nothing else, while the source is still
  available. Which sources a packet released is recorded at release, and an owner-side check counts an answer's
  citations without storing its text. This is R1's surface for Claude, a new generated-only profile; the qualified
  read and observe profiles are unchanged. [Retrieval and citations](docs/retrieval-and-citations.md)

- **Context delivery after authorization, on generated data.** A task unit can receive one context packet through the new `memory_context` tool, only after its grant is live. The packet is selected from a query fixed at launch, with exact source handles, within a byte budget. It is released through the existing read checks, rechecked in the same transaction as its one debit, and recorded by delivery stage without content. It is offered only in private engines on generated data, never on a real-data profile. [Post-admission delivery](docs/post-admission-delivery.md)

- Experiment R1, the memory-delivery experiment, has a protocol, version 2, approved by the owner and frozen. It closes decision rules an independent review found open in the owner-approved version 1, before anything ran. Its six approved cases and their answer key stay sealed outside the repository, identified by digest. It runs only after the delivery, retrieval, citation and measurement work is reviewed. [R1 protocol](docs/delivery-experiment-protocol.md)

- **Planning board.** The first piece of Shared Working State: task records the owner keeps, with objective, acceptance criteria, assignee, dependencies, status and completion evidence, and a read-only board in the workbench. Tasks are imported from a `tasks/1` file. A task record describes work and never authorizes it, and no agent reads or changes records yet. [Shared Working State](docs/working-state.md)

- The owner approved a revised direction after the Stage 8A pilot. Relevant memory will be delivered automatically after authorization, using deterministic retrieval and reliable citations. Stage 9's Shared Working State, starting with task records and a read-only planning board, will come forward and won't depend on any memory experiment. [Memory delivery](docs/memory-delivery-recommendation.md)

- The Stage 8A acceptance pilot has been run and scored. The memory candidate did not pass its effectiveness targets, and the owner accepted that negative result. It passed three of four cases on the recorded readings, and two or three with the unresolved items. It was slower than the faster correct baseline in every measurable case. The one-page handoff was at least as accurate in aggregate. [Pilot results](docs/stage-8a-pilot-results.md)

- The pilot's scorer export can count an owner-declared failed condition C preparation as a failure of condition C, scoring that answer as no answer. [Pilot runner](docs/stage-8a-pilot-runner.md)

- The pilot runner records each memory search, read and proposal by shape only, and has an unscored `--diagnose-prepare` mode for one condition C preparation. Claude 2.1.345 is qualified for the pilot. [Pilot runner](docs/stage-8a-pilot-runner.md)

- The frozen Stage 8A acceptance pilot has a runner, in `experiments/handoff-pilot/`. Its private engine serves read-only case-file tools from each verified archive to that case's own tasks. Both harnesses gain pilot profiles that name the recipient and every tool. Genuine pilot launches need the registry's new `pilot` capability, and the genuine smoke that qualifies it ran for Claude 2.1.341. The runner rehearses all four cases with scripted models, masks and shuffles answers for the blind scorer, and the frozen scope, deletion and authority probes pass. [Pilot runner](docs/stage-8a-pilot-runner.md)

- Grok CLI can list eligible sessions and send one-way messages through its opt-in HTTPS relay. Reply-required sends are refused before they use the message allowance.
- Added opt-in task-scoped Claude reads to the normal Windows workbench. The owner chooses the project collection and authorizes each task. Standard startup keeps memory reads disabled. [Workbench rollout](experiments/claude-qualification/subscription-profile.md#normal-workbench)
- Added synthetic checks for a subscription-compatible Claude read launch and for relay retries after owner withdrawal. [Subscription qualification](experiments/claude-qualification/subscription-profile.md)
- Staged a default-off Claude read pilot with owner-selected collections, time-limited task grants, durable shared budgets and immediate withdrawal. The workbench and private relay can be exercised against disposable data. [Native qualification results](experiments/claude-qualification/rollout-profile.md)
- Added synthetic task-scoped proposals for a bounded observation on an eligible evidence revision. A proposal records its author unit and source audience, uses shared limits and records a candidate without changing verification or governance state. [Native Claude trial](experiments/claude-qualification/native-task-reads.md)
  - The generated working-session trial can persist the candidate and audit in SQLite and verify both after reopening the ledger. [Durable proposal evidence](docs/stage-8a-structured-proposal.md#durable-candidate-in-a-working-session)
- Approved [one project grant per task session](docs/adr/0004-task-scoped-project-knowledge.md) for synthetic qualification. A [native Claude trial](experiments/claude-qualification/native-task-reads.md) searches an in-memory collection and retrieves exact revisions in both project directories. Synthetic reads share unit and project limits. Real project knowledge remains owner-only.
- Owners can search current excerpts in the enrolled project and inspect a result's source, revision, observation time and SHA-256 digest in Knowledge settings.
- Claude tasks can file unverified observations, which are exact span references to shared evidence. The owner opts in per task, reviews them under **Agent observations** in Knowledge settings and can dismiss them. Only the generated-data harness enables this. The workbench deployment stays read-only (merged in PR #101, 2026-12-10). [Observation candidates](docs/stage-8a-observation-candidates.md)
- Claude CLI updates no longer need an owner decision when they're compatible. Qualified builds are registered by SHA-256 digest, and profiles name the qualified native surface, so owner trust and the deployment marker survive a compatible update. `compat-qualify.mjs` runs every generated and subscription check against a candidate in a disposable copy and registers it only if all pass. Changes to capabilities, permissions or recipients still escalate. Each registered build records the profiles it was qualified for, and native init must name the exact build that was hashed. Recording needs every subscription arm and a clean revision. Claude CLI 2.1.341 is qualified for reads and observations, which restores the read deployment; 2.1.337 stays read-only. The one-shot approved project read stays bound to 2.1.337, the build it was approved for (merged in PR #102, 2026-12-10). [Compatibility qualification](docs/claude-compatibility.md)
- The workbench deployment can offer unverified observations on the Agent Connector project's shared Task evidence collection, as approved by the owner on 10 December. A deployment marker naming the new observe profile enables them, and the owner still opts in per task. Native qualification on that profile passed with the dedicated subscription (merged in PR #102, 2026-12-10). [Real-data rollout](docs/stage-8a-observation-candidates.md#real-data-rollout)
- Codex can serve task-scoped project memory through a Connector-launched app-server, the owner's chosen option. The engine owns the server's private pipes, gives it a disposable home and one ephemeral thread, and declares the shared memory operations as dynamic tools. Each call must name that thread and turn. Grants, limits, debits and audit are the same as Claude's, and the memory operations are now defined once for both harnesses. The generated qualification passed with `codex-cli 0.174.0-alpha.17`. A genuine recipient runs on the owner's ChatGPT plan through a dedicated sign-in. A preflight requires ordinary included usage, so tasks never draw on credits. `memory_get_source` also returns the unverified observations on the exact revision. The D4 handoff passed with genuine models on generated records: a Claude task filed an observation, and a Codex task on the owner's ChatGPT plan retrieved it with its source. Drawing on purchased Codex credits needs the owner's approval per run (merged in PR #104, 2026-12-10). [Codex app-server adapter](docs/stage-8a-codex-app-server.md)
- **`publish_plan`.** Claude Code, Codex and Grok CLI sessions can show their checklist in the Plan panel through the Agent Connector relay. Interactive Claude Code sessions have no native planning tool to read. The engine keeps each plan as `plan/1` (migration 14), with limits per session, and places it in the run that was going when it arrived. Only the owner sees it. The relay now passes the engine's one-line tool guidance on as MCP server instructions, so agents learn about the tool without loading it first. The owner approved publishing at routing trust and the default guidance. Merged in PR #103, 2026-12-10. [Run Plan in ordinary work](docs/run-plan.md)
- `experiments/run-plan-survey/survey.ts` counts what the Plan panel would show for the owner's recent Claude Code and Codex sessions. It prints numbers only.

### Changed

- **Team: a coordinator is appointed together with what it may decide.** One window asks for the session, its objective, its workstreams, each thing it may do, for how many hours and how many acts. Nothing is ticked at first. Both are saved as one decision: if either is refused, nobody is appointed. A coordinator that only reads and reports can still be appointed, also in a browser, where an authority can't be written.
- Team: the overview always has a Coordinator section. In a project that runs one run at a time it says why nobody can coordinate yet and has **Enable independent workstreams**, which was at the bottom of the panel. In a workstream it names who coordinates.
- **A Settings review of Antigravity or Muse lasts just under 30 days instead of seven,** like one made with the command-line setup tools. A current review keeps its end date. A changed client, account, folder or setting still ends any review at once.
- Team: while a session waits on tests, a build or something else in its own folder, the engine offers it no further task of the plan until that wait is due.
- Team autonomy: a listed standby is passed over when it misses a requirement of leading or when its client hasn't reported the current tool list, and the policy view says so (in development, off without a policy).
- The toolbar and notification dock show Cursor (Grok Build) in place of inactive Grok CLI and Grok Bot readings. Open Usage → Allowances → Other Grok accounts for those readings. Imported conversations and usage keep their original source.

- **Settings search.** Ctrl K finds controls, integration setup, spending rules and reports by public labels. Arrow keys move between results and Enter opens the first match from the search field. Plan limits distinguishes reported allowance from the waiting strip preference.

- Settings keeps Add integration in the header, separates shortcuts from setup and opens details in a side drawer. Management rows, API previews, refresh controls and Usage charts share the same interaction and spacing rules.
- **Settings** groups Appearance, Conversations and Waiting strip under Preferences. Browse all searches the directory locally. Back returns to the previous section, and paired browser sign-out has its own page under Browser access.

- **Workbench Inspector v4** uses Design System v2 for workstream navigation, task decisions, reviews and session details. Decisions precede editing, duplicate sessions keep their identifying cues, and full paths and review IDs can be expanded and copied.

- Settings → Agents now groups each integration’s status, setup, recorded usage and advanced controls in one pane. Model and session choices retain their reviewed installation and account. The usage view separates recorded charges from missing or pending figures. See [Agent settings](docs/agent-settings.md).

- The Task workspace reads offers, claim notes and review history in groups after settling due work. Large boards need fewer database queries per refresh.
- When old designations reach their retention limit, housekeeping checks run history once for all former leaders.
- Team runs now read recorded role actions directly from the role registry, removing a circular dependency on task claims.

- **CI runs the tests in eight parts at once**, where it ran them in four. A run takes as long as its slowest part, and with four the slowest took 13 to 17 minutes. Node gives each test file to exactly one part by its place in the list of files, so every test still runs once. The job `check` is green only when every part passed, as before, and `npm run check` is unchanged. A part still takes as long as its slowest file, and two files set that: `test/team-baselines.test.ts` took about 14 minutes by itself and `test/team-work.test.ts` about 6. They are now seven files and three, cut between tests by how long each took, with what the parts share in `test/team-baselines-setup.ts` and `test/team-work-setup.ts`. No test was changed, added or removed.
- A project's page in the workbench no longer has the "Project view" switch with Team inside it. Where Team is on, it has an "Open Team" button that opens the Team room on that project.
- **A message that was uncertain fails when its client then definitely refuses it.** The journal watched an `uncertain` message for a day and recognized only that it had arrived after all. It now also takes in the client's definite refusal: the message is `failed`, with the client's reason, and is never sent again. This holds for every message, with Team on or off. Limits that were reserved for the message stay counted. A Claude Code receipt that is there and can't be read for a moment, because the client is writing it, no longer makes its message uncertain: it is asked about again. One the channel has read and found not whole, with the same contents at its own looks for five minutes, is removed, and its message is then uncertain as before, so it can be sent again and its text is cleared on time. A prompt file that can't be read at all, because another program holds it, is never removed for that. See [docs/stage-7-design.md](docs/stage-7-design.md).
- **A reply to a Codex thread shows as started only when the thread's log records that very submission.** The app used to look for the reply's words in the thread's log, so another message that contained them, or said the same, made the reply show as started. It now looks for the id Codex was given with the submission, as a completed user message of that thread. This holds with Team on or off. In a team run, an owner's reply counts as an answer to a blocked worker by that same sign.
- **Team: a review counts for a run only from when the owner let reviews of its level count.** When the owner changes "reviews count from" to let routing-level reviews count, the ones given before stay advice for the run's rule: they complete nothing, mark nothing and earn their reviewer no further turn. The level that stood is written with each review, so this holds after the record of the setting's changes is cleared. The owner is shown such a task as theirs to confirm, with what the review said, and the next review counts. The owner's own confirmation reads reviews as before. The owner decided this on 25 December 2026. See [docs/adr/0007-team-coordination-loop.md](docs/adr/0007-team-coordination-loop.md).
- **The tests' guard for agent folders knows both helpers.** A test file that starts a server sets the agents' folders first, through `test/team/homes.ts` or `test/empty-homes.ts`. The list of older files that set none shrank from 22 to 7.
- **A Grok Build conversation review can last up to 30 days.** Every review used to expire within a day, the limit that protects the single trial's attempt record. Owner conversations, coding and collaboration keep no attempt record, so `conversationMaxAge` in `src/grok-native-policy.ts` now bounds their reviews at 30 days. The trial keeps one day. Every start still checks the installation, sign-in, billing and consent.
- **Grok Build owner conversations, coding and collaboration can be qualified and selected.** The supervised exchange succeeded on 22 December 2026, and on 23 December the owner directed that the three follow-up session types be completed. `enabledConversations` in `src/native-releases.ts` now lists them, so the qualification operator records their reviews and Settings → Agents offers a release for each. Nothing starts by itself: each still needs its own reviewed record, a selection and fresh desktop consent. The owner also accepted, for these session types, that the client can send a prompt again after a connection failure and that each request can be charged. Their disclosure now says so. See [after the first exchange](experiments/grok-acp/after-first-exchange.md). The [trial guide](experiments/grok-acp/supervised-native.md#result-of-the-supervised-trial) records what the supervised trial showed and what was not verified.
- **Retry requirement for the first Grok trial.** The owner amended the supervised Grok trial's message
  decision on 22 December 2026, for the first trial only. It no longer requires zero provider retries:
  Grok Build may send the synthetic prompt again after a connection failure, and those requests and the
  session title request can be charged. Connector still sends the prompt once, and the consent text
  now says all of this. Follow-up session types keep the old requirement. The guide lists what each
  offline case observed, and the signed-in check gained two cases where the service never finishes.
  See the [trial guide](experiments/grok-acp/supervised-native.md#what-the-message-decision-requires).

- **Repository cleanup.** No new feature, and no change to permissions, billing, sign-in or the ledger's schema.
  - The session list picks its page before adding up usage, so it opens faster on a large ledger. The answer is the same.
  - A message's Markdown is parsed again only when its text changes, and a turn's file summary only when it is shown.
  - Things written out in several places now have one home: the ledger's transactions (`src/transaction.ts`), the caller
    of an agent's tool, a session key's form, the end of a log, the Codex client's name, the statistics answer's shape,
    and what the browser remembers (`web/src/browserStore.ts`).
  - Page parts and styles that nothing used are gone, and so is an import cycle between two Codex files.
  - The type check now covers the experiments, and lint covers the operator scripts and the Antigravity helper. A test
    follows the links between the repository's documents.
  - The tests start from copies of one empty ledger, no longer read the user's own agent folders, and leave no folders
    behind. The causes of several tests that failed now and then are fixed.
  - [Values still fixed in the code](docs/client-qualification.md#values-still-fixed-in-the-code) lists each version, model
    and limit that stays fixed, and why. The README, the architecture and the roadmap say what has shipped.

- Added offline coverage for a disabled [one-message Desktop probe](docs/antigravity-desktop-probe.md).
  It requires a fresh owner statement for the selected conversation. No live controls are enabled.
- The Antigravity Desktop helper now refuses missing or changed executable paths and no longer
  searches PATH for `agentapi.exe`. It reports a possible message identifier separately from
  confirmed delivery. The installed route remains disabled pending [supervised qualification](docs/antigravity-desktop-probe.md).
- Antigravity Desktop no longer advertises peer delivery or suggests installing a helper to enable replies.
  A successful helper command now counts as unconfirmed, including receipts from older helper copies.

- **Supervised Grok Build exchange.** The installed Trusted Local trial now authenticates with the
  existing native login before creating a session. The Workbench footer distinguishes a complete
  reply from cancellation or ambiguous output. The Grok billing note distinguishes ordinary
  send-only CLI sessions from qualified owner sessions. Hosted startup still requires explicit
  consent and a separate Provider Managed override.

- **Settings looks and works the same on every page.** General, Conversations, Notifications, Agents, Usage &
  Billing, Messaging and Knowledge, including Shared Memory and Project Trusted, now use the shared components
  above. Settings no longer uses the old `set-*` controls. The older `ms-*` class names that markup still uses share
  their rules with the `ui-*` ones, and unused ones were removed. Behaviour, wording, the main sidebar and the top
  bar are unchanged. Merged in PR #196, 2026-12-17.
  - **Knowledge:** owner records, evidence search, Claude tasks and observations now use the shared checkboxes,
    disclosures, field labels, notices and action spacing, like Shared Memory and Project Trusted. Every Knowledge
    form, check and live message works as before.
  - **Agents:** the **Check again** button at the bottom is gone. A refresh button in the page header, just before
    Close, re-reads every agent's state, with a tooltip and a spinner while it works. Entering the page still
    refreshes it automatically. A refresh keeps whatever you were typing, such as a workspace folder or review
    limits. If any part of a refresh fails (agent hooks, integrations or launched sessions), whatever it could read
    is shown, the rest keeps its last known state, and a notice says so. It is never announced as updated. Every
    agent card has the same layout. A card shows **Needs attention** only when something does, and explanations,
    paths and commands sit under **Integration details**.
  - **Usage & Billing:** the **Refresh** button at the bottom is gone. The page uses the same header refresh as
    Agents. A change you haven't saved survives a refresh. A failed refresh keeps the page and says so in a notice.
    A failed save now shows its reason in the editor you saved from and keeps what you entered; before, the error
    replaced the whole page. Every Settings page that refreshes uses this one pattern, `PageRefresh`. The guide
    explains when to use it.
  - **Grok Build:** the workspace field shows a folder icon. Open and Close session sit beside it with the same
    spacing as every other action. Review limits fold into one line (6 turns · 30 min total), with how they work
    on request, and the four limits are in two columns.
  - **Keyboard:** the first Escape closes a tooltip or cancels an open confirmation, returning focus to its button,
    and only the next closes Settings. In segmented controls and choice lists, the arrow keys move the selection
    and Tab leaves the group.
  - Every switch shows its state (On or Off), and a disabled switch keeps a visible outline in the dark theme.
    Number fields announce their unit and allowed range. With reduced motion, nothing spins: a busy icon dims
    instead.
  - Spacing and timing in the shared stylesheet come only from the design tokens, and a test checks it. Two tokens
    were added: `--space-2-5` (10px) and `--duration-spin`.

- **Workbench sidebar: sessions grouped by project.** A session with no workstream is listed under its project, in
  a **General sessions** group, and **Unassigned** holds only sessions no project is known for (or that you placed
  there). The engine serves each listed session's project (`SessionView.project`): the registered folder or
  repository its folder is in, a linked worktree's repository, and for a folder that no longer exists the nearest
  folder above it that does. It is for display and authorizes nothing: messaging, claims and guidelines place a
  session as before. A session's workstream still follows its current claim or review, now also when it has
  several in one workstream: its rows then count its current tasks ("2 current tasks") and name none, and a session
  that holds a claim stays among its workstream's sessions whatever it has reviewed there. A session whose folder
  names no project is listed under the one project of its board records and live designations, if they agree on one. Your own placements, the native session tree and the
  Reviews groups are unchanged. Titles and folder names decide nothing.
  **Projects** and **Active sessions** are two equal segments that differ only by colour when chosen, and the
  search shortcut is shown as keycaps that leave when the sidebar is narrow or a query is typed.

- **Compatibility warning for Usage & Billing.** The default and both budget modes block unverified queues. Provider Managed covers only explicitly supported queues, including Codex question answers. Claude memory tasks and hosted Grok turns remain blocked.

- Claude tasks tolerate 2.1.341's content-free `thinking_tokens` progress event inside a turn, in its exact shape only. A refused task now logs its closed phase, failed predicate and event category, with no content (merged in PR #102, 2026-12-10).
- Measured live Claude working-directory changes and project remapping using synthetic reads. The session registry stayed at the launch folder during a Bash round trip. [Workspace qualification](docs/stage-8a-live-workspace.md)

### Fixed

- A failed acceptance check now holds automatic Team completion even after reviewer approval. Workers can submit a corrected proposal for fresh review. Owners see the checks and reviewer summary before deciding.
- **Stop in Claude Code** checks that the same outer turn and session are still running after the plugin takes
  the request. It leaves a replacement turn alone, including when its start and the click share a timestamp.
  Reload the Claude Code plugin to pick up the fix and report long-running submissions. An older plugin cannot confirm which prompt is still active after the delivery deadline.
- **Message delivery** no longer stays queued indefinitely on a receipt alone. An unconfirmed handoff becomes
  uncertain after an hour, with ten extra minutes for plugin channels. Confirmed active waits can continue.
  Connector checks for late evidence for up to 24 hours from that transition and never resends automatically.
  The existing text and metadata retention settings still apply.
- **Team wake-ups** keep their 30-minute answer deadline across sleep. If delivery becomes uncertain after a
  workstream wake-up settles, the owner can check the client and confirm that the queue has drained.
  The ledger moves to version 48. See [upgrade and rollback](docs/team-workstreams.md#upgrade-restart-and-rollback).
- **DeepSeek fork usage** excludes the parent's calls even when the first line arrives separately or Connector
  restarts mid-read. Historical totals haven't been recalculated. Claude history and run plans now preserve a
  user's quoted interruption notice as a prompt.
- **Plugin updates** verify the new DeepSeek module before switching the configuration and pruning old copies.
  Relay setup checks both clients first and reports a partial update if the second configuration fails to publish.
  Both installers refuse symbolic links and hard-linked settings so an update cannot silently separate shared files.
- **DeepSeek questions and approvals** require a fresh plugin check-in. The updated plugin identifies its own
  open requests and confirms when it receives a response. Older plugins can confirm only the host process.
  Update the Harness plugin with `npm run dsh-plugin:install` to get the new receipts.
- Session replies keep edits made while a previous reply is sending. The update prompt explains which drafts survive a reload. A running session that allows Stop keeps that control when it stops accepting replies.
- Team progress includes cancelled and moved tasks and counts completed work at the approved revision. A missing write receipt triggers a fresh read. Unknown task states leave the last view marked stale.
- Older strip refreshes can no longer replace or clear newer results. Streamed diagrams wait for a matching closing fence. Messages builds the expanded reader only when opened.
- Desktop startup recovers when the engine disconnects during a readiness check. If the web build fails, `start.cmd` explains when to refresh dependencies with `npm ci`.
- Opening a newer ledger leaves its schema and journal mode alone and releases the file. Migration, billing and Team wake-up failures now preserve the original SQLite error.
- A Claude process name can no longer appear on another agent's session with the same ID.

- DeepSeek Harness shows where to continue a conversation even when its plugin is running. Settings lists plugin questions and permission requests separately from replies, which remain disabled. The Antigravity CLI billing row uses the same logo as its sessions.

- Sessions keeps questions, answers and replies in reach in narrow windows. Navigation and details
  can open as keyboard-accessible drawers. Similar session titles keep a distinguishing word or ID.
  Decision labels, activity text and waiting-strip metadata have stronger contrast.
- In short or zoomed windows, Messages scrolls the sender and recipient with the message so there
  is room to read the exchange. Resizing keeps your place when you scroll away from a focused control
  and keeps the control in view when you are using it.
- Workbench drawers keep focus inside and return it on close. Role changes report their outcome beside
  the editor and preserve refused input. Session creation can recheck available providers and open Capabilities.
- Usage & Billing identifies unsaved rules and guards leaving the editor. Statistics and plan limits
  distinguish failed and stale reads, offer separate retries and name the time of the last good read.
  Top-bar percentages clear when a refresh fails and return with a successful read.
  Chart dates work from the keyboard. Patterns match the legend in forced colors. Settings tabs follow
  their visible direction.

- Team (draft, switched off): the last look before a message is handed over asks once, at its start, for all its parts (`askedOnce`). Since the change below, the run's limiter asked between the look at a wake-up's causes and the handoff: an owner's answer heard there was recorded, and the wake-up it had made needless still went and could take the run's last turn. Of a session that was sent a wake-up, only that wake-up's message is asked about.
- Team (draft, switched off): the owner's acts on a run, on a plan and on a task ask first as well, through one shared `askFirst` (`src/transaction.ts`). Before, they advanced the run's tasks in transactions of their own: after a worker lost its access, naming another session or reviewer, or editing the task, closed its blocker before the owner's answer or the leader's wake-up that the client had already started on was counted.
- Team (draft, switched off): before every change to the ledger the engine asks what became of everything on its way in the runs where a worker waits. Before, only a worker's own report asked, and only about the leader of the moment: a wake-up the former leader had started on wasn't counted at the next report, and the owner's answer was lost when the owner took the claim away before the engine's pass had heard that the client started on it.
- Team (draft, switched off): before a message to a blocked worker is written, the engine asks what became of everything on its way to the run's waiting sessions and works out anew which tasks wait in a circle. Before, a leader's answer written right after the owner broke a circle was recorded as written into the circle and never counted.
- Team (draft, switched off): a wake-up tells the leader by what it recorded of itself when it left. Before, the owner replacing the leader before the engine heard that the client had started on the wake-up lost that telling, and the third blocker wasn't the owner's.
- Team (draft, switched off): whether a message is its run's leader's answer is fixed when the message is written: its sender led the run then, and the blocker was the leader's to answer. Before, that was asked when the engine heard that the client had started on the message, so replacing the leader in between changed whether the answer counted.
- Team (draft, switched off): whose a blocker is no longer depends on the order the engine heard of a wake-up and an answer in. The leader's allowance counts blockers reported after the one the owner answered last, and a leader's answer goes with a telling of the same report, whichever was recorded first. Before, a telling recorded after the owner's answer to the same blocker used up part of the new allowance.
- Team (draft, switched off): the owner's reply from the app that its session's client starts on after the session reported again answers nothing. Before, it was placed after everything recorded so far and so ended an escalation made for a later report, and began the leader's allowance of two blockers anew.
- Team (draft, switched off): a wake-up tells the leader of a blocker once the leader's client has started on it, the rule an answer by message follows. Before, a wake-up that was only with the client counted, and a blocker that became the owner's by that count stayed so when the client then refused the wake-up.
- Team (draft, switched off): a verdict given after its run was stopped is no longer described as advice from before the review setting. That is said only where the level recorded with the verdict shows it.
- A turn's file changes are measured only once the read of the log that found the turn is stored. Before, a read
  that failed part way and was made again left one more file-change record of the same turn each time.
- Opening Claude Code from New session could time out on a computer with many PowerShell modules. The launcher
  no longer uses a command that makes PowerShell search them.

- Task cards no longer list an empty line, or count a note, for a completion proposed without one. The role
  pickers name a session as the rest of the Workbench does (#141).

- A weekly limit for a Claude model family this version doesn't know is shown even when Claude Code gives only the model's
  id, and any Max tier is named, such as "Max 40x". A limit known only by its id gets its own line and never replaces another.
- The log says once when Grok Bot's saved usage has a format this version doesn't know.
- The saved plan limits are written whole, so a crash can't leave half a file.

- Native startup checks on Windows now share a cancellable drive check. Cancelling one
  check leaves other callers running, and a cancelled result cannot qualify a drive.

- The Muse Code process launcher, which only a test program can start, now ends that drive check
  when its launch is cancelled. A cancelled launch creates no launch folder.

- The Grok process launcher refuses overlapping starts. Stop waits for an in-progress
  start to finish cleaning up, and an unconfirmed cleanup can be retried.

- **Return to latest** restores keyboard focus and scrolls to the newest messages after viewing
  an older Run Plan source. Task rows show the subject or number to distinguish parallel calls.

- In New session, choosing Default after a failed model settings check works without
  refreshing the dialog. A failed launch still requires fresh options.

- The disabled Grok collaboration mode now recognizes how Unified 2.0.15 really calls Connector's messaging tools. Each call
  still needs its own approval. An [offline check](experiments/grok-acp/after-first-exchange.md#messages-to-other-agents) covers it.

- The disabled Grok coding mode can now [read ordinary workspace files](experiments/grok-acp/after-first-exchange.md#workspace-reads)
  and show its to-do list. Other paths are declined before they are read. Every edit still needs its own approval.

- The disabled Grok coding mode now recognizes the edit messages Unified 2.0.15 really sends and stays open after a
  declined edit. An [offline check](experiments/grok-acp/after-first-exchange.md#what-the-real-client-does) runs it against
  the real client. Nothing was enabled.

- CI starts Windows PowerShell once before the tests. Its slow first start could fail an unrelated folder test.

- The dedicated Grok profile now has to make the client ask before file, shell and MCP calls, and has to switch off scripts,
  goals, feedback and media generation. Tool flags have no effect in Unified 2.0.15. Earlier reviews no longer qualify,
  and a used attempt stays used.

- The supervised Grok launcher turns off a second repeat loop and the turn summary. With `max_retries=0` alone,
  Unified 2.0.15 sent one prompt three times after a server error or lost connection. Earlier trial reviews no longer
  apply, and a used attempt stays used. The [offline check](experiments/grok-acp/supervised-native.md#one-attempt-on-the-reviewed-ledger)
  also found that this build ignores the empty tool list.

- The claiming acceptance script now points Antigravity's and Grok Bot's folders at empty ones too. Until then the
  engine it starts could include the owner's sessions from those two folders in its session list, and copy
  Antigravity's usage figures into its scratch ledger. No evidence file holds any of them. The script hasn't been run
  since this change.
- **The Plan panel no longer shows "No plan for this run yet" through ordinary work.** Checked against the owner's real sessions ([findings](docs/run-plan.md#why-it-showed-no-plan-for-this-run-yet)). The panel now reads Codex Desktop's running summary (`update_running_summary`), which Codex reports in most turns from inside batched `exec` calls. When the latest run hasn't reported a plan, the most recent earlier one is shown under a **From an earlier run** banner and never drawn as live. A finished Claude Code background task continues its run instead of starting a new one. Ended and interrupted runs say so, and their statuses read "when last reported". Batched TaskCreate results keep their tasks. Merged in PR #103, 2026-12-10.
- Managed Grok can reopen after an unexpected exit or a close during a build. The launcher retries unconfirmed
  shutdown and keeps the startup error separate from cleanup diagnostics. Windows needs the .NET Framework
  4.x compiler and permission to run a locally built, unsigned helper from the private launch folder.
  Application control or antivirus rules may prevent startup. [Launch requirements](experiments/grok-acp/README.md#lifecycle-busy-turns-and-approvals-12-december-fixtures-and-an-isolated-engine)
- Messages to Codex stopped arriving after the Codex app updated itself, until the engine was restarted. The engine
  found Codex's program once per run, and the update removes the folder it was in, so every later handoff failed at
  once and was journaled as "uncertain: Codex didn't answer". Replies Codex collected with `get_replies` were not
  affected. The program is now found again when the copy the engine knew is gone.
- A managed Grok tool approval that waited for the owner longer than the turn's time limit (two minutes) closed the
  session for good. The limit now stops while a card waits and the rest of it resumes with the answer. A card nobody
  answers within ten minutes is withdrawn and Grok is told it was declined, so the session stays usable.
- A managed Grok launch that failed during its handshake left its registration behind, so another launch was
  refused as "registered twice". The failed launch now removes its own registration (from PR #118).

- The Electron knowledge check's Claude pilot mode no longer times out after sharing a record. It reselects the record until the list has refreshed (merged in PR #101, 2026-12-10).
- A Grok CLI session left in Grok's registry after a crash no longer shows as open once Windows reuses its process
  id for another program. Presence drops the row when the process started after the session opened or is neither
  `grok.exe` nor the executable set in `AGENT_CONNECTOR_GROK_EXE`. A dropped row stays hidden when the check is
  repeated, and presence never waits for the check. Merged in PR #96, 2026-12-10.
- The Grok relay installer no longer loses track of its entry when Grok rewrites `~/.grok/config.toml`. Changing
  a setting in Grok, such as the permission mode with Shift+Tab, drops the installer's marker comments. `remove`
  then left the server configured and `status` said "not installed". `install` now also records which config
  files and URLs it installed into. Removing one Grok home's installation keeps the others' records and the
  shared credential. With that record, an unmarked entry of exactly the installer's shape is recognized:
  `status` reports it, `remove` takes it out (keeping comments), and `install` restores the markers. Without the
  record, such an entry is reported with how to remove it by hand, and nothing is changed. Installations made
  before this release have no record yet: run `install` once to add it. Merged in PR #97, 2026-12-10. [Grok CLI integration](docs/grok-cli-integration.md#6-failed-or-unsupported-kept-so-they-arent-repeated) [Grok CLI integration](docs/grok-cli-integration.md#3-implementation-and-validation-checkpoint)

### Planned

- **Agent Connector calls that only report, without a card in managed sessions.** Proposed, not approved and not built. A test measures what each of these calls writes. [ADR 0013](docs/adr/0013-observational-calls.md).

- **Provider Capability Registry, phases 3 to 7** (outside sources, and other parts of the engine reading it). Not approved.
  [Provider Capability Registry](docs/provider-capability-registry.md).

- **Future harness compatibility, the direction** (`docs/stage-7-design.md` §7.12; documented only, nothing
  built). A provider-agnostic participation protocol, with optional harness-specific ways of making it available to
  agents (MCP server instructions, Agent Skills, plugins, hooks, user-approved project instructions). The
  participation experiment becomes the basis for conformance tests. The engine stays authoritative.

- **Stage 5, later: a draggable strip** (designed, reviewed by DeepSeek and Codex, not built). A grip about 24px wide at
  the leading edge of the lone row and the counter, plus the header's empty space, as a native drag area
  (`app-region: drag`), so clicks keep their meaning and Windows moves the window. Saved as a corner plus two
  distances in DIP within that display's work area, clamped; snapped on release within 16px of the usual margin.
  Placement and the row budget measured on the strip's own display, not the primary; a missing display falls
  back to the preset and keeps the saved spot. While dragging (`will-move` → `moved`), size, order and hiding
  wait and apply once on release. The four corners stay in Settings as resets; "Custom · bottom right" shows
  otherwise. Must keep the strip from ever taking focus. Real-app tests: drag the counter while typing elsewhere,
  cross a 100% → 150% display while a row arrives, unplug the strip's display.
- **Later (after Stage 6, not tied to a stage):** record each approval and question (when it came, when and how it was settled) and plan-limit
  readings over time, so how long things wait for you and how close you run to your limits can be shown later.
- **Stop for more agents.** Codex: tested on a running turn (2026-12-01): Agent Connector's own `codex
  app-server` answers `turn/interrupt` with "thread not found", because the turn runs inside the Codex app's
  process; loading the thread into a second process to reach it would risk two writers on one conversation, so
  Codex gets no Stop until it offers a way in from outside (e.g. a hook that can end a turn). DeepSeek Harness
  (through its plugin) and Antigravity (through its sidecar) are to investigate. And for Claude Code: if Claude
  Code ever lets a plugin stop a turn on the user's behalf while staying open to that user's next message,
  replies after a stop could go straight in.
- **The later stages** (Stage 8 shared memory and Dreaming, Stage 9 AI Coop) are planned in `docs/roadmap.md`,
  with the architecture in `docs/architecture.md` (including the Unified Shared Context direction).

## [0.5.1] - 2026-12-04

Owners can enroll projects and curate project knowledge in the workbench; project knowledge stays owner-only.
Agents can collect replies during an active turn, and reply delivery recovers from interrupted handoffs. The
session inspector shows the native Run Plan, and the top bar has better keyboard navigation, currency-aware
balances and quota rings. **Back up the data folder before upgrading:** the first launch upgrades the ledger from
schema 8 to schema 11, which v0.5.0 can't open. The [release notes](https://github.com/nightwindtilldawn/agent-connector/releases/tag/v0.5.1)
say how to back up and roll back.

### Added

- Added a [synthetic structured-proposal experiment](docs/stage-8a-structured-proposal.md) for bounded references to owner-pinned excerpts, with separate candidate status, shared limits and retry checks.
- Measured file access from two Claude MCP relays and their configured result hooks on Windows. Both could read an owner-readable synthetic record outside the workspace. [D1 file-access results](docs/stage-8a-file-boundary.md)
- Added a synthetic Windows test of two MCP relays in one Claude session and traced which callers, transcripts and hooks received their results. [Qualification report](docs/stage-8a-sibling-relays.md)
- Adopted the [Trusted Local Agent profile](docs/adr/0003-trusted-local-agent-profile.md) for personal local development through Stages 8 and 9. Claude reads lead synthetic qualification. Real-data access requires separate owner approval.
- Recorded D5 and its qualification criteria for ordinary project knowledge shared by one owner-authorized session and its qualified in-process workers. Project knowledge remains owner-only pending qualification and separate approval.
- Windows qualification fixtures now measure Claude MCP discovery and actual tool calls through a shared relay. The [invocation results](docs/stage-8a-invocation-attribution.md) document why project knowledge remains owner-only.
- Checked Codex thread routing across concurrent calls, unavailable evidence and loss of messaging grants. The [Codex qualification report](docs/stage-8a-codex-thread-binding.md) records the limits of the released adapter and a candidate interface for further testing.
- The session inspector opens on **Plan** and shows native run checklists, their reported progress, revisions and linked conversation events. **Details** keeps session information, token usage and quota readings.
- **Pull replies** (`docs/pull-replies-design.md`; reviewed by Claude and Codex, checked live Codex → Claude Code
  and Claude Code → Claude Code, merged in PR #50, 2026-12-04). An agent that waits inside its turn for an answer no longer
  waits for nothing: Claude Code and Codex take an Agent Connector message only as their next prompt, once the
  turn is over, so an answer was queued behind the very turn waiting for it. A request sent with
  `reply_delivery: "pull"` has its answers wait as **Waiting for pickup** while the requesting session's turn
  runs, and the new non-blocking `get_replies` tool hands them over. Once that turn is over, a waiting answer goes
  as a message instead. Each answer goes one way only, decided by one compare-and-set in the journal, so it is
  never delivered twice, including across restarts. Before handing over or sending, current permissions,
  revocations, project directions, pair approvals and the answer's text are checked again. `get_replies` shows only
  the caller's own requests' answers, never held or refused content and never a reason, and tells the agent to
  stop checking after three answers with nothing new. Without `reply_delivery`, delivery is as before.
- **Balances in their own currencies.** Each provider-reported balance keeps its own reference, per account,
  billing pool and currency (the highest amount seen, until you reset it). A balance-only ring (DeepSeek Harness)
  now fills with that currency's balance over its reference, so an exchange rate never moves a ring or resets a
  reference. When an account reports several currencies, the ring shows the one you choose (at first, the first
  funded one), and that choice is kept: the ring never switches currency by itself. If that currency stops being
  reported, the ring shows it as missing instead of falling back to another.
- **A wallet listed at zero is a confirmed zero; a wallet no longer listed is "not reported".** It keeps its
  reference and history and counts as nothing in its ring, so its disappearance can't make the ring look fuller.
  The details list it as not reported, with its last amount, and offer **Stop counting** to leave it out of the
  ring. Listing it again counts it again.
- **Ring details.** Hovering or focusing a ring shows its currency and a one-line summary. A click (or Enter)
  opens the details: balances, references with Reset, observed balance decreases per currency (today, 7 and 30
  days), when the numbers were checked, and the toolbar currency. Decreases come from the kept history of every
  pool of the account, listed now or not, and are labelled as decreases, not billed spending: expired credits,
  refunds and adjustments count too, and a top-up between two checks hides what was spent in between.
- **Optional approximate conversion** in the ring details, off by default. When turned on, the engine fetches
  the European Central Bank's euro reference rates and keeps each day's rates. Converted figures are marked
  "≈" next to the original amount. A balance uses the latest rate, with its date. A period's decreases are
  converted day by day at each day's own rate and then added, and the label names the range of rates used. Amounts in different currencies are never added together. If the rates can't be fetched,
  native amounts and the rings work as before.

- Exercised a pinned owner excerpt through native Claude parent and worker tool calls against disposable storage. [Synthetic read results](docs/stage-8a-first-read.md)

### Changed

- A reply may answer a message handed over by `get_replies` (`retrieved`) as well as one the recipient's runtime
  recorded (`observed`). Ledger schema 9; an older Agent Connector refuses the newer ledger.
- The participation skill and bootstrap templates (`experiments/participation-skill/`) say how and when to use
  `get_replies`, and that waiting for an answer in a sleep loop never works.
- **No balance amount in the toolbar.** A balance-only ring no longer shows "¥84.50" beside it; the amount is
  in its tooltip and details. Usage windows keep their percentage.
- **DeepSeek Harness balances accept any currency code** the Platform reports (it used to accept only CNY and
  USD). Every topped-up wallet is kept, including empty ones, so a chosen currency doesn't disappear when its
  wallet empties. The Limits panel still hides empty wallets in other currencies. Balances are kept apart by
  sign-in (a digest of the token, never the token). The Platform's answer names no account, so a new or
  refreshed sign-in can't be confirmed to be the same account: it starts its own references and history, the
  earlier sign-in's are kept apart (the details say so), and only the toolbar currency you chose carries over.
- **Balance history and exchange rates are saved crash-safely** (`balances.json`, `fx-rates.json`): written
  whole to a temporary file, flushed, then renamed. A file that can't be read is moved aside, not overwritten,
  and a failed save keeps the old file and is shown in the ring details.
- **Top bar polish** (merged in PR #52, 2026-12-04; presentation only; billing, balance references, exchange rates and local-agent readings
  are unchanged). The bar keeps its layout: name and navigation, rings, empty space that moves the window, and
  Windows' controls. Its colours are now the spec's tokens (`docs/ui-color-theme-spec.md`).
  - **Every indicator shows what's remaining.** Each provider is one indicator (mark, ring, percentage), and
    every ring and percentage means "remaining": 100 − used% for a plan limit, and the balance against its
    reference amount for a prepaid balance. With several limits (or limits and a balance), it shows the lowest
    remaining, and the tooltip says "Lowest of N limits". A balance that is truly exhausted shows 0%. When
    nothing can be measured, it's a dashed ring and "—", never a made-up 0% or 100%. That covers no reference
    amount yet, a currency not reported now, a failed read, or no plan limit or balance at all, such as an
    API-key login or a local agent. Such readings, hidden before, now get their indicator too. "<1%" and "99%"
    keep a sliver from reading as exhausted or untouched.
  - **Colours:** an ordinary percentage is neutral text and its arc the accent. Warning and danger colours
    appear only at the levels the strip already uses: 70% and 90% used, which is 30% and 10% remaining. A
    balance never uses them. "—" is neutral.
  - **Ring geometry:** every provider's ring is drawn the same way (`web/src/ring.ts`): 26px, a 2.5px stroke
    on a neutral track, starting at 12 o'clock, with a 14px mark. A ring at 0% draws no dot. A dashed ring keeps
    the same width.
  - **Stable layout:** every indicator is the same width, with the same spacing between indicators and the same
    5px between ring and percentage. The percentage, or "—", keeps the width of "100%", so changing numbers no
    longer shift the rings or move them under "+N".
  - **Controls and states:** every control in the bar is one 28px target, vertically centred. Hover is a
    neutral background. Pressed and open use the pressed background. A view that's on (Messages, Statistics)
    uses the selected one. Keyboard focus is a separate outline. Opening a ring's details no longer changes the
    ring itself.
  - **Tooltip:** short and the same for every ring. It shows the metric and what's remaining ("Weekly: 59%
    remaining", "USD balance: 25% remaining ($5.00)"), "Lowest of N limits" when there are several, when it
    resets, and "Updated 3m ago". Otherwise it says why there's no percentage, or that the numbers are older
    ("couldn't refresh"), unavailable, or not checked yet. References, other currencies, conversions and token
    counts stay in the click-open details. The details define the ring in plain words, show each limit as
    "remaining" with its "used" and reset beneath, and mark the one in the ring "In ring".
  - **Order:** rings keep a fixed order, in the bar and under "+N", whatever order the readings arrive in.
  - **"2 waiting":** a compact button with a bell replaces the red "2 waiting for you" pill. It opens a list
    of what waits, most urgent first: the session's title and what it waits on, the same rows as the strip.
    Choosing one opens it. The list takes keyboard focus, and Escape returns to the button.
    The list closes when the keyboard leaves it, as a ring's details do.
  - **Escape, one layer at a time:** in a ring's details opened from "+N", Escape closes only those details
    and returns to their ring; it used to close the whole "+N" list too and drop keyboard focus. Escape in the
    list itself closes it and returns to "+N". The "+N" list also closes when the keyboard leaves it, and an
    Escape pressed elsewhere afterwards no longer pulls focus back to "+N".
  - **Severity:** waiting approvals and questions, and a hook to update or trust, use warning. Danger is only
    for something broken (the approval hook's settings can't be read) and for a limit with 10% or less remaining. Each comes with
    an icon or a number, never colour alone. Rings, percentages, "+N" and the details all use the same colours.
  - **No duplicate quota alerts:** the "Codex: 93% used" chip is gone, because the ring already shows it.
    When such a ring is hidden under "+N", "+N" takes its colour and names it, and screen readers still hear
    it.
  - **Tests:** contrast tests now cover the bar's own surface, and `test/ring.test.ts` covers ordering, fill,
    and summaries.
  - **Checked in Electron** with Windows' title bar overlay, in light and dark, at 100%, 125%, 150% and 200%
    scaling, while resizing, as numbers update, with the keyboard, and with Windows' hit tests for dragging and
    the caption buttons.

### Fixed

- Pulling replies again now recovers the most recently handed-over answers when two pages were retrieved in the same millisecond. [#56](https://github.com/nightwindtilldawn/agent-connector/issues/56)

- Claude Code messaging now asks the caller to retry when a partial registry read hides its session. Its existing
  grant can resume after the registry recovers. A confirmed session change still revokes the grant.
- Workspace attribution tests wait for the Git baseline and verify named and unnamed edits even when snapshot capture is delayed.

## [0.5.0] - 2026-12-04

Claude Code and Codex sessions can exchange permission-checked messages across harnesses. Messaging is off by default. The workbench shows approvals, linked replies, exchange limits and runtime delivery evidence. A delivery receipt records what the receiving runtime observed.

### Added

- The **Messages** workbench lists agent exchanges, pending approvals and runtime delivery evidence.
  Select a message to follow a reply, extend or stop the exchange, or confirm **Send Again**.
  **Settings → Messaging** manages project directions, agent access, limits, retention and local content cleanup.

- **Session hierarchy: sub-agents under the session that owns them.** A session a harness started to work for
  another (today: Codex's spawned threads, which showed as a row of "Untitled session"s) now records its owner,
  from the agent's own log, through a provider-independent `parent` reference (`src/session-hierarchy.ts`,
  ledger schema version 7, which reads Codex's logs again once).
  - **Sidebar:** a sub-agent sits under its owner, in the owner's project bar, to any depth, on a thin guide line;
    folded by default. A disclosure on the row's leading edge folds and unfolds; the row itself opens the session.
    The owner's row shows the total of sub-agent sessions under it (every depth, whatever their state); folded, it
    also shows how many below need you, and an outlined marker when the open session is among them (folding never
    changes which session is open; opening one directly unfolds its owners). Sub-agents keep the order they were
    started in, so rows don't move as updates arrive. A sub-agent with its owner's provider has a smaller mark;
    a provider the registry doesn't know gets the neutral mark and its name in words. States come only from the
    engine's live state: running and idle stay the mark's quiet dot, "Needs you" (warning colours) marks an
    approval or question, an unrecognised state shows "?" and is said as unknown; failed, completed and stopped
    aren't shown, as nothing in the model reports them. A sub-agent whose owner isn't listed, or a broken chain of
    owners, shows as an ordinary row; nothing is lost or shown twice. Hiding a session hides its sub-agents;
    "Open sessions only" keeps an owner (in a quieter colour) while one of its sub-agents shows. Semantic theme
    tokens only, both themes, forced colours, reduced motion.
    Collapsed to the rail, a project's flyout lists its sub-agents under their owner, and the project's icon is
    marked when the open session is one of them. Hiding the open session, or a folded owner or project holding it,
    moves the selection on.
  - **Names:** a sub-agent's task leads and its nickname follows ("Repo assessment · Lovelace"), from the role
    its harness records (`role` on the session list, additive); without a task, its original title. Rows side by
    side that would read the same get the end of their session id. A name given in the agent, and your own rename
    in the sidebar, still win; the full label is the row's accessible name and tooltip.
  - **Messaging:** sub-agents never send or receive agent messages, even when their own identity can be
    established; enforced in the engine (every session source, bind, every call, and the messenger), not the page.
    Nothing is redirected to the owner. A Codex session whose log hasn't said whether it's a sub-agent yet (not
    read since the upgrade, gone, unreadable) is "try again shortly" (503), never allowed, unless Codex itself
    refuses it (a mistyped id is refused); both participants are
    checked again at the moment a send, a release or a Send Again is written. Your own replies typed to a
    sub-agent in the workbench still go to it.
  - **Upgrade:** the ledger goes to schema 8 (7: owners and roles; 8: whether each session's log has said); the
    first start reads every Codex log again once (archived ones
    too) before it answers, so that start takes longer. Nothing is counted twice.
  - **Usage:** each session counts its own calls only; an owner's total doesn't include its sub-agents'. Forks,
    Codex's reviewer threads and Claude Code's subagents (still folded into their session) are unchanged.

- **Stage 7, milestone 3: the messaging core** (`docs/stage-7-design.md` §7.4–§7.6, §7.9; independently
  reviewed, merged in PR #36). The core checks each send from the milestone 4 tools.
  - **The dispatch transaction:** idempotency first (a retry gets its first answer whatever changed since), then
    every guard against current state, then the limiters, in one SQLite transaction. A denial or a hold is
    journaled with its reason; a check that can't be made right now records nothing and may be retried.
  - **Guards**, each its own rule, none naming an agent: an identified sender with enough trust and unrevoked
    access, messaging switched on, not to itself, a recipient its agent lists and the user didn't revoke, one that
    can take a message without waking, same project or a direction the user allowed (replies travel back only
    where the direction allows them), genuine replies, valid content within the configured and the recipient's
    limits, a way back when a reply is requested (the return channel), and first-contact approval.
  - **Limiters with all-or-nothing reservation:** the exchange budget and the per-session send rate reserve inside
    the transaction; when one refuses, every reservation is rolled back.
  - **What an agent can make Agent Connector record is bounded** (from the independent review): a denied request
    keeps its reason but never its text, only one message per sender and recipient waits for approval at a time,
    and a session's requests of any outcome are capped per minute (12, or twice the send rate if that is higher). A held message that ends unsent drops its text.
  - **Only an identified sender gets anything recorded:** an unidentified, under-trusted, revoked or mismatched
    caller, or a malformed request, is refused before anything is written; a session can only present, and read
    back, its own requests.
  - **Project isolation in refusals:** a sender can't tell a session that doesn't exist from one that's hidden,
    revoked, closed or in a project it can't reach, even when the check can't be made right now; the precise
    cause is kept in the user's audit log or the engine log only.
  - **Purge reaches Claude Code's prompt files.** Successful cleanup removes untaken prompt text.
    A busy file stays pending for retry. A handoff already in progress can still deliver, and confirmed delivery evidence is preserved.
  - **Exchanges and participants;** the user's Stop and Extend; **held messages** that the user approves (the
    whole check runs again, so a revocation since still denies it), declines, or that expire.
  - **Genuine replies by runtime evidence:** a reply is accepted only to a message its recipient's runtime
    recorded; replying to one still in flight looks for that evidence first.
  - **The audit log** (never message text), **retention** (text after 30 days, rows after 90, run with the
    ledger's daily upkeep) and **purge**, which also asks each delivery to remove its prompt-file copies.
  - **The messaging policy file** (`messaging-policy.json`, `messaging-policy/1`): the §4 defaults (messaging off
    by default), each held within its bounds even when the file is edited by hand; changes outside the bounds
    are refused with the reason.
  - Ledger migration 4: exchanges, participants, the audit log, and when each message was accepted.
- **Stage 7, milestone 4: the messaging tools** (reviewed, checked live Claude Code → Codex → Claude Code, merged in PR #39). Codex replies through `send_message` with a participation bootstrap the user adds to the project's `AGENTS.md`; the template and the experiment behind it are in `experiments/participation-skill/`.
  - `list_sessions`: the sessions an agent may message (its own marked), each with whether it can receive now;
    no folders shown.
  - `send_message`: to a session from that list, or a reply by `reply_to` alone; with `require_reply` to ask for
    an answer. Returns at once: queued, held for the user, or denied with the reason.
  - **Framing reworded:** a message says it comes from another agent, not the user, and that a request in it may
    be acted on when it fits the recipient's task and the user's instructions, which always come first. A message
    from an agent that can't receive replies says so. Recipients see the sender as "Claude Code" or "Codex".
  - **First-contact approval:** a card at the top of the workbench for each message waiting for you (who wrote to
    whom, the text, Allow / Decline). Allowing runs every check again before it's sent.
  - **Tools per agent, default-deny:** each agent declares the tools it may use, and the engine enforces it on
    every call (the list a relay gets is only advisory). An agent that declares nothing gets no tools. Claude Code
    and Codex can use `whoami`, `list_sessions` and `send_message`; Grok stays `whoami`-only until its sender phase.

- Grok CLI sessions can use a supervised HTTPS MCP relay to call `whoami` with routing-level identity. The foundation uses Stage 7 runtime eligibility, grants and persistent revocation.

### Changed

- **Settings redesigned, mainly Messaging** (UI only: same settings, routes, rules and saving behaviour).
  - **The dialog:** a fixed header, a content area that scrolls on its own, and a refined sidebar marking the
    open section.
  - **Messaging overview:** the two main switches, Agent messaging and Require first-contact approval, act at
    once, each with a short description. Below them, rows open subpages and summarize what's in each:
    Permissions (projects and directions, session pairs, agent access), Limits, and Data & privacy. A subpage
    has a back button and its place in the header ("Messaging / Session pairs").
  - **Policy numbers** are grouped by purpose: communication limits, approval, message size, retention. Each
    has its unit, its allowed range and the problem shown at the field. They stay drafts until **Save
    changes**; **Discard** goes back. A footer that stays in view shows unsaved, saving, saved or the error,
    and nothing leaves the page with unsaved changes until you save or discard them: not the back button, another
    section, Escape, ✕ or a click outside Settings.
  - **Sliding selection:** the sidebar's selected background and accent bar are one indicator that slides to
    the chosen section (220 ms, no overshoot). A quick second choice turns it around from where it is; content
    changes at once, without waiting for it. Its place comes from the tabs themselves, so resizing, scaling
    and the narrow row layout put it in place without sliding; with reduced motion it doesn't animate.
  - **Keyboard:** opening a subpage moves the focus to its title (announced, without a focus ring: it isn't a
    control); going back returns it to the row you opened.
  - **Session pairs and agent access** show each session's agent mark, agent name and title from the workbench's
    session list, not its id. Sessions that are closed, hidden or no longer listed keep their records, marked
    Closed or Not found. The full ids are under Details, with copy buttons. Both lists have search and an agent
    filter that works for any agent, known or future.
  - **Revoking** access opens a form: one session or every session of an agent, an optional reason, and what it
    does, before you confirm. Remove, revoke, restore, reset and purge each ask in place first; a row's question
    opens on its own line under the record.
  - **Signed-in browsers** (sign out every paired browser) moved to General → Security: it isn't about
    messaging.
  - **Colours from the new theme spec** (`docs/ui-color-theme-spec.md`, proposed v1.0). Its roles are defined
    once per theme in the existing Light / Dark / System setup and used throughout Settings:
    - one blue accent for selection, switches and the primary button;
    - amber for warnings, red for destructive actions and errors, each with a text cue;
    - visible boundaries on inputs and buttons;
    - a high-contrast fallback.

    The other screens keep their colours until they move over. `test/theme-contrast.test.ts` checks that the
    stylesheet matches the spec's values and that the pairs Settings draws meet WCAG 2.2 AA contrast.

### Fixed

- Local content cleanup records busy channel files for retry across restarts and preserves confirmed delivery
  evidence. M7 exercises this path through the workbench with a real Windows file lock.

- **Codex replied in its own chat instead of to the sender** (milestone 4 live test). Codex has a built-in
  `send_message` for its sub-agents, so the reply line now names Agent Connector's tool as Codex sees it
  (`mcp__agent_connector__send_message`), and says an answer written only in the chat doesn't reach the sender.
  Every message from an agent now says how to reply, even when no reply was asked for, before the message text
  rather than after it, and says plainly that an answer written in the chat is not delivered. If you Allow a held
  message and it's refused on the re-check, the card keeps the reason until you dismiss it; a held card also
  shows when it will be declined on its own.
- **Turns wrongly marked "partial" in Observed file changes.** A turn counted as seen late when any model call
  landed from one second before its start; when a new prompt follows the last reply within milliseconds (a queued
  or injected message), that reply made the new turn partial. Only the turn's own calls count now. Turns already
  recorded keep their label.

### Removed

- **The permission hook's old-token fallback.** It let hooks reach an engine started before 0.4.2's hook key;
  every engine since publishes the key. Against an older engine the hook now leaves without an answer (and says
  so in `hook.log`), so Claude Code and Codex ask in their own terminal. Restart such an engine to use the
  workbench's approval cards again.

## [0.4.2] - 2026-12-02

A security and infrastructure update. The workbench now requires sign-in for every route, and Stage 7's messaging
infrastructure is in place: agent identity, reliable delivery, grants, persistent revocation and projects.
**Agents can't message each other yet:** that's the rest of Stage 7 (milestones 3 to 7), planned for 0.5.0. For
now the relay offers one tool, `whoami`, and the agent-facing checks run under it.

### Added

- **Workbench sign-in and separate credentials** (Stage 7, milestone 2; `docs/stage-7-design.md` §7.11). Every
  workbench route, reads included, now needs a workbench credential (default deny: a route is the workbench's
  unless one route table says otherwise). The desktop app signs its own windows in, so nothing changes there. A
  browser signs in once with a one-time link from the tray's new **Open in browser** or `npm run open`, and stays
  signed in for 30 days after it was last used; an unpaired page says how to sign in. A browser session is an
  `HttpOnly`, `SameSite=Strict` cookie that works only together with a value kept in that page's own storage,
  so another server on 127.0.0.1 that receives the cookie can't use it; the app sends a credential derived for
  the running engine only, never the key. `npm run open -- --dev` signs in the hot-reload page. An independent
  security review checked the change before merging; its findings are fixed (`docs/stage-7-design.md` §7.11). The permission hooks, relays and agents each have their own credential, and none of them is
  accepted by the workbench. The design states what still isn't protected against programs running as the same
  Windows user.
- **Stage 7, milestone 2: grants, access and projects** (`docs/stage-7-design.md` §7.1–§7.3, revision 7). The
  checks agents will pass before they can message each other, all tested, independently reviewed, and checked
  live with Claude Code and Codex:
  - **Grants are bounded.** Expired grants are swept every minute; live grants and binding are capped per
    session, relay, agent and in all (values below), and a refused bind is told when to retry. One expiry rule
    everywhere: `whoami` now shows when a grant really ends.
  - **Revoking access sticks.** The workbench can revoke a session's or a whole agent's access
    (`/api/v1/messaging/access`), or reset agent access (a new agent key). A revocation is kept in the ledger
    (schema version 3): it ends the live grants at once, is checked on every bind and call, survives restarts,
    and binding again can't undo it; only restoring it does.
  - **Sessions must still be eligible on every call:** each agent says which of its sessions exist, are visible
    and are running (Codex: no reviewer threads, archived chats or unused imported copies, the same rule as the
    session list), and a session that closes or becomes hidden loses its grant.
  - **Projects.** Each session's folder is resolved to one canonical path (case as on disk, junctions, `subst`
    drives and short names followed, case-sensitive folders kept apart) and placed in one project: the deepest of
    its git repository (linked worktrees belong to their main repository) and any registered folder. Registered
    folders, one-way directions between projects and approved session pairs are kept in the ledger and managed
    through `/api/v1/messaging/*` (Settings comes later). `whoami` shows the project.
  - **A session view for agents** that shows only eligible, unrevoked sessions in projects the caller may reach,
    filtered before anything is revealed (the `list_sessions` tool comes in milestone 4).
  - **Binding limits** (initial defaults, in one place): token buckets of 240 binds a minute (burst 128) in all,
    120 (burst 64) per agent and 60 (burst 64) per relay; at most 512 live grants in all, 128 per agent, 64 per
    relay and 2 per session. A relay keeps one grant per session and presents up to 64; binding again returns
    the same grant when nothing changed; a grant in use is never ended to make room (past a cap, the bind is told
    when to retry).
  - **A check that can't be made now** (a process lookup timed out, too many waiting) refuses only that call,
    with 503 and Retry-After: it never revokes the session's grant or makes the relay bind again, and the same
    grant works once the check recovers.
  - **Process checks never freeze the engine.** Start times, netstat and the process table are read in the
    background, shared by everyone waiting, bounded, and cached as evidence only (with the executable's path,
    forgotten when a process exits, re-verified after 30 s for strict checks).
  - **Revocation can't race a bind:** a revocation or an agent-access reset that lands while a bind is still
    looking up processes stops it from getting a grant.
  - **Security fix from the independent review:** a bind shares another bind's answer only when its whole context
    is identical, connection included, and a Claude Code connection that can't be traced to a process is refused
    for now instead of trusting the session id the caller names. Before the fix, a same-account script binding at
    the same moment as a real session could receive that session's grant (never in a release).

- **A Stop button.** While a session's turn runs, a square Stop button next to the reply box stops it, for agents
  whose integration offers it: a new optional `interrupt` capability, so the page never names agents. Claude
  Code: its plugin tracks the running turn (`turn.start` / `turn.complete`) and stops it with Claude Code's own
  `$.turn.abort` within about a second; only a turn already running when you clicked is stopped (a late click
  can't stop a newer turn), and the plugin announces the feature in its check-in, so older plugins show no
  button. After a stop, Claude Code refuses input from plugins until you type in its terminal; Agent Connector
  says so plainly (also when a reply is refused for that reason) and pauses the box until the session runs
  again, rather than working around Claude Code's rule. Sessions opened before the update need
  `/reload-plugins`.
- **Stage 7, milestone 1: agent identity and reliable delivery** (`docs/stage-7-design.md`). The groundwork for
  agents messaging each other, checked on the real clients:
  - **An MCP relay** (`src/relay/relay.ts`, the official SDK, used there only) that Claude Code (through the
    plugin) and Codex (through `~/.codex/config.toml`) start: `npm run relay:install | relay:remove |
    relay:status`. It offers one tool for now, `whoami`, which shows how Agent Connector identifies the session.
  - **Identity from evidence, with a trust level.** Claude Code is *corroborated*: the engine maps the relay's
    connection to its process, climbs to Claude Code and reads its session registry (so it follows `/clear`);
    Codex is *routing*: the thread its calls name, cross-checked. Relays bind with a separate agent key and get
    expiring grants for one session; they never hold the workbench token, and rebind by themselves after an
    engine restart.
  - **Delivery that survives a crash.** A message is journaled (ledger schema version 2, with versioned
    migrations from now on) before it's handed over, then followed with the recipient's own evidence (Codex's
    logged message id; the Claude plugin's delivery marks). After a restart the engine reconciles what wasn't
    settled and never resends: tested live by stopping the engine mid-handoff.
  - Messages arrive framed (a header naming the sender, a preamble, markers the text can't break out of), and
    lifecycle events go out on the live stream as their own event type. Agents can't message each other yet
    (milestone 4); a workbench-only test route sends from the user for verification.

### Changed

- **`server.json` holds no workbench credential.** It names the port, the pid and a hook key that can only
  submit a permission request; the workbench key lives in `workbench-key` in the data folder and is never
  served. Hooks keep working with an engine started before this change until it restarts; the app needs that
  engine stopped once.
- **Claude Code's identity fallback is narrow** (`docs/stage-7-design.md` §7.1). A relay that isn't running under
  Claude Code can no longer bind as a Claude Code session by naming one: when the engine can trace the relay's
  process, it must be under Claude Code. Only when that lookup can't run is the session named in the environment
  used, and only if Claude Code shows it running.
- **The app's credential is tied to one engine run**, not just its process id: `server.json` gains a random
  `instance` id, new each run, and the app's bearer is derived from it, so Windows reusing a process id can't
  make an old bearer valid again. The app needs the engine restarted once after updating (it says so).

- **The documentation is split in three:** `docs/architecture.md` (principles, functional areas, the security
  and trust model, extension points), `docs/roadmap.md` (the stages, including Stage 8 shared memory and Dreaming
  and Stage 9 AI Coop) and `docs/stage-7-design.md` (revision 7: messaging's detailed design and history, with
  each milestone's status; revision 7 adds the user's review of milestone 2, the project precedence rules and
  the event stream's sign-in lifetime). The README's stage list moved to the roadmap.
- **Unified Shared Context** (architecture revision 2, roadmap revision 2; direction only, nothing built): agents
  get one permission-aware way to shared context across three separate domains: Shared Knowledge (Stage 8),
  Shared Working State (Stage 9) and Authoritative Governance State (the control plane). Memory is not
  authority; proposals and reported approvals never silently become decisions.
- **Grok CLI integration design** (`docs/grok-cli-integration.md`, design only): making Grok CLI a sender-capable
  participant, with what's verified, what failed, the open decisions and who does what. Nothing is built yet.

### Removed

- **`GET /api/token`**, which handed the workbench's full powers to any local caller.

### Fixed

- **Copy buttons did nothing in the app.** The app refuses every permission a page asks for (camera,
  notifications, …), and that included writing to the clipboard, so the Copy buttons on code blocks, in
  Settings and on ended sessions silently failed (they worked in a browser). The app now allows exactly one:
  writing to the clipboard, from its own page only; reading the clipboard and everything else is still refused
  (`app/main.mjs`). Checked in the real app: a code block's Copy fills the clipboard, a read is refused.
- **Every Codex thread looked closed.** Whether Codex has a thread loaded is checked by trying to open its lock
  file exclusively; Node 24 no longer exposes the exclusive-open flag (`fs.constants.UV_FS_O_EXLOCK` is
  undefined), so the open always succeeded and every thread looked closed. Workbench replies to Codex therefore
  asked the Codex app to wake threads that were already open. The flag is now passed by its value, which the
  file system layer still honours (`src/agents/codex-send.ts`); checked against a real open thread, and tested.
- **Codex's plan limits stopped updating.** Without the `codex` command on PATH, the limits come from Codex's
  session logs, and the reader took the session that *started* last. A session started earlier but still
  running, with newer calls, was never read, so the shown limits froze at the later session's last call. Every
  recent log is now read and the newest event wins (`src/agents/codex-quota.ts`); checked on real logs, and
  tested.
- **The Antigravity sidecar could stop delivering replies.** It replaces a reply's status file by renaming over
  it, and Windows refuses that for a moment while Agent Connector has the file open; the sidecar then failed its
  delivery loop. It now retries the rename briefly. Reinstall the sidecar (`npm run antigravity:install`) to
  pick it up.
- **Tests that failed at random on Windows.** Server tests picked a random port from fixed ranges, which can fall
  inside ports Windows reserves (Hyper-V, WinNAT) and then fail with `EACCES`; they now ask the system for a free
  port.

## [0.4.1] - 2026-12-01

### Added

- Browse Antigravity Desktop conversations and read their indexed messages in the workbench. An opt-in Antigravity sidecar enables replies, shown in conversation order like any other message of yours.
  - **Antigravity's token usage** is counted in Statistics and on its sessions. Antigravity 2.x keeps each
    conversation in its own SQLite file with one protobuf record per model response; the engine copies each
    response's model, uncached input, output (thinking included), thinking, cache reads and writes into the
    ledger every 10 seconds when a file changes, timed by the response's own step
    (`src/agents/antigravity-usage.ts`). The fields were checked against real files, where output always equals
    thinking plus text. Conversations in Antigravity's older, encrypted format can't be read and aren't
    counted; Data coverage says so.
  - **Antigravity's plan usage in the top bar and Plan Limits.** Antigravity doesn't share it outside its own app,
    but it gives each sidecar its language server's address and a token to call it. Agent Connector's sidecar asks
    once a minute the same read-only question Antigravity's own app asks (`RetrieveUserQuotaSummary`, plus the
    plan's name from `GetUserStatus` every 10 minutes) and saves only the numbers to `quota.json` in the channel
    folder: each limit's name, window, share remaining and reset time. The token is never written, and nothing
    that changes the quota is called. The engine shows them as a ring like the others (today: Gemini Models'
    weekly limit), keeps the last numbers when one read fails, and says they're older ones while Antigravity is
    closed (`src/agents/antigravity-quota.ts`). Needs `npm run antigravity:install` once.
  - **Antigravity's own icon** (its rainbow "A", from the app it installs, lifted off its white tile) replaces
    the placeholder dot.
  - Tests no longer read your real Antigravity conversations (`ANTIGRAVITY_HOME` points at an empty folder, as
    the other agents' folders do).

- **One title bar in the app.** The workbench window no longer has Windows' white title bar above its own top bar:
  the top bar is the title bar. Windows still draws its own minimize, maximize and close (Electron's Window
  Controls Overlay, `titleBarStyle: "hidden"`), coloured like the top bar and following the theme at once (Light,
  Dark, or System as Windows changes); the page tells the app only "light" or "dark", and the app takes the
  colours from its own table (`app/titlebar.mjs`). The window opens in the last theme it showed, with no flash of
  the other. The bar is 48px (Windows' controls 47px, the one height both share, set in `app/titlebar.mjs` and read back
  by the page), "Agent Connector" once, everything on it centred on one line; its empty space moves the window, and the buttons, rings,
  their cards and the attention chips stay clickable. Room for the controls comes from the browser's own measure
  of where they are, not a fixed padding. When the bar is narrow, the usage rings that don't fit go under a
  **+N** button that lists them with their cards; the waiting and warning chips and the buttons always stay, and
  nothing wraps. The menu bar no longer shows on Alt; its shortcuts (reload, developer tools, zoom) stay. In a
  plain browser the top bar is as before. Only the workbench window changes: the strip and the tray don't.
  Tested with plain Node (`test/titlebar.test.ts`), and in the real app (a second copy with its own data):
  light, dark, theme switched while running, System, maximized, the narrowest width with "+N" open and a request
  waiting, and the browser.
  - **Polish and room for more providers.** In the title bar every action is a 28px target with the same hover,
    the divider before the rings is a short 22px line, and the rings sit a little closer (10px). Nothing in the
    bar knows how many providers there are or how wide they draw: the rings, the gap between them and "+N" are
    measured as drawn, a ring not drawn yet counts as the average one, and at least 48px of empty bar is kept so
    the window can always be dragged. The "+N" list adds a column instead of running off the window, and a ring
    low in it opens its card upward. Checked in the real app with 5, 11 and 19 providers (simulated, including
    agents it has never heard of) at wide, medium and the narrowest widths, in light and dark: no wrapping, no
    overlap with the controls, every card inside the window.
  - Measured in the real app at 100%, 125%, 150% (this screen) and 200% scaling: the bar is 48px and the controls
    47px every time, and the name, Statistics, Settings, the divider and the rings are centred with the controls
    to within 0.2px.

- **Statistics** (Stage 6). A page in the workbench (the chart button beside Settings, or `?view=stats`) with token
  usage for Today (by hour) or the last 7, 30 or 90 days (by day), cut at local midnight, so a day the clocks change
  is 23 or 25 hours long.
  - **One measure at a time**, chosen from four figures that also show the selection's makeup: **Output** (the
    default, reasoning included), **New input** (uncached input plus cache writes), **Cache reads** and **Cache
    writes**. There's no all-in total: cache reads are about 99% of Claude Code's tokens and would hide the rest.
  - **A column chart**, agents stacked (2px gaps, a legend, a tooltip per column, and the same figures as a table).
    Clicking a column narrows everything below to that day or hour. Colours are the agents' own, except Grok CLI,
    whose grey reads as no colour and is drawn magenta; the order and colours pass the colour-blind checks.
  - **By agent and model, and by project and session.** A project is its git repository, so subfolders and linked
    worktrees count as one; a folder that's gone, or the home folder, stays as recorded. A session opens in the
    workbench, or says why it can't: **Codex review**, **Archived in Codex** or **Transcript unavailable**. Its
    tokens count either way.
  - **A change** beside the chosen measure, against the period just before up to the same time of day, but only
    when every agent shown has records reaching back that far.
  - **Notes:** each agent's first recorded activity, that Grok Bot reports no token usage, that a Claude Code
    session includes its subagents, and that tokenizers differ.
  - There's no count of "calls": one ledger row isn't one model call for every agent.
  - If the running engine is older than the page (it answers 404), the page says to restart the engine; other
    engine errors show their HTTP status.
  - Every view adds up the same rows, so a day, its agents, their models, the projects and the sessions always
    agree. Engine: `/api/stats?edges=…` (`src/stats.ts`); page: `web/src/Stats.tsx`, arithmetic in
    `web/src/statsModel.ts`. Tested with plain Node (`test/stats.test.ts`: periods, a clock-change week, worktrees,
    labels and totals that agree), and checked in Chrome against a copy of the real ledger.
  - **Refined into a compact usage dashboard.** A one-line description under the title; figures about 15–20%
    smaller, each value marked as tokens, and the chosen one shown by a quiet border and tint (keyboard focus keeps
    its blue ring), with the change as a small neutral chip. The chart card names the measure and unit ("Output
    tokens by day") with the selection's total, and switches between **Chart** and **Table**: the table has exact
    figures, a total row and a sticky header, and scrolls inside the card. The tooltip gives each agent's exact
    value and share.
    - **Missing data isn't zero.** A period before any shown agent's first record is hatched and called "not
      recorded" (in the legend, tooltip and table, as "—"); an agent whose records start later is listed as "not
      recorded yet". A count an agent has never reported (the engine now says which: `reported` in
      `/api/stats`) shows "Not reported", never 0, and is left out of the chart. No change is given unless both
      periods are fully on record.
    - **Filters.** An agent filter (several at once; at least one stays on) and a **Custom** range beside Today, 7,
      30 and 90 days: any days up to 366, by hour for one day, by day up to 92, by week beyond, compared with as many
      days before. Both apply to every figure, the chart and both lists.
    - **Usage by agent** (renamed): a thin share bar in the agent's colour, sorted by the chosen measure, every
      agent shown listed with why it has nothing (no usage, not recorded yet, not reported), and models only when
      real model names were recorded. **Usage by project** (renamed): session counts, share bars, sessions with
      their share, and "Show all" past 8.
    - **Data coverage** folds the old notes into one expandable section: each agent's first record and which
      counts it reports, agents that report no tokens, and notes per agent.
    - **No fixed list of providers.** Names, colours, logos and notes come from the agent registry (`api.ts`
      `AGENTS`, which now has each agent's chart colour, `tokens: false` and `statsNote`) and from the ledger. An
      agent the registry doesn't know gets its id as a name and the next of three spare colours, chosen so all
      seven pass the colour-blind checks for every pair, light and dark; past those, a shared grey, still named in
      the legend, tooltip and table.
    - Narrow widths: the page sizes itself to its own column (container queries), so it fits beside the sidebar and
      Plan Limits with no sideways scrolling.
    - Today (and a single custom day) now counts real hours, so on the night the clocks go back the repeated hour
      is its own column instead of being folded into the next one.
    - **Easier to read.** In Usage by agent and Usage by project each share bar runs under its row, so names get
      the width; model and session counts are secondary text beside the name that steps aside (still in the
      hover title) before a name is cut. One number style everywhere (`compactTokens`: "500K", "1.2M", "15.3K",
      never "500.0K" or "1000K"), tabular figures throughout, and honest shares (`formatShare`: "<0.1%" for a
      sliver, one decimal under 10%, ">99.9%" rather than 100% when something's left). The tooltip leads with the
      period's exact total, then every agent recorded by then, largest first, with exact amounts and shares (a
      recorded zero shows as 0). Long lists of agents, models, projects or sessions show the first few and **Show
      all**. Data coverage stays folded, but its summary always shows the limits that matter for what's on screen:
      where records start, agents whose records begin inside the period, the chosen measure's "not reported", agents
      not counted, and the key (hatched or "—" not recorded, 0 recorded with no usage). Checked in the real app with
      15 agents (11 unknown), 26 projects and many sessions and models, light and dark, wide and 357px.
    - Checked in the real app against a copy of the ledger with four simulated agents the registry doesn't know:
      light and dark, maximized, 1000px wide and with the sidebar collapsed (357px of page), Today, 30 and 90 days,
      a year by week, the filter down to two agents, the table, and the coverage section. Tested with plain Node
      (`test/stats.test.ts`: custom ranges, a 25-hour day, agent order, colours, filter, coverage, `reported`).

### Fixed

- **Statistics counted one project twice when agents wrote its drive letter differently** (`c:\…` and `C:\…`, as
  Antigravity and Claude Code do). Windows paths ignore case, so they're now one project.
- **The reply box showed garbled characters** ("Reply to Codex" followed by three wrong characters instead of
  an ellipsis, and the same in its status lines, for every agent). The cause was in the source, not the
  browser: `web/src/ReplyBox.tsx` had been read as Windows-1252 and saved back as UTF-8 (what Windows
  PowerShell 5.1 does to a UTF-8 file without a byte-order mark), turning each ellipsis and middle dot into
  mojibake. The 11 damaged runs were restored by reversing exactly that mistake, and the page rebuilt. Every
  other file was already clean, and the rest of the chain was already UTF-8 (both pages declare it; the engine
  serves pages, scripts, styles and API answers as UTF-8). The engine now also says so for SVG and JSON files,
  the live event stream and its plain-text error. To keep it from happening again: `test/encoding.test.ts`
  fails `npm run check` (and CI) when any file in the repository isn't valid UTF-8, starts with a byte-order
  mark, or holds that pattern; and `.editorconfig` declares UTF-8 and LF. Checked in the app and in Chrome:
  the placeholder ends in a real ellipsis (U+2026), and ellipses, dashes, arrows, emoji, Japanese, Chinese,
  Korean, Greek, Russian, Arabic and accented letters all render.
- **Grok CLI cache writes would have been counted twice.** Grok's `inputTokens` is the whole prompt (its
  `totalTokens` is input plus output), so it holds cache writes as well as cache reads, but only the reads were
  taken out of input. Now both are, as for Codex, so a Grok session's total matches Grok's own. Grok has
  reported no cache writes so far, so no recorded totals change. Checked against the real logs before Stage 6's
  statistics: Claude Code and Codex already kept the parts apart, and DeepSeek Harness's `inputTokens` already
  leaves out cache reads (its `totalTokens` is input plus output plus cache reads), so nothing changes there.
  Tested in `test/grok.test.ts`.

## [0.4.0] - 2026-11-30

### Added

- **Working sessions and plan limits in the strip** (Stage 5). Below what's waiting, the strip lists the sessions
  at work now: one quiet line each with the agent's mark (green dot), the title and the folder's name; a click
  opens it in the workbench, like a waiting row. Three show, the rest are counted. With nothing waiting, working
  sessions show the strip on their own, headed "Nothing waiting for you", and collapsing it gives a "2 working"
  counter. At the foot, one line with each plan's fullest limit (Claude, Codex, SuperGrok, Bot: "Week 52%"),
  amber from 70% and red from 90%, with the window's name and reset time on hover; limits never show the strip
  on their own. The waiting list gives up rows to make room, never below one. Both can be turned off in
  **Settings → Notifications** (**Working sessions**, **Plan limits**); they're on by default, including for
  strip settings saved before. Like the rest of the strip, only titles and folder names show, never what an
  agent is doing. Logic in `web/src/activity.ts`, tested with plain Node (`test/activity.test.ts`); checked in
  Chrome against live data with a working session, a waiting one added to it, and the collapsed counter.
- **Finished turns in the strip** (Stage 5). When a session the strip saw working stops without waiting on you
  (Claude Code goes idle, a Codex or DeepSeek turn closes, Grok goes idle), it's listed under **Finished**, newest
  first, with how long ago, until you look at it: open it in the workbench (the conversation in front, the window
  focused), click its row, dismiss it with ×, or **Clear** them all. Working again takes it off, and so does a day
  passing. Finished sessions show the strip on their own, and collapsed it reads "1 finished". Only noticed while
  the app runs, and starting the app never lists old sessions. Turn it off in **Settings → Notifications**
  (**Finished turns**). Kept in this browser's storage, shared by the strip and the workbench (`web/src/finished.ts`,
  tested with plain Node in `test/finished.test.ts`); checked in Chrome: a session going from running to idle
  listed as finished, running again taking it off, × dismissing it, and opening its conversation clearing it.

## [0.3.1] - 2026-11-30

### Added

- **"A new version is ready" in the workbench.** After an update (`start.cmd` rebuilds the page), the open
  workbench says so at the bottom left, with **Reload**, instead of running the old page until you quit. It checks
  every minute and when the window comes back into view, comparing the page's own `/assets/` files with the ones
  the engine serves now, so a browser extension's scripts never count. Reloading keeps the open conversation (it's
  in the address) and every unsent draft (carried across in this window's session storage, then removed); if
  they can't be kept, it says so and doesn't reload. **Later** hides it until the page is next opened. Nothing
  reloads on its own. Tested with plain Node (`test/update.test.ts`) and in a browser.

### Changed

- **The ledger tidies itself**, when the engine starts and once a day. What each turn changed in its workspace is
  kept for 30 days, then dropped: only Agent Connector's own record, so the conversation stays (an old turn shows
  the file changes its edit calls made, marked partial) and so do the tokens. The write-ahead log
  (`ledger.db-wal`, which sat at 2 to 4 MB) is written into the database and emptied then. In between, SQLite now
  checkpoints it at about 1 MB instead of about 4 MB and cuts it back to 1 MB, so it stays near 1 MB. Freed space is reused by new rows; the file doesn't
  shrink. Tested with plain Node (`test/ledger-tidy.test.ts`).

## [0.3.0] - 2026-11-30

### Added

- **Agent Connector as an app** (the start of Stage 5). `start.cmd` or `npm run app` opens the workbench in its own
  window (Electron 45.5.0) with a tray icon; closing the window hides it, **Quit** is in the tray menu, and opening
  it again brings the window forward. It uses the engine if one is running and leaves it running on Quit, or starts
  one (Node 24+ from PATH), waits until it answers with its own key, and stops it on Quit: the engine drops every
  connection and exits, so a hook waiting on a card ends with no answer and its agent asks on its own. An engine
  that won't stop is ended after 5 s, and its `server.json` removed only if it's still its own. If the app itself
  goes away, the engine it started stops too. If the engine can't start (no Node 24, the port taken), the app
  says why. The page runs sandboxed with no Node and can't navigate away; links open in the browser; permission
  requests are refused. `npm start` still opens the page in the browser. Tests start real engines.
- `start.cmd` opens the app and its window closes, instead of waiting 4 s and opening the browser.
- **The waiting strip.** While the app runs, a small window in a corner of the main screen lists the sessions
  waiting for you, from the same list as the top bar's count. One row per session: the agent's logo, the title
  (one line, cut with an ellipsis, full title on hover), what it waits on (Approval: Bash, Question, Plan
  confirmation, 3 approvals, 1 approval · 2 questions, or Waiting for you), and how long (now, 4m, 2h). Approvals
  come first, in amber next to the word "Approval"; then questions, plans, other requests, and sessions only their
  agent says are waiting; oldest first within each. One session is a lone row; two or more get a header with the
  count and a collapse button, and past five, a summary of every waiting request and **View N more** for the next
  one. Fewer rows show on a short screen (it uses at most about 40% of the screen's height). Collapsed, it's a
  small counter (12 waiting · 6 approvals) that stays collapsed as more arrive, until you open it. Clicking a row
  brings the workbench forward on that conversation without reloading it, so drafts and scroll stay; while the
  pointer is on the strip, rows don't move under it. A burst of sessions is one redraw, and the window is only
  moved or resized when its size or place changes (20 sessions in a second: one resize). It never takes focus,
  has no taskbar button, stays above other windows, and only reads: its page (`web/strip.html`) reaches the app
  through three checked calls (open a session, its layout, and how much room it has). Logic tested with plain
  Node (`waiting.ts`).
- Opening the app again (`start.cmd`, which rebuilds the page first) reloads the strip in the app already running
  if its page is from an older build, so a rebuild can't leave an old strip on screen. The workbench isn't
  reloaded: its unsent drafts live in the page; Quit and reopen to update it.
- **Settings → Notifications**: the strip on or off (off hides it; nothing waiting is answered or dismissed), Show
  when (the workbench in the background, or always), Screen position (any corner, inside the taskbar) and Display
  mode (Adaptive, Compact counter, Expanded list). Picking a mode clears a collapse or expand made on the strip.
  Saved with the page's other display settings, shared by the workbench and the strip, applied at once.
- **A global shortcut** (Ctrl+Alt+A by default). From any app, it opens the first session in the strip, in the
  strip's own order, so the two always agree; with nothing waiting, it brings the workbench forward on the
  conversation and draft you left. Change it or turn it off in **Settings → Notifications** (press the new keys
  to record them). A change registers the new shortcut first and lets the old one go only once Windows gives it,
  so a key another app holds leaves the old one working, and Settings says which key was taken. Saved in the
  app's data folder (`shortcut.json`), so it's registered before any page loads; the workbench reaches it
  through two checked calls. Rules tested with plain Node (`test/shortcut.test.ts`).
- The app keeps its browser data (cache, storage) in the data folder (`%LOCALAPPDATA%\agent-connector\app`), and
  allows one app per data folder, like one engine per data folder.

### Fixed

- **The app's web cache no longer grows with every build.** The engine served the page's files without caching
  rules, so Electron kept copies of each build's newly named scripts (about five builds' worth, 1.6 MB, in 7.7 MB
  of cache files), and Chromium's own ceiling for that cache is 320 MB. The page and its files are now served
  `no-store` (the browser version gets this too; copies Chrome or Edge already hold stay until they expire), the
  app caps the cache at 8 MB as a safety net, and it empties the old cache once, on its first start with this
  change: the `Cache` folder only, with a marker so it happens once. Settings beside it (Local Storage,
  `shortcut.json`) and the graphics caches are left as they are. An empty cache is still about 0.5 MB.
- **The tab title and the top bar now count the same thing.** The title counted cards and the top bar counted
  sessions, so two questions from one session showed (2) in the tab and "1 waiting for you" in the top bar, and
  a session Claude Code reported as waiting without a card left the title plain. Both now count sessions waiting
  (with a card, or reported by the agent), from one list in `web/src/waiting.ts`. The top bar's button now
  opens the most urgent session (an approval first, then a question, a plan), oldest first, where it used to
  open whichever card the engine listed first. A request reported twice counts once. Tested with plain Node.
- **A Claude Code session that ended uncleanly no longer shows as running.** Claude Code can leave its
  `~/.claude/sessions/<pid>.json` behind, and Windows reuses process ids, so the session looked alive whenever
  some other program got that pid (seen: a session ended at 3:40 AM, its pid taken by `svchost.exe`). It then
  said "Not connected" instead of "Session ended" with its resume command. The registry's recorded start time
  (`procStart`) must now match the running process's; each pid is looked up once (one PowerShell call) and
  forgotten when it exits. Tested with plain Node.
- **Conversations archived in Codex stay gone.** Codex moves an archived thread's rollout to
  `~/.codex/archived_sessions`, and Agent Connector kept listing it there, so archiving brought it straight back.
  Archived threads now leave the sidebar, the waiting count and the strip. Their tokens still count in the totals
  (the move neither drops nor doubles them), and Codex's files are left as they are. Tested with plain Node.
- **An ended Grok CLI session keeps its bar.** Its footer used to vanish when the session closed (Grok CLI has
  no app link to offer). It now reads "Session ended · Grok CLI" with a copyable `grok --resume <id>` command,
  as an ended Claude Code session does.

### Changed

- **Electron can start inside a folder Codex has worked in.** Codex's Windows sandbox gives the folder a
  low-integrity label that every new file inherits, and Electron stops at once from a file with it. Before each
  start, `app/prepare.mjs` sets Electron's own files back to medium; the folder and Codex's sandbox are left as
  they are.
- The README matches the code again. It now covers replies to Codex and **Open in {app}**, `start.cmd` and the
  one-engine rule, and how an answer given in Codex takes its card away. The Grok Bot cache path is fixed, the
  Layout table lists the files added since 0.2.0, and the Stage 5 line says what's done and what's next.

## [0.2.8] - 2026-11-30

### Changed

- How the conversation is grouped (calls paired with their outputs, activity groups, each turn's file changes,
  what stays open while the agent works) now lives in `web/src/transcriptModel.ts`, apart from how it's drawn.
  Nine new tests run it with plain Node. Nothing on the page changes.
- Lint: the four React dependency lists that list a value on purpose, to rerun an effect or to read a value only
  once, now carry a `biome-ignore` comment saying why, instead of a warning (and a leftover `eslint-disable` that
  Biome ignored). `forEach` callbacks that returned a value are plain loops, and the two `switch`es that draw
  every kind of row now fail to compile if a kind is added and not drawn. `useIterableCallbackReturn` is now an
  error. Biome warnings: 83 → 72.

## [0.2.7] - 2026-11-30

### Fixed

- **Starting Agent Connector a second time no longer turns off approvals.** The second engine couldn't have the
  port, but on its way out it deleted the running engine's `server.json`, so the hooks took the engine as
  stopped and every agent asked in its own window again until a restart. Now `server.json` is written only once
  the port is bound, and removed only by the engine that wrote it. A second engine also stops before it reads
  any log, polls the ledger, or tells the DeepSeek plugin it is watching, and says that Agent Connector is
  already running (or that another program has the port). Tests start real engines: twice on one port, after a
  stale `server.json`, on a port another program holds, and through a clean exit that removes the file only
  while that engine still owns it.
- **Failures that left things stuck now say so.** Three failures that used to be silent now go to `engine.log`.
  Each is logged once, logged again only for a different reason, and noted when it works again:
  - Agent Connector couldn't tell the DeepSeek Harness plugin it's watching, so asks stayed in the Harness.
  - A Codex log couldn't be read for questions. That read is now tried again on the next check, instead of being
    remembered as "no questions" until the log changed.
  - A Codex log couldn't be read to see who reviews a turn's approvals. The approval still isn't held, as before.
- In the reply box, if checking on a sent reply fails five times in a row, the line under the box says
  "Can't check on this reply: the engine isn't answering" instead of staying on "waiting". It keeps checking,
  and the line clears once a check gets through.
- The failures that are meant to stay quiet now each carry a comment saying why: a line cut mid-write, a folder
  not created yet, the clipboard or browser storage turned off.

## [0.2.6] - 2026-11-29

### Added

- **Conversation links**, the first part of Stage 5. Selecting a session updates the workbench URL.
  Bookmarks, Back and Forward open that session, including conversations older than the sidebar list.
  An unavailable link shows a message. A linked request can be answered while the engine indexes its session.

### Fixed

- Switching conversations discards late transcript responses from the previous selection.

## [0.2.5] - 2026-11-29

### Added

- **Tests for what the page shows.** Permission, question and plan cards (labels and available actions),
  tool output under the right call in grouped and raw modes, and a long reply rendered through its last
  paragraph; they load the real components through Vite and run under `npm test`. An API test checks that a
  request can arrive before its session is indexed and marks that session waiting once it is.

### Changed

- **One set of API types.** The engine and the page share the TypeScript definitions for sessions, live
  states, token totals, request cards, question options and decisions (`src/api-types.ts`), so the HUD can
  use the same API. The page's request type now includes Codex's `turnId` and `callId`, which it lacked.

### Fixed

- **One column for the whole conversation.** Code blocks no longer run 60px past the column in Default mode
  on wide windows, and the composer no longer sits a scrollbar's width off the transcript. Messages, code
  blocks, activity, file changes, diffs and the composer now share one width (the Conversation width
  setting) and both edges, in Default and Wide, for every agent. Long code and diff lines scroll inside
  their box; diffs keep their indentation instead of wrapping. On a very narrow panel, step and file-change
  headers shorten or wrap instead of pushing the column sideways. The setting's description says what it
  sizes.

## [0.2.4] - 2026-11-29

### Added

- **Checks for every change.** Lint and formatting with [Biome](https://biomejs.dev) (`biome.json`;
  `npm run lint`, `npm run format`), and a GitHub Actions workflow that runs them with the type check, the
  tests and the page build on Windows for each pull request and each push to main. `npm run check` runs
  the same locally. Rules the code doesn't meet yet warn rather than fail, to be worked through later.
- **`.gitattributes`:** LF line ends in every checkout (CRLF for `.cmd`), whatever git's `autocrlf` says.

### Changed

- **The code is formatted by the formatter** (lines up to 160 characters). No behaviour changes. The
  DeepSeek Harness plugin file is left as it was, since its version comes from its contents.
- **Turn-change tracking can be waited for.** A finished turn tidies its snapshots with `git gc` in the
  background; `TurnChanges.settled()` now resolves once that and every other queued git command has ended.
  The tests wait for it before deleting their folder, which CI on Windows found could fail mid-`gc`.

### Fixed

- **The local API checks what it's sent before acting on it.** Approval decisions, replies and the hook
  switch are rejected with a message when malformed (400), and bodies over 4 MB with 413, instead of a
  server error or being applied. A reply must be non-empty text.
- **Long messages show in full.** Claude Code and Codex conversations no longer cut user and assistant
  messages at 4,000 characters, including messages already in their logs. Tool inputs and outputs are
  still shortened, at 1,500 characters for both agents.

## [0.2.3] - 2026-11-29

### Changed

- **Settings, in categories.** A list on the left (General, Conversations, Agents) and the chosen category on the
  right; a new category is one entry. General has Appearance. Conversations names its two settings, **Activity
  display** (Default, Compact, Raw logs, each described) and **Conversation width** (Default or Wide), instead of
  two unlabeled rows that both started with "Default". Agents has one card per agent in the same layout, showing
  only what that agent supports: its state read from the engine (Codex's hook trust; the Claude Code reply plugin
  and the DeepSeek Harness plugin, installed or not), **Receive approval requests** where there's a switch, what
  it can do here, and **Integration details** on request, with copy buttons for each file path and install
  command, and **Check again**. The page says plainly that receiving requests here approves nothing by itself.
  An integration warning in the top bar opens Settings on Agents.

### Fixed

- **DeepSeek Harness's plugin could look out of date when it wasn't.** Its version came from the plugin file's
  bytes, so git turning its line ends to CRLF on checkout changed the version with no code change. The version
  now ignores line ends; an installed plugin no longer needs reinstalling because of it.

## [0.2.2] - 2026-11-29

### Added

- **Codex questions as cards.** When Codex asks you something (the Codex app's `request_user_input_async` tool),
  the question and its choices show as a card, with a box for your own answer. The answer goes back the way
  the Codex app sends one, queued as the thread's next message, so Codex reads it as that question's answer; a
  turn still running takes it once it ends. The card goes away when Codex's log shows the answer, or any other
  message from you. **Skip** just dismisses the card. If the answer can't be sent, the card comes back. Read from
  Codex's session logs, so no connection to the Codex app is needed (this build of the app opens no
  `codex-ipc` pipe). Questions over a day old aren't shown.
- In the conversation, a Codex question reply reads as each question and its answer, not the raw reply.

### Changed

- **A cleaner reply box.** One surface, 52px tall for a line, with a single quiet border that darkens on focus; the
  blue ring inside the field, and the glow around it, are gone. The field grows to 240px for longer messages,
  with the send button at the bottom right. The send button is muted until there is something to send, then
  high-contrast. While the agent works, the field says "Queue a follow-up…", and a quiet line under it says
  the message waits for the turn to end (only for agents that hold it). How the last reply stands shows on
  that same line, which keeps its height, so nothing jumps.
- **"Open in {app}"** is the same small, muted action with an external-link icon everywhere it appears, under
  the reply box and in the ended, offline and read-only bars. The app's name now comes from the engine with
  each session (`openIn`, from `src/open-app.ts`), so adding an app is one entry there, not a change to the page.

### Fixed

- **The reply box's caret could sit above its placeholder.** The field's height was measured only when its text
  changed, so after the field got narrower (a window resize, the sidebar, the column width) it could stay
  shorter than its text, and Chrome counts a wrapped placeholder too. The field then scrolled inside itself,
  moving the caret away from the placeholder. Now the height is measured again whenever the width, the window's
  height or the font changes; an empty field is always one line (the placeholder stays on one line and is never
  measured); and the field can only scroll once its text is taller than the cap.
- **A click on the reply box outside its text didn't reach the field.** Clicking its padding, the space by the
  send button, or the disabled send button left focus on the page, with the page's caret on the box itself (drawn
  above the text line when Chrome's caret browsing, F7, is on), and typing went nowhere. Now a click anywhere on
  the box focuses the field, and only the field and the status text can hold a caret or a selection.
  **Open in {app}** no longer takes focus from the field when clicked, so the field still has it on coming back.

## [0.2.1] - 2026-11-29

### Added

- **Measured file changes per turn.** When an agent's log marks a turn's start and end, Agent Connector takes a
  snapshot of the workspace before and after and compares them, so a turn's changes are real however they were
  made (edit tools, shell commands, scripts, git): added, modified, deleted and renamed files, binary files,
  exact net +/− counts, and each file's diff. A file changed and put back shows no change. Works the same for
  Claude Code, Codex, DeepSeek Harness and Grok CLI. Snapshots live in a separate store in Agent Connector's
  data folder (the project's own git, index and files are never touched), skip git-ignored files, dependency
  folders, build output, `.env` files, logs and large binaries, and only the latest state of each workspace is
  kept; each turn keeps just its result.
- **How sure a result is**, shown in the conversation: complete (totals and per-file counts); partial (the
  engine saw the turn after the agent had started working: files only, no counts); shared (another session
  was active in the same folder: files the turn's own tool calls named are attributed to it, the rest are
  listed separately as not attributed).

### Changed

- Turns that weren't measured (they ran before this, or in a folder that isn't tracked, like a home folder)
  show **Observed file changes · partial** from their edit tool calls, with no totals or per-file counts.

## [0.2.0] - 2026-11-29

### Added

- **DeepSeek Harness approvals and questions** through its plugin: each one appears as a card, and whichever
  side answers first wins; the other side's prompt closes. Reinstall the plugin with
  `npm run dsh-plugin:install` to get it.
- **Codex replies** through Codex's own message queue (`thread/queue/add`); a conversation no app has open is
  woken in the Codex app. The reply status follows it to "Delivered".
- **Codex hook trust check**: Agent Connector asks Codex whether its approval hook is trusted, and Settings and
  the top bar say so when it isn't, with how to fix it.
- **Open in Codex ↗** for Codex conversations.
- **Settings**: a Codex approvals switch, a DeepSeek approvals section, and **Conversations** display modes
  (Default, Compact, Raw logs) with Default / Wide width.
- **Conversation panel redesign**:
  - tool calls grouped into one-line activity summaries ("Ran 2 commands, edited 1 file"), folded once done,
    each call a short row with its output merged in;
  - one labelling layer for every agent's tools ("Ran `npm test`", "Read `App.tsx`", "Navigate to page"),
    with icons for commands, tests, edits, reads, searches, browser and MCP tools, and errors;
  - a file-changes summary per turn, with line counts only when exact;
  - Markdown for the agent's replies (code blocks with Copy);
  - one live status line ("Thinking…", "Running tests…", "Waiting for your approval…");
  - approval cards at the end of the transcript, where the agent waits;
  - a light composer with the send arrow inside, keeping drafts per session;
  - one-line bottom states for ended, not connected and read-only sessions;
  - scrolling that stays put while you read, reopens each session where you left it, and offers
    "Jump to latest" / "New activity".
- **Undo** after hiding a bar or session in the sidebar.
- Tests for Codex and DeepSeek approvals, Codex replies and reviewer threads (54 tests in all).

### Changed

- The conversation panel uses its own dark palette (`#171717` background); the sidebars, top bar and right
  panel keep the app's.
- Ended, read-only and not-connected sessions show a single 35px line instead of a full-width grey box.

### Fixed

- A Codex approval card no longer disappears while Codex is still waiting (a script that yields after 30
  seconds was taken as an answer).
- A Claude Code approval card no longer disappears when an identical call was made and finished moments
  before the request.
- Codex's approval-reviewer ("guardian") threads are no longer listed as conversations, and no longer take
  messages that would sit in a paused queue.

### Removed

- The browser's own confirmation popups (for hiding sidebar items and turning approvals off).

## [0.1.0] - 2026-11-29

The first version on GitHub (commit `3347e7b`).

### Added

- **Workbench** served from this computer: every Claude Code, Codex, Grok CLI, Grok Bot and DeepSeek Harness
  session grouped by project, with its tokens, model and conversation.
- **Claude Code approvals**: permission requests, questions and plans answered in the page (approval hook).
- **Codex permission hook**: Codex's approvals through the same hook (`npm run hooks:install -- codex`).
- **Replies** into Claude Code (plugin) and DeepSeek Harness (plugin) sessions.
- **Plan limits** for Claude Code, Codex, SuperGrok and Grok Bot, and the DeepSeek Platform balance, as usage
  rings in the top bar and a panel on the right.
- **Sidebar**: bars per project that fold, rename, hide, reorder by drag or keyboard; resizable, collapsible to
  a rail with flyouts; agent logos with status dots.
- **Top bar**: usage rings with hover cards, Settings (theme, Claude Code approvals), and an attention area for
  requests waiting.
- **Open in Grok Bot / DeepSeek Harness** links.

[Unreleased]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.2.8...v0.3.0
[0.2.8]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.2.7...v0.2.8
[0.2.7]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/nightwindtilldawn/agent-connector/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/nightwindtilldawn/agent-connector/compare/ea9b3e0...v0.2.2
[0.2.1]: https://github.com/nightwindtilldawn/agent-connector/compare/a6619e2...005d546
[0.2.0]: https://github.com/nightwindtilldawn/agent-connector/compare/3347e7b...a6619e2
[0.1.0]: https://github.com/nightwindtilldawn/agent-connector/commit/3347e7be93df841245bef0780e0689c5023a126a
