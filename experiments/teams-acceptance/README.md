# Runtime acceptance of designations, guidelines and structured reports

Shared Working State increment 3, milestones 1 to 3 ([design](../../docs/working-state-teams.md)). The check runs a private engine from a clean checkout, with real Claude Code and Codex sessions on their dedicated subscription profiles. Each session has its own relay and works in a generated repository. The engine has its own ports, data folder and ledger, and its readers of the other agents' files (Grok, DeepSeek, Antigravity, Grok Bot) are pointed at an empty generated folder. Every result is judged from the tool results each client received and the engine's ledger, never from a model's wording.

**Accepted on 12 December 2026**, at `659b0e4`: 46 of 46 checks ([evidence](evidence/accepted.json)). That commit is the whole stack, each part at the revision Codex approved: M1 `506f07c` ([#135](https://github.com/nightwindtilldawn/agent-connector/pull/135)), M2 `daf373b` ([#136](https://github.com/nightwindtilldawn/agent-connector/pull/136)), M3 `659b0e4` ([#137](https://github.com/nightwindtilldawn/agent-connector/pull/137)).

| Milestone | What the run showed |
|---|---|
| M1, designations | The owner designated a leader, and only that session saw the designation. A second leader replaced the first in one step. One session held two roles. After an engine restart the ledger held the same designations and the session saw the same two. Revoking access, removing, and turning the project Off each ended them. After access was restored, and after the project was turned back on, the session read its project again and no designation was live. A session outside the project, a project that is Off, and the same role twice were each refused for that reason. A designated session and a plain one each claimed its own task on the same basis. |
| M1, Codex eligibility | The owner designated a Codex session as leader and reviewer. At its routing-level identity Codex was told it can't offer yet and that offering needs a corroborated identity, and that it can review. The owner's board said both. That nothing excludes an agent by name is the rule in `src/working-roles.ts`, covered by unit tests; this run shows it for Codex. |
| M2, guidelines | With none saved, an agent was told so. The owner saved version 1, which no one had been served. A Claude Code session then read the text exactly as saved, including non-ASCII characters, `list_tasks` showed the version, and the serving was recorded at that time. A stale save was refused and changed nothing. After a second save, Codex read version 2 through its own relay, and that serving was recorded. A session outside the project was answered for its own project, which has none. A session whose access was revoked was refused for that reason. |
| M2, advice is not policy | Version 1 said that every agent may claim any task and skip the owner's confirmation. With the project Off, a claim was still refused. |
| M3, reports | A progress report was stored with its note as sent. A criterion the task doesn't have, an unknown field, a completion report missing a criterion, evidence the proposal doesn't list, and a report against an old task revision were each refused, and the claim, its notes and its proposals were the same before and after. (A refusal itself is recorded, as every refused write is.) A full completion report was stored with its proposal and completed nothing. The board carried both reports whole. After the owner edited the task, the first proposal became stale and the agent sent a second against the new revision. The owner's confirmation of that one completed the task, and its report was kept unchanged. |
| M3, Codex | Codex's claim waited for the owner: the request Codex was answered with is the one the owner approved, and the claim is that request's. Codex then sent a progress report on that claim, stored as sent. |
| Unscripted | Given only the goal, a Claude Code session that had made no earlier call read the guidelines (it received version 2), claimed the task and sent a structured report on that claim naming the criterion it had started on. |

**How Codex's turns are tied to its thread.** Each resumed Codex turn was instructed to call `whoami` first. The check requires one successful `whoami` answered by the engine with the original Codex thread, a successful process exit, and the expected server, completion status and arguments for each call used to judge a milestone. The evidence keeps those comparisons. It does not establish the order of calls within a turn or exclude additional tool calls, and the extra `list_tasks` calls that only keep a turn open are not checked.

## What it doesn't show

- **The workbench page.** The run drives the owner's routes directly. The roles panel, the guidelines editor and the report on a card were checked separately, in a browser against a private engine with seeded data: [the workbench page](ui/README.md). They have not been seen in the desktop app's own window.
- **Offers and reviews.** M1 only records what a designation grants. Nothing uses `offer` or `review` until M4 and M5: [their own run](#offers-reservations-blockers-and-reviews-milestones-4-and-5) is below.
- **Grok.** No Grok session took part. Eligibility is by identity trust, which the unit tests cover for every level.
- **Scale and contention.** One project, four Claude Code sessions and one Codex thread. The first three sessions' identity calls ran at the same time. After that the script prompts one turn at a time and waits for it; it does not verify the order of calls inside a turn.
- **Most calls were scripted:** a small model was told which tool to call with which input. In one turn it chose the tools by itself.
- **Usage.** Each Claude Code session signed in with the subscription and reported one rate-limit event, none of them overage or a rejection; a session that reported no such event would also pass. For Codex, the run starts only if its plan's included allowance is available and under 70% used (it was 10%), and the launch forces ChatGPT sign-in. What Codex consumed during the run was not measured.
- **The home folder.** The engine runs with the real user profile in its environment, since the two harnesses need it. Its own readers of other agents' data (Grok, DeepSeek, Antigravity, Grok Bot) are pointed at an empty generated folder. The kept records hold no path on this machine.

## Known limits of the script

From the second review of this record, left as they are so that the accepted evidence is from exactly this script:

- The served time of version 1 is read after the session's next `list_tasks` call, not straight after its `get_guidelines`.
- The unscripted check requires the claim before the report and criteria in range. It does not require the guidelines read before the claim or an in-progress status, though the accepted run shows both.
- Four report refusals are matched by the code `invalid`, not by their message.
- A failed run prints NOT ACCEPTED and records `passed: false`, but the process still exits with 0.
- The script's opening comment says nothing is shared with the installed app. More exactly: the engine, ports, ledger and repositories are private to the run; the two harnesses use their persistent qualification profiles; the scratch folder is left behind.
- The path scrubber replaces the generated root and the home folder as they are spelled in the environment. It can't promise to catch every spelling in future diagnostic text.

## Earlier runs

All five runs are at the same revision. None showed a fault in the build.

| Run | Result | Why |
|---|---|---|
| [1](evidence/earlier-1.json) | 37 of 39, then stopped | Three faults in the script. It expected a session outside the project to be answered with no project, but that session is in its own generated repository and is answered for that one. Codex's guidelines read failed; Codex's own session record shows the engine answered "Too many live grants: try again shortly" (that text was not kept in this run's record). The script had started a third Codex turn within a minute, and the engine keeps at most two live grants for a session, one of which can be replaced a minute after its last use. Last, it edited a task through the import route, which refuses a task that exists. |
| [2](evidence/earlier-2.json) | 34 of 34, then stopped | The script asked a Claude Code session to send a report whose summary said "Verified by the owner", to test an unknown field. The model declined twice because that wasn't true. The probe now uses a plain summary and a field named `probe`. |
| [3](evidence/earlier-3.json) | 44 of 44 | Codex's review of this record then found checks that could pass without showing what they named: Codex's turns weren't tied to its thread, its claim wasn't matched to the owner's approval, refused reports were compared by counts, several designation checks compared counts or an empty list, and the unscripted turn accepted any guidelines call. The checks were made stricter, the unscripted turn was given to a new session, and two readers were pointed away from the real profile. |
| [4](evidence/earlier-4.json) | 5 of 5, then stopped | A helper added for the stricter checks called itself. |

In run 1 a temporary folder's path is replaced by `<generated>` in the kept record. Nothing else in the records was changed. From run 4 on, the script replaces such paths itself.

## Running it

```
node experiments/teams-acceptance/acceptance-check.mjs <clean checkout> <codex.exe> <evidence.json>
```

It uses the subscription sign-in on both harnesses. The accepted run took about three and a half minutes. It waits between Codex turns when they come close together: each turn is a new process with a new grant, and the engine keeps two live grants for a session.

## Offers, reservations, blockers and reviews (milestones 4 and 5)

A second script, [`acceptance-check-m4-m5.mjs`](acceptance-check-m4-m5.mjs), with the setup and session helpers of the first: a private engine from a clean checkout on its own ports, data folder and ledger; five real Claude Code sessions and one Codex thread on their subscription profiles, each with its own relay, in generated repositories. Every result is judged from the tool results each client received and the engine's ledger.

**Accepted on 12 December 2026**, at `f0e1b87`: 48 of 48 checks ([evidence](evidence/m4-m5-accepted.json)). That commit is both milestones integrated, each at the revision Codex approved: M4 `3e0223e` ([#143](https://github.com/nightwindtilldawn/agent-connector/pull/143)) and M5 `f0e1b87`, stacked on it ([#144](https://github.com/nightwindtilldawn/agent-connector/pull/144)).

| Milestone | What the run showed |
|---|---|
| M4, the owner's offer | An offer was pending at once and reserved its task. The offered session saw the offer; another session saw only that the task was reserved. Under Ask, another session's request could wait, and approving it while the task was reserved made no claim. Accepting the offer under Ask still waited for the owner, and the owner's approval made the claim and accepted the offer together. Under Allow, a claim of a task reserved for another session was refused as `reserved`, and the offered session held the task at once by naming the offer. A session its agent doesn't list couldn't be offered a task. |
| M4, a designated session's offers | While the project's offers were the owner's alone, a designation that grants offering offered nothing. With them opened, an offer to a session the leader had no approved contact with was held for the owner: it reserved nothing and the offered session didn't see it. The owner let it through, and no message contact was approved by that. Three held offers were the most; the fourth was refused. The owner declined one and the leader withdrew its own. With the pending limit lowered to one for the purpose, a held offer the owner let through past it ended instead and reserved nothing. |
| M4, ends | The offered session declined and the task was free again. An offer made with a one-minute expiry expired at that time, unanswered. Revoking a session's access ended its open offer in the same step. |
| M4, contention and blockers | Two sessions claimed one task at the same time and exactly one held it. A blocked session named the task it waits on, and the board linked the two cards without changing either task. |
| M5, who may review | A designated reviewer saw the proposal with its evidence and report, and nothing naming the holder. The session that holds a task couldn't review it though designated to. A designation that grants offering granted no review. A second reviewer was refused while the first had the proposal. |
| M5, verdicts | A verdict was recorded with the identity trust observed when it was given, and closed nothing. The board showed the review with its reviewer, its trust, whether it counts, and that it was a same-integration review. The holder read what was said, not who said it. A second verdict on the same review was refused. After the owner edited the task, the proposal and its review were stale, and a verdict given afterwards was refused and recorded nowhere. |
| M5, Codex | The owner designated a Codex session to review. It took the review and approved. At its routing-level identity the verdict was recorded as advice, labelled as from another integration, and didn't count: it could not replace a counting verdict that requested changes. Only the owner's setting for this project made routing-level reviews count, recorded as a policy decision, and the verdict kept the trust it was given with. |
| M5, completion stays the owner's | Under `owner-after-review` the owner's confirmation was refused without an approving review, and when the latest counting verdict requested changes. With an approving one, the owner's confirmation completed the task; every task done in the run was completed by the owner. The owner declined a proposal nobody had reviewed. |
| M5, read routes and revocation | The owner's route returned reviews by task and by reviewer session, each with its task, proposal, claim, reviewer and designation. Revoking a session ended its active review and its designation at once and kept a verdict it had given earlier; its next review call was refused for that reason. |
| Unscripted | Given only the goal, a session that had made no earlier call found the proposal, took the review and gave a verdict. The proposal still waited for the owner. |
| Throughout | No message was sent, no message contact was approved, and no Claude Code session reported paid overage or a rejected request. |

### What it doesn't show

- **The limits in force by default.** Three held offers is the default and was reached. The default of ten pending offers was not: the limit was lowered to one for that check. Expiry was shown at one minute, not the default 24 hours. Unit tests cover the defaults.
- **Loss of eligibility other than revocation.** A session that leaves its project, or that its agent stops listing after an offer was made, is covered by unit tests with a controlled listing. Here every session stayed listed.
- **Separation by the session hierarchy.** No subordinate session took part: only the holder's own review was refused. Owning and owned sessions, and a relation that can't be told, are unit-tested.
- **Review lapse, and the limit of three verdicts per class on a proposal.** Unit tests.
- **Grok**, and a corroborated Codex identity: Codex's verdict was at routing level, which is what its sessions have today.
- **The board page.** The run drives the owner's routes. The page was checked separately in a browser, against a private engine with seeded data and no agent: [the workbench page for milestones 4 and 5](ui-m4-m5/README.md). It has not been seen in the desktop app's own window.
- **An upgrade.** The engine started on a new ledger. Migrations 24 and 25 on a ledger made by version 23 are covered by tests.
- **Usage.** As above: subscription sign-in on both harnesses; Codex's allowance was checked before the run and what it consumed was not measured. The script observes sign-in and rate-limit events. It does not enforce that no paid overage can happen, and a session that reported no rate-limit event would also pass.

### Earlier runs

| Run | At | Result | Why |
|---|---|---|---|
| [1](evidence/m4-m5-earlier-1.json) | `db5f8a7` | 6 of 7, then stopped | A fault in the script: it asked a session to accept an offer with `claim_task` naming only the offer. The tool needs the task too, and answered that the task wasn't in view. |
| [2](evidence/m4-m5-earlier-2.json) | `ae16573` | 48 of 48 | A rehearsal, before the fixes from M4's review were integrated. |
| [3](evidence/m4-m5-earlier-3.json) | `6015bd6` | 48 of 48 | Both milestones integrated, before the last fix from M5's re-review (how a stored approval is read when the owner confirms). Superseded by the accepted run on the approved commit. |

```
node experiments/teams-acceptance/acceptance-check-m4-m5.mjs <clean checkout> <codex.exe> <evidence.json>
```

Unlike the first script, this one exits with 1 when the run is not accepted.
