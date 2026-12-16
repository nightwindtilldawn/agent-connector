# Shared Memory P1 checks

These checks isolate three questions before considering any extension to automatic delivery. They use generated records. None changes a registered selector, grant, build, billing policy or R1 setting.

| Question | Command from the repository root on Windows with Node 24 | Interpretation |
| --- | --- | --- |
| Can stricter terms reduce irrelevant packets? | `node --test test/p1-retrieval.test.ts` | [Bilingual fixtures and counterexamples](retrieval.md) |
| Can a fixed scan budget reach older evidence? | `node --test test/p1-window.test.ts` | [Gains, losses and crowding](window.md) in the final packet. Only the number of ranked rows is bounded. |
| Does a scope index preserve the full decision? | `node --test test/p1-projection.test.ts` and optionally `node experiments/shared-memory-p1/projection.ts` | [SQLite comparison](projection.md) against the P0 oracle. Two connections to a disposable database exercise interleavings. |

The [overlapping scope evaluation](scope-index.md) extends the SQLite comparison to duplicate memberships, revocation during assembly, read selectivity and the cost of maintaining the secondary index.

The [P0 scoring protocol](../shared-memory-p0/trial.md) uses a 2,048-byte frame. The 4,096-byte counterfactual is strictly a packing diagnostic. Use `node --test test/p0-trial.test.ts` to exercise input drift, retained measurements and decision rules. Neither coverage nor synthetic timing measures benefit to a human or model.

## Desktop acceptance

After installing the locked dependencies, run these separately on Windows.

```powershell
npm.cmd run test:knowledge-ui
node experiments/knowledge-workbench/check.mjs --billing-blocked
node experiments/knowledge-workbench/check.mjs --claude-pilot
node experiments/knowledge-workbench/check.mjs --claude-observations
```

The first command builds the page. Each command starts a private workbench on a temporary project with a new in-memory ledger and a hidden Electron window. The checks exercise phrase and multi-term search, the complete quote, corrections, withdrawal and deletion. The blocked host rejects a complete request while trust is current, records a denial and creates no task. The other two opt-in fixtures use simulated model actions with real scoped reads of the corrected revision. The observation fixture also dismisses a proposal and checks that a subsequent task has no inherited proposal permission.

These checks do not launch Claude or Codex. Native client compatibility needs its [own qualification](../../docs/claude-compatibility.md). A mismatch in the tools sent to the generated Codex model counts as a material protocol change. The diagnostic names only the failed predicate. Stop for review and keep the current allowlist. Generated checks cannot approve access to real project knowledge or authorize a release.
