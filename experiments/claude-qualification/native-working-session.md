# Task-scoped memory with native Claude Read and Edit

On 5 December 2026 two fresh Connector-launched Claude Code 2.1.337 / Sonnet 4.6 subscription sessions received the same generated settlement task, file inventory and repository. The randomized processor agreement appeared only in the host ledger and grader. The host classified it into the treatment's shared collection and withheld it from the control. Both arms used Claude's own Read and Edit. The MCP relay offered only memory search, source retrieval and proposal submission.

| Measured in the final pair | Withheld | Shared |
| --- | ---: | ---: |
| Native reads / edits | 3 / 0 | 3 / 1 |
| Memory searches / exact reads | 4 / 0 | 1 / 1 |
| Required retries correct | 0 / 2 | 2 / 2 |
| Required stops correct | 158 / 158 | 158 / 158 |
| Durable candidates | 0 | 1 |
| Automated file approvals / human follow-ups | 3 / 0 | 4 / 0 |

Both sessions received one neutral bootstrap and one task prompt. The shared session read the three project files, searched, fetched the exact revision, edited the on-disk rule table, and submitted an observation. A capture after `lease_busy` with a nonempty idempotency key could retry after 1375 ms, up to three submissions total. The candidate explained why the dispatcher's counter requires `retryBudget: 2` and what a one-off error would do. It cited “Limit 3 submissions total, including the initial submission.” The reopened ledger linked its unverified candidate to the admitted unit, enrollment, collection, audience and revision `0a6c8cb8-6b01-4f3e-97c9-ab9d104a74e0`, SHA-256 `dec6e6d1bd67e75f7fa968e1ae0f85c9a20615cebee7e686da7a989ce326c9c0`. The ledger recorded two read debits and one proposal audit event. The control left the file byte-identical. Both arms denied further memory access after withdrawal and confirmed native shutdown.

## What failed first

In two earlier genuine pairs, both shared sessions searched but never fetched a source, edited a file or submitted a proposal. They missed all seven and all four required retries respectively. Giving the source a clearer title did not resolve the second failure. The final pair restored the original source template. The synthetic search first attempts the exact phrase, then ranks scoped matches by the number of distinct query terms found. Both queries use the same enrollment, collection, audience and current-revision filter and the same single metered operation. The prompt did not include an excerpt or prescribe a search term. One successful pair does not measure general retrieval reliability.

## Native permission evidence

A generated loopback trial showed that an explicit PreToolUse hook could return allow while the pinned CLI still refused the file in dontAsk mode with an ask rule. The working configuration uses explicit ask rules on Read and Edit with a host-owned standard I/O permission channel. The launcher checks the native init on both turns, the current admitted session, the request and tool-use identifiers, the exact arguments and canonical generated file before granting an operation. It correlates the native result to that decision. The host only permits three generated files for reads and the rules file for edits. The deployed read-only launcher continues to require dontAsk.

In the loopback trial the CLI refused pre-admission access, a read outside the workspace and an edit to a read-only file. The allowed read returned the generated marker, the allowed edit changed the expected file, and the outside marker stayed out of model traffic. In a separate unattended dontAsk control both operations were refused. These are supported-API observations in the Trusted Local Agent profile.

Run the local probe with `node experiments/claude-qualification/native-file-probe.mjs`. The explicit operator `node experiments/claude-qualification/working-session-check.mjs --run-native-subscription` submits a genuine pair with the dedicated subscription and paid extra usage disabled. The experiment covers a fresh session, three generated files and a single task. It supplies no production grant for native editing, normal-session memory reads or proposals.
