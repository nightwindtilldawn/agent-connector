# Independent workstreams · verification record

Draft PR [#300](https://github.com/nightwindtilldawn/agent-connector/pull/300) implements [ADR 0009](adr/0009-team-workstream-independence.md) on top of `dd8a4aa4`. See [operating and rollback steps](team-workstreams.md) and [delegated worker policy](team-workers.md). The independent reviewer is a separate Codex session. Implementation helpers count as authors.

## Repeatable evidence

Use a Windows development environment with Node 24, the repository dependencies, Windows junction support and a temporary synthetic profile. Use one worktree for the build and its screenshots. The walkthroughs launch hidden test windows. They never require real client sessions.

```powershell
npm.cmd run check
npm.cmd run build:web
npm.cmd run team:rehearsal -- --shots dist/rehearsal
node experiments/team-page/capture.mjs --only room --room workstreams --out dist/ui
npm.cmd run test:interface
```

The first 15 targeted tests passed against a fixture-only scoped index before opt-in was enabled. The same 15 passed with migration 46 and no fixture override. Further tests cover corrections below. The original project-only index is still exercised as a negative control. These fixtures use synthetic sessions, billing proofs, local temporary ledgers and fake provider handoffs. Passing them does not qualify or authorize a real provider.

| Investigation criteria | What to verify | Evidence in this tree |
| --- | --- | --- |
| A01–A04 | With three open workstreams, changing one leader preserves the other two and the project role. Each first proposal starts at 1. Replacing one's proposal, editing as owner or changing leader affects only that history. Replayed decisions fail. | [Plan and target tests](../test/team-plans.test.ts), [scoped room](../test/team-scoped-room.test.ts), [room walk](../experiments/team-page/workstreams.cjs) |
| A05 | One approval atomically creates the expected tasks, dependencies and delegations. Duplicate or stale approvals, task conflicts and partial failures leave no partial work. | [Plan approval tests](../test/team-plans.test.ts) |
| A06–A08 | Three simultaneous budgets of 12, 20 and 3. Exhausting one does not consume another. Recheck sender, recipient, placement, movement, held contact, pull, resend, fallback, late reply, prompt refusal, restart and uncertain retention. | [Delivery and debit tests](../test/team-runs.test.ts), [enrolled ACP](../test/antigravity-cli.test.ts), [ACP queue](../test/acp-session.test.ts), [billing](../test/billing.test.ts) |
| A09–A11 | Check ownership inside transactions. Confirm simultaneous blockers, late replies, claim and offer rules, reviewer cutoff, independence and recovery. A queued prompt alone gives no answer credit. | [Wake and blocker scenarios](../test/team-wakes.test.ts), [blocker engine](../test/team-blockers-engine.test.ts), [task rules](../test/team-work.test.ts), [worker tests](../test/team-workers.test.ts) |
| A12–A14 | Preserve visibility rules. With one machine slot, the two eligible streams alternate A/B/A/B after a memory hold. A one-hour turn protects nested and aliased paths past stop. A verified separate worktree is available. | [Leader view](../test/team-leader-view.test.ts), [organization boundary](../test/workstreams.test.ts), [capacity tests](../test/team-wakes.test.ts), [checkout tests](../test/team-runs.test.ts) |
| A15–A17 | Local pause and stop, global pause, explicit Off, exact affected runs, recipient changes, held presses, drafts, retries, delayed navigation and history. Inspect light and dark captures at 1440 × 900 and 390 × 800. | [Room walk](../experiments/team-page/workstreams.cjs), [scoped room](../test/team-scoped-room.test.ts), [eight-point rehearsal](../test/team/combined.ts) |
| A18–A19 | Upgrade earlier milestone ledgers and a paused leaderless run with 55 prior goals. Verify IDs, balances and history, integrity check, stale mode revision, incomplete schema refusal, downgrade rejection, drain and return to single mode. | [Legacy and migration tests](../test/team-plans.test.ts), [earlier schemas](../test/team-wakes.test.ts), [offers and claims](../test/team-work.test.ts), [room walk](../experiments/team-page/workstreams.cjs) |
| A20 | Keep access, designation and project identity gates independent of organization and launch. No worker mechanism writes a memory grant. The existing memory suites cover Manual, Project Trusted, excluded and private data policies. | [Role gates](../test/working-roles.test.ts), [worker eligibility](../test/team-workers.test.ts), [ordinary memory](../test/ordinary-memory-mcp.test.ts), [session memory](../test/session-memory.test.ts), [memory decision](adr/0006-project-trusted-memory.md) |
| A21–A26 | Default owner-only requests, explicit desktop grants, stale approvals, repeat and divergent requests, limits, provider, model and readiness gates, same-folder reuse, failed and ambiguous dispatch, cancellation and restart. Recheck a returning worker and preserve reviewer separation. | [Worker lifecycle and composed engine](../test/team-workers.test.ts), [receipt recovery](../experiments/team-page/workstreams.cjs) |

## Independent review history

| Review | Finding and correction |
| --- | --- |
| Design · `m-6122740a3476` → `m-722eb88b2bc7` | The revised design preserved ordinary traffic, bound both endpoints through waits and added a final owner handoff check. The reviewer approved the ADR blob `18decf1f28a3366669442e8a857f41eab4f20df6`. |
| Leadership · `cb5d5b0f` · `m-f15fd2c61e52` | The reviewer reproduced premature opt-in, reuse of a dormant leader, uncertainty losing an owner hold, and shared turn evidence. The migration gate, participation generations, durable recording, fail-closed dispatch and independent receipts are exercised in the revised tests. |
| Delivery · `d812765d` · `m-b52cd5c9f5b4` | The enrolled queue lost the last check. Acknowledgement and retention could prematurely release a session. Wake reads and mixed-mode destinations needed stronger attribution. Corrections include `3003e2f8`, `25e01092`, `49d2e2f8` and `f7789e5e`. |
| Page and workers · `1d889dbd` · `m-b340f7cdb087` | Refresh could reuse stale consent. A returning worker or an orphaned reservation could be mishandled. Stopped duties needed a recovery path. The follow-ups bind replacement consent, recheck at commitment, cancel undispatched reservations and expose nonterminal receipts in history. |

After the first hosted run, targeted checks passed for the earlier ledgers, the isolated test-home import order, the tool declarations and role registry, checkout dependencies and unchanged guidelines. The worker walk deliberately changes the displayed worker while retaining the old view's binding. The earlier UI kept consent on the wrong session. The revised panel requires the owner to check again. The walk also confirms single mode at revision 2 and reopens the ended plan and released duty after reload.

The PR description records the final reviewed commit and CI result so recording a verdict does not change the reviewed source. Rollback and upgrade evidence uses copies. There is no production migration or live billing trial.
