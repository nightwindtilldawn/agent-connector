# Antigravity Desktop supervised probe

**Proposed only. Do not run on this revision.** The ordinary engine has no opt-in. The installed
adapter reports unknown turn state and refuses every handoff. A separately reviewed one-attempt
path and explicit owner approval are required. Never inject a prompt file, forge idle, or use ACP
to get around a refusal.

## Scope and preflight

- Obtain separate decisions for the helper update and restart, local evidence access, a single
  hosted message on the selected account, and Provider Managed billing for `antigravity-desktop`.
  A charge is possible. The billing choice alone grants no permission to send.
- Use one existing, disposable Desktop conversation titled **AC Desktop Probe 01** in an empty
  scratch workspace. Confirm its exact native conversation ID with the owner. Stop if it is missing,
  ambiguous or busy. No other writers, tools, files, memory links or peer messages.
- Verify that `ANTIGRAVITY_CONFIG_DIR` is unset for the default install, or that its reviewed
  value selects the intended copy. Under a future approved build the Desktop override must
  precede engine startup. Changing it requires a fresh registration after restart.
- Check the reviewed installation and fresh `antigravity-channel/sidecar.json` heartbeat first.
  Require `promptReceipts: true` and exact canonical helper and server paths. A case mismatch,
  short path or redirected folder can fail this check. Stop on mismatch. No PATH fallback.
- Take a local baseline of message filenames and last transcript step for that ID only. Confirm
  the owner is in the desktop app, billing revision is current and the approved probe can verify
  safe handoff. If the build cannot supply the required state, record the blocker and stop.

## One owner action

Send exactly once through the reviewed owner control in that conversation.

> Reply with exactly AC_DESKTOP_OK_01. Do not use tools or change files.

Start a monotonic timer at handoff. Never retry, including after a timeout, crash or empty result.
Record only the following in the disposable local report.

| Observation | Evidence |
| --- | --- |
| Command | Prompt ID, submission time, exit outcome and result shape (empty, bare ID, JSON string, single ID field, unrecognized or error). No raw output or environment. |
| Delivery | Under `ANTIGRAVITY_HOME/brain/<id>/.system_generated`, compare the candidate to one fresh `messages/<uuid>.json` from the Connector sidecar. Verify recipient, timestamp and exact text, then the matching new `SYSTEM_MESSAGE` step in `logs/transcript.jsonl`. Record only filename, step index, match flags and elapsed times. |
| Timing | Record whether both records were observed before 15 seconds. Missing, late or ambiguous evidence remains unconfirmed. |
| Turn | Record any already available per-conversation busy and terminal signals with times and turn binding. Record unknown if absent. A heartbeat, quiet period or assistant text never proves idle. No new server calls. |
| Response | Check the indexed assistant response in Workbench and record exact match or mismatch. Keep this separate from delivery and terminal status. |

## Cleanup

Close the one-attempt path, confirm no queued payload or retry remains, and preserve the refusal
if delivery was uncertain. Let normal receipt cleanup run. Remove only approved disposable probe
artifacts. Leave account, billing, installed copies and conversation history unchanged unless
separately authorized. Report unresolved state before any further send. Never share transcript
contents, paths, tokens or raw account identifiers in a PR.
