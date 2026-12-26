# Billing upgrade and owner choices

This four-mode design supersedes [proposal #130](https://github.com/nightwindtilldawn/agent-connector/pull/130). It retains the per-provider overrides and per-turn evidence requirement. The proposal's permissive Off state, automatic opt-out on upgrade and browser policy edits are withdrawn. Existing installations have no recorded consent to provider-controlled charges.

**Merged on 12 December 2026** (PR #142, `df74f55`). The merge does not grant permission to deploy or test paid work. Keep the current build if an essential route is unavailable or if uninterrupted delivery is required.

## Before switching versions

1. Check the table below against the queues you use, including automatic return paths. Finish pending conversations and review held messages and pending replies. Already submitted work can still be billed. Coordinate downtime before changing versions.
2. Once rollout is separately approved, quit the old engine normally, retain the previous build and back up the entire stopped data folder. Verify the backup on a disposable copy. Never open the same folder with two engines.
3. Start the new desktop app. For a pre-23 working ledger, **Defer** is the default. It leaves the ledger unchanged. Reopen the previous build to continue. Headless startup stops before migration and directs you to the desktop app. An already-running engine keeps its existing behavior.
4. **Upgrade with Subscription Only** applies migration 23 after working-state migrations 20–22. Projects and existing records are retained. Fresh installs use the same restrictive policy. No provider receives consent. Native delivery will pause until you explicitly configure each supported destination. Normal headless startup resumes after migration.
5. To roll back, stop the new engine, retain its data separately and restore the complete pre-upgrade backup with the old build. Changes made since the backup will be absent. Never lower the schema number or reuse an experimental billing database from the old version-20 prototype.

## Desktop owner configuration

In **Settings → Usage & Billing**, leave Subscription Only on for destinations requiring evidence of included usage without paid fallback. Turning it off selects Strict Budget. Neither budget mode currently qualifies any shipped paid queue. A dollar amount alone cannot enable one.

For a supported queue, expand the provider, turn off **Use global defaults**, turn off **Subscription Only** if needed, choose **Provider Managed**, read the warning, acknowledge it and save that provider. Check the saved override and repeat separately for any return destination. The provider controls charges across sessions, including credits, overage, API billing and configured automatic refill. Connector supplies no spending ceiling, monitoring or automatic stop in this mode. No credits are purchased by Connector.

To revoke, select Subscription Only on that provider and save. Restoring inheritance applies the current global rule. Changing global defaults leaves overrides intact. Recheck held work and pending native fallback before enabling a queue. Revocation cannot recall work already submitted. Paired browsers can inspect policy. Agents cannot edit it.

| Operation | Current support |
|---|---|
| Codex and Claude Code native messages and replies, retries, held releases and native fallback | Provider Managed only, per receiving provider. Existing permissions still apply. |
| Queued Codex question answer | Requires Codex Provider Managed. Skip remains available. |
| [Trusted Local Grok Build](../experiments/grok-acp/supervised-native.md) | Off at startup. A qualified installed release requires per-provider Provider Managed acceptance and separate one-session desktop trust. Subscription Only remains limited to the offline rehearsal. |
| [Antigravity CLI](antigravity-cli.md) | Select a reviewed release in Agents before setting Provider Managed for Antigravity CLI. Each session needs separate trust. Desktop history and quota readings grant no permission. |
| DeepSeek and Antigravity Desktop native turns, Claude memory bootstrap and tasks, hosted Grok via AppContainer | Blocked in all four modes. The old supervised Grok file and switch cannot authorize execution. |
| Inspect sessions, collect an existing pull reply, stop, dismiss, withdraw trust | Existing access and retention rules continue. Answering a live permission hook can let an existing external turn continue. |

Strict Budget requires a verified task ceiling. Monitored Budget needs separate overshoot acceptance, timely attributable estimates, targeted cancellation and final settlement. It can exceed both budgets. See [qualification evidence and acceptance gaps](billing-qualification.md). R1 execution and spending restrictions remain independent.
