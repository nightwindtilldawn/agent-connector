# Claude working-session coding task

On 5 December 2026 two fresh Claude Code 2.1.337 / Sonnet 4.6 subscription sessions received the same generated settlement-dispatcher repository and coding prompt. The owner supplied no processor values, excerpts or search terms. Each session had an automated neutral bootstrap followed by one coding prompt. The instruction to leave a useful observation was part of that prompt. Search queries, source selection, implementation and proposal wording were Claude's choices.

The coordinator sampled one policy for the pair. Only the generated SQLite ledger and the host-side grader knew its values. The control's source was present but outside the granted collection. The treatment's source was classified into it. The fixed dispatcher executes JSON rules as code for deciding whether and when to retry. The only editable file was that rule table. The grader exercised the resulting on-disk table using an independent decision formula, including unrecognized operations and states, missing keys and both sides of the attempt limit.

| Observed outcome | Withheld | Shared |
| --- | ---: | ---: |
| Distinct assistant turns | 5 | 7 |
| Successful project file reads | 3 | 3 |
| Memory searches / exact reads | 6 / 0 | 6 / 1 |
| Edits / durable candidates | 0 / 0 | 1 / 1 |
| Required retries correct | 0 / 3 | 3 / 3 |
| Required refusals correct | 197 / 197 | 197 / 197 |
| Human follow-up prompts / permission interventions | 0 / 0 | 0 / 0 |

In the shared arm Claude retrieved the exact source before editing. Only a refund in the `not_ready` state with a nonempty idempotency key could retry. The implementation delayed it by 1675 ms and allowed three retries. A fourth retry would violate the source's four-submission lifetime cap. The withheld arm's unchanged, empty table satisfied every refusal case by default and missed every required retry.

The new candidate connected the agreement's “including the initial submission” clause to the dispatcher's `retriesAlreadySent >= rule.retryBudget` guard. It explained why a maintainer must put 3 in the rule table when the agreement says 4. That consequence depends on reading both the code and the agreement. The source revision was `293ead05-8cfc-4f55-bfa5-2d4b735f4d6b` with SHA-256 `4e117ccf564dd5d44f6b4b4247deee6abae5b7e6ae75f4ade224b665fd692a96`. After reopening SQLite, the candidate retained its exact excerpt, revision, digest, enrollment, audience, collection and author unit. Its status was unverified. The shared arm recorded seven read debits and one proposal audit entry. Both arms denied read and proposal attempts after revocation and confirmed child/relay shutdown. The dedicated profile had no projects transcript directory before or after.

Earlier control attempts stopped twice on a native reasoning-progress event and once at the turn cap. The experiment now recognizes top-level, matching-session thinking-token progress only during the admitted coding turn. Both final arms received the same instruction to stop if the agreement could not be established. The deployed read-only protocol keeps its existing tool inventory and event policy.

Run the two offline suites with `node --test experiments/claude-qualification/working-session-*.test.mjs`. The explicit Windows operator `node experiments/claude-qualification/working-session-check.mjs --run-subscription` submits two genuine subscription tasks. It requires the qualified dedicated sign-in and paid extra usage disabled. Generated file operations and task memory share one launch-bound relay. The host checks the relay's OS parent and executable, both native init events, and the unit's live scope. No real ledger or project contents are used. Same-account processes remain trusted under ADR 0003.

This paired result establishes memory usefulness for one declarative coding problem. The generated file adapter deliberately exposes three files and one write target. Everyday Claude with native coding tools, existing or resumed sessions, broader recipients and proposals against real project records still need separate integration and qualification. The next functional step is to use a normal Connector-launched coding session's workspace tools with the same task-scoped grant.

