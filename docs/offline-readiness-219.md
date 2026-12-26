# Offline queue #219

**Finished.** The three drafts below (PR #220 to #222) were closed, and their work merged as PR #224 on 21 December 2026 (`6fb71c7`). The values still fixed in the code are listed in [Native client compatibility](client-qualification.md), under "Values still fixed in the code". The rest is the record of that review.

All three drafts start from `eb1398f`. No production installation, real sign-in, provider launch or paid service is needed. Each pull request records its exact head, tree and Windows CI. Independent review is outstanding. Use the component branches once each. The version proposal `4a98483` is included in #221.

| Workstream | Branch | Local Windows result (passed / failed / skipped) |
|---|---|---|
| #218, draft #220 | `codex/218-existing-ledger` | 69 / 0 / 0, plus 7 / 0 / 0 on the alternate runtime |
| Installation changes, draft #221 | `codex/client-channel-identity` | 79 / 0 / 0 |
| Review and lifecycle, this draft | `codex/219-offline-readiness` | 203 / 0 / 0 |

Run each command from the corresponding worktree with project dependencies available. The first two belong to #220. The Windows hard-link fixtures need a disposable NTFS directory that supports links. A restricted scratch sandbox returned EPERM on link creation. The same tests passed with ordinary Windows scratch access without permission changes. Tests use synthetic data and disposable ledgers.

```powershell
node --test test/diagnostic-ledger.test.ts test/client-restart.test.ts test/diagnostics.test.ts test/compatibility-boundaries.test.ts test/client-compatibility.test.ts test/review-preflight.test.ts test/registry.test.ts
& (Get-Command node -All)[1].Source --test test/diagnostic-ledger.test.ts test/client-restart.test.ts
node --test test/client-*.test.ts test/compatibility-boundaries.test.ts test/diagnostics.test.ts test/isolated-version-contracts.test.ts test/codex-executable.test.ts test/native-releases.test.ts test/grok-installed.test.ts test/registry.test.ts
node --test test/practical-review.test.ts test/native-session.test.ts test/native-releases.test.ts test/grok-recovery.test.ts test/grok-acp.test.ts test/execution-profile.test.ts test/grok-installed.test.ts test/review-preflight.test.ts test/knowledge-claude-read-launch.test.ts test/knowledge-codex-surface.test.ts test/registry.test.ts
```

The primary runtime was Node 24.19.0 and the second was 24.24.0. Use the latter directly if local command order differs. Check TypeScript, Biome, `git diff --check` and the full clean Windows workflow before integration. Test counts overlap.

## Findings and remaining decisions

- **Ledger.** #220 removes the database between validation and SQLite open under a mock. The create-on-open control leaves an empty file. Existing-only open refuses without creating a database, writing observations or running a probe. Substitution, contention, invalid schema and valid escaped paths are separate cases. A deleted or restored ledger cannot prove historical continuity. Keep the same ledger for the full life of a qualification.
- **Codex and Grok.** #221 covers moved packages while the old file survives, PATH precedence, same-name signer changes, missing file versions, independent installations, cross-provider refusals and restart floors. #217's digest is the historical Standalone 1.0.106 file. It does not establish any Unified upgrade. Follow [the proposed operator procedure in #221](https://github.com/nightwindtilldawn/agent-connector/blob/cc0405b4f8c0fd9fd4c6f523726d89cfeca5b741/docs/client-qualification.md) only after separate approval, using an independent digest and the exact channel and identity. No Unified version probe is available on this evidence.
- **Claude.** The disabled entry returns before any process or ledger access. Previously, injecting `is_using_overage: true` into the usage envelope beside a nested disabled extra-usage flag could still yield an available verdict. An explicitly contradictory account or settings field had the same problem. The new fake reviewers verify zero messages and one close. A delayed inspection cannot extend freshness. A structured rate-limit result previously returned a generic incomplete state. Now it pauses. A success frame that carries an error or funding conflict cannot complete a review. No automatic retry or strict-mode change.
- **Grok lifecycle.** Withdrawing consent during initialization creates no session and consumes the attempt. During a prompt, withdrawal cancels once, suppresses late text and prohibits further sends even when cleanup needs another close. Missing or partial replay quality refuses recovery. Inexact history stays explicitly incomplete even with a full provider marker. An upgraded installation needs fresh evidence and consent. Restoring the original file after replacement cannot recover its spent trial. These are scripted transport and non-executable installation checks. They do not certify OS process cleanup, provider-side session revocation, charge settlement or Windows password invalidation on a real trial.

**Future authorized evidence.** Keep [Practical Subscription Review](practical-subscription-review.md) off. Verify a dedicated child's exact login generation and account, first-party status, effective settings, Fast off, extra usage off, absence of alternate funding, model entitlement, fresh quota windows and reliable exhaustion behavior on the chosen build. Verify one send, no background spending, no retry and confirmed teardown. A current window does not guarantee a whole review or a hard cost cap. For Grok, independently establish Unified provenance and exact release, review account, model, filesystem disclosure and billing separately, and require owner approval before one supervised prompt. Keep the temporary Windows account disabled and the mandatory cleanup gate intact. No collaboration, recovery, API funding or trust follows from these checks.

## Legacy release restrictions

| Consumer | Current gate and evidence | Smallest next step |
|---|---|---|
| Claude Memory | `knowledge/claude-read-launch.ts` checks `claude-builds.json` by digest and init version. `claude-task-launcher.ts` checks profiles and the separate one-shot project build. See `knowledge-claude-read-launch` and `knowledge-claude-task-launcher` tests. | Compare a generated read-only initialization against a separate Registry operation. Leave tools, plugins, subscription, pilot and owner grants unchanged. |
| Codex tasks | `knowledge/codex-task-launcher.ts` distinguishes generated `codex-builds.json` from `codex-subscription-builds.json`. `codex-surface.ts` selects the reviewed wire contract. See `knowledge-codex-task-launcher` and `knowledge-codex-surface` tests. | First compare one generated loopback handshake with its existing surface. Require independent subscription evidence for any genuine recipient. |
| Grok rehearsal | `grok-managed.ts` pins the 2.0.15 build. `grok-profiles.ts` checks exact bytes and size. `grok-local.ts` rehashes staging. See `grok-launcher`, `grok-installed` and `native-releases` tests. The installed trial uses a separate catalog and operation evidence. | Verify the distribution first. Later compare ACP negotiation and cleanup independently, retaining the hosted block and existing staged digest. |

The historical Standalone experiment, delivery snapshots and qualification reports document prior results. They cannot authorize another operation or installation. Keep existing live gates decisive during comparison. Start with the generated Codex handshake when independently authorized. Its generated and subscription lists are already separate. No new allowlist, automatic enrollment or change to live gates is needed here.
