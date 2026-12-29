# Reviewer continuity

A task in a team run is often reviewed more than once: it is sent back, corrected and reviewed again, sometimes by
another reviewer or after another worker took it over. Each of those sessions used to start from nothing. Now each
is shown what was found before.

Nothing new is stored. The history is read from records Agent Connector already keeps: the verdicts, the proposals
they were given on, and the order the ledger has them in.

## What a reviewer sees

For a task whose work was reviewed before, `list_tasks` adds `history` to the task's `review`:

```json
"history": {
  "rounds": [{
    "proposal": "…", "revision": 1, "verdict": "changes-requested", "at": "2026-12-27T03:10:00.000Z",
    "mine": true, "onCurrent": false,
    "summary": "Not every criterion is covered.",
    "findings": [{ "blocking": true, "criterion": 1, "text": "The work file has no line for this criterion." }],
    "answer": { "proposal": "…", "summary": "Done, with the review's finding fixed.", "limitations": null }
  }],
  "earlier": 0,
  "changes": { "since": "…", "evidenceAdded": [{ "label": "file, fixed", "ref": "work/b.md" }],
               "evidenceRemoved": [{ "label": "file", "ref": "work/b.md" }], "criteriaChanged": [] }
}
```

- `rounds`: every earlier verdict on the task's work, oldest first, at most the last eight.
- `mine`: whether this session gave that verdict. Nobody else is named.
- `onCurrent`: whether it was given on the proposal that waits now, or on one the holder has since replaced.
- `answer`: for a round that sent the work back, what the same holder reported when it next proposed. Where another
  session took the task over, its proposal answers nothing: it is that session's own work and gets a round of its own.
- `changes`: what differs between the last reviewed proposal and the current one, by the holder's own account.
  `criteriaChanged` is null where the task was changed between the two, since criteria are compared by position.

Only what was proposed and reviewed in the project the task is in now is read, by each record's own project. A task
that was in another project for a time brings nothing back from there.

## What a worker sees

The verdicts on a worker's own pending proposal were already in its claim. A session that holds a task or is offered
it now also sees `earlierReviews` on the task: the rounds on earlier proposals, its own or those of a session that
held the task before. So a worker that takes a task over starts from what the review found.

## Compact correction handoff

Call `list_tasks({compactReviews: true})` for a shorter first read. Each `review.history` and `earlierReviews`
fits in 4 KiB measured as standalone UTF-8 JSON with two-space indentation. This limit applies to each history
separately. The task list, current proposals, current verdicts in a holder's claim and other fields keep their
usual sizes. The same project and role checks run before selection. The engine reconstructs the view after a
restart from the same ledger, with no new record, permission or Shared Memory grant.

Histories that fit stay intact. For a larger history the engine favors the newest verdict and rounds with
blocking findings, then shows the selected rounds in ledger order. Each round keeps its proposal, revision,
verdict, first blocker if any, and the next same-holder answer including limitations where available. Long
prose may end in an ellipsis. The comparison retains its base proposal and criterion changes. Evidence
references are included whole or omitted.

When `omitted` appears, it counts missing rounds, missing findings (including the `blocking` subset), missing
added and removed evidence entries, and shortened texts (`excerpts`). These counts cover the usual eight-round
window. The `earlier` count still covers rounds before that window. Call `list_tasks()` for the full window
before deciding. A reported fix next to a contradictory limitation is still an unverified claim. Check the work
again even if a newer verdict approved it.

## Independence and regressions

- The history is data. Findings are what a reviewer reported, and an `answer` is what a holder said it did. An
  answer that shows any earlier round says so once, in a fixed `historyNote` beside the tasks, as every other
  agent-written field of `list_tasks` is framed.
- It decides nothing. Who may review, whose verdict counts and what completes a task are exactly as before. A
  verdict from before a reviewer change still completes nothing.
- A reviewer is still never told who holds the task, and a holder is never told who reviewed it.
- `changes` is the holder's account, not a diff of the work. A correction can break what passed before without any
  of it showing there. The reviewer's [default skill](team-skills.md) says to read the whole work against every
  criterion again and to report a regression as a finding of its own. The rehearsal has exactly that case.

Team's existing rule still holds: two change requests in a row on one claim mark the task as a `disagreement`, and
it waits for the owner. The owner then reads the same rounds on the Team page.

## Shared Memory

Continuity doesn't depend on Shared Memory. Memory access needs the owner's approval
([ADR 0006](adr/0006-project-trusted-memory.md)), and a reviewer without it must still be able to continue a
review. A reviewer that has project memory can read what is recorded about that part of the project, and
contribute lessons that outlast the task, with the existing memory tools and under the existing rules. Nothing
here writes to memory by itself.

## Limits

- A history is built per task. Findings on one task aren't shown to the reviewer of another.
- Nobody marks an earlier finding as resolved. The next verdict is the record of that.
- Outside a team run, a reviewer's and a holder's views are what they were.

## Where it is

- [src/team-review-history.ts](../src/team-review-history.ts): the read.
- [src/working-claims.ts](../src/working-claims.ts): `review.history` and `earlierReviews` in a session's own view.
- [test/team/review-continuity.test.ts](../test/team/review-continuity.test.ts): a second and third round with a
  regression, a reviewer that takes another's place, and a worker that takes a task over.
