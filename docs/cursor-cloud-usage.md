# Cursor cloud agent usage

Cursor (Grok Build) runs some agents on its own computers. Their tokens are in no file on this PC, so Agent Connector asks Cursor's documented API for them. It is off until the owner saves a key. Sessions that run on this PC need no key: they are [counted from Cursor's log](agent-settings.md#cursor-grok-build-and-imported-history).

**Status: built and tested offline only.** No real account has been read yet. See [live verification](#live-verification).

## Which Cursor session is which

| Kind | How it's recognised | Where its tokens come from | Ledger key |
| --- | --- | --- | --- |
| Cloud agent | Agent id starts with `bc-` | Cursor's API, this page | `cursor-cloud:<agent>:<run>` |
| Desktop-local agent | A folder under `agent-host-daemon` or `agent-host`, or an `agent-` id | `usage.json` or `updates.jsonl` in that folder, when Cursor writes one. Otherwise the host's log, one reading per model call | `grok-native:…`, `cursor-log:…` |
| CLI session | A Grok CLI transcript with a Build model | The transcript | `grok:…` |
| Connector-managed session | Started by Agent Connector over ACP | The turn's own answer | `grok-acp:…` |

All four are reported under Cursor, each with its own label.

A cloud run and a local model call are different work, so both count. Cursor's documentation tells them apart by the id: `bc-` agents run in the cloud, and every other id runs on the owner's computer. This PC's log has no counts for a turn that ran on Cursor's computers. A session that was moved between the two is counted in both places, each for its own part. [Live verification](#live-verification) has to confirm that for a real one.

## What is asked

Only `GET`, only `https://api.cursor.com`, no redirects ([documentation](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints), read 2027-01-02, v1 in public beta):

1. `/v1/agents`: every agent of the account, archived ones included.
2. `/v1/agents/{id}/usage`: the tokens of each run.
3. `/v1/agents/{id}/runs`: when each run started and whether it ended.
4. `/v1/agents/{id}/usage?runId=…`: only when the agent has usage outside its runs (subagents, side chats), to give it to the right run.

Titles, prompts, results and repositories in those answers are not kept. The ledger gets ids, times and counts. The API names no model, so the model is "Unknown".

**Refresh and history.** A pass runs every five minutes. It reads the whole list and then only agents that are new, changed, still running or still missing a count. After 120 requests it takes no further agent; older agents follow in passes two minutes apart until all are read. That stays inside Cursor's limits (300 usage reads a minute, 6,000 an hour), and a "slow down" answer is obeyed. An agent that can't be read is skipped and asked for again after half an hour.

**Counting once.** Each run has one row, replaced when its count changes. Each run stands for itself: one without a count never holds back another. Losing the remembered state (`cloud-usage/cursor-cloud.json` in the data folder) only means reading everything again.

## Zero or not available

Cursor's staff confirmed on 2026-12-15 that personal accounts billed through an X subscription get zeros for every run, although the runs were metered ([forum 180742](https://forum.cursor.com/t/180742)). No fix date is given. So a zero is believed only when nothing contradicts it:

| Cursor's answer | Shown as |
| --- | --- |
| Counts above zero that add up to `totalTokens` | Measured |
| All zeros with a `usageUuid`, or after the run finished | Missing |
| Counts that are invalid or don't add up | Missing |
| All zeros, no `usageUuid`, the run was cancelled or failed over an hour ago | A real zero |
| All zeros while running, or within an hour after | Pending |

Missing runs are never added as zero. Usage says how many there are, and they are asked for again every six hours, so they fill in by themselves once Cursor returns them. A count already recorded is kept if Cursor later returns zeros. If that count was read while the run was still going, it isn't the whole count, so the run is listed as missing until Cursor gives the final one.

## The key

- It is a user API key from [grok.com/dashboard/api-keys](https://grok.com/dashboard/api-keys), or a team's service account key. No read-only personal key is documented: **a personal key can also start paid runs.** Agent Connector has no code that does, and sends only the requests above.
- The documentation prices runs. It states no charge for reading agents or usage, and doesn't promise that there is none.
- It doesn't say which personal plans may create a key. Cursor's plan table lists Plus without one.
- The owner enters it in a private desktop window, from **Usage → Cursor → Cloud agents → Connect**. Windows encrypts it for the signed-in user, for reading usage only, in the engine's data folder and apart from every key that can pay for a request.
- The Workbench page, the engine and the log never hold it. A separate short-lived process opens it, asks, and answers with numbers.
- A refused or removed key isn't tried again until it changes. Removing it keeps recorded usage.

No sign-in of Cursor's own apps is read, no session database is opened, and billing settings, budgets and allowances don't change.

## Another provider

A provider is one `CloudUsageSource` (`src/cloud-usage.ts`) and a line in `src/agents/cloud-usage-sources.ts`. The source knows the addresses, the answers and what counts as missing. Scheduling, backfill, duplicates and the ledger are shared.

## Live verification

Offline tests can't show that a real account's numbers arrive. This stays open until all of these hold:

1. The owner saves a key and the agent in question (`bc-…`) is in the list.
2. One of its completed runs has counts above zero from Cursor.
3. The same counts appear in Usage under Cursor, as "Cloud agent".
4. For a session that was moved between this PC and the cloud, Cursor's total for the cloud agent doesn't include the calls in this PC's log. The documentation doesn't describe such a session. If the total does include them, they have to be taken off before both are added.

The owner's sessions so far ran on this PC, so their tokens come from the log and not from here.

If every run comes back as zeros with a `usageUuid`, the reader works and Cursor's defect above is what blocks it.

## Tests

- `test/cursor-cloud-usage.test.ts` with the fake API in `test/fixtures/cursor-cloud.ts`
- `test/usage-key.test.ts`: the key's store and the reading process
- `node experiments/api-route-offline/setup-desktop.mjs <electron.exe> usage-key`: the private window
- `UI_PREVIEW_USAGE=1 UI_PREVIEW_CLOUD=1 node experiments/ui-components/capture.mjs --agents-only --label after --out <folder>`: each state in Usage
