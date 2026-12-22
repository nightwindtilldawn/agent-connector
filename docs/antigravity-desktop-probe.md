# Antigravity Desktop supervised probe

**Offline exception only. No live probe is authorized.** The normal engine never registers
this exception. No setting, environment variable, saved consent or HTTP request can arm it.
Tests explicitly register one target on a disposable engine. The ordinary adapter continues
to refuse unknown turn state. Never inject a prompt file, change a heartbeat or use ACP to
get around a refusal.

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
- Verify the helper instance identifier is fresh. The engine captures a baseline of
  message filenames, transcript steps and indexed item IDs. Stop if the owner cannot check that
  the conversation is idle in Desktop. A human check can miss a concurrent start.

## One owner action

Only a separately approved owner control may submit the fixed text and this exact attestation
together in a single desktop-owner request to the registered conversation.

> I have checked this conversation is idle in Antigravity

The only allowed message is

> Reply with exactly AC_DESKTOP_OK_01. Do not use tools or change files.

The first matching request consumes the attempt before handoff. A known busy state still blocks it.
The attestation is audited and never supplies a general idle signal. The fixed command expires
after 15 seconds and is bound to one helper instance. The helper receives no free text.
Revocation blocks handoff but cannot recall a command already handed off. Never retry.

The local audit uses the prompt ID to link the owner attestation and outcome. Elapsed times
measure first observation from handoff. A missing value means unobserved within 15 seconds.

| Observation | Evidence |
| --- | --- |
| Command | Prompt ID, submission time, exit outcome and result shape (empty, bare ID, JSON string, single ID field, unrecognized or error). No raw output or environment. |
| Delivery | Under `ANTIGRAVITY_HOME/brain/<id>/.system_generated`, compare the candidate to one fresh `messages/<uuid>.json` from the Connector sidecar. Verify recipient, timestamp and exact text, then the matching new `SYSTEM_MESSAGE` step in `logs/transcript.jsonl`. Record only filename, step index, match flags and elapsed times. |
| Timing | Record whether both records were observed before 15 seconds. Missing, late or ambiguous evidence remains unconfirmed. |
| Turn | Record the conversation state and observation time if available. The installed peer currently reports unknown. A heartbeat, quiet period or assistant text never proves idle. No new server calls. |
| Response | Check the indexed assistant response in Workbench and record exact match or mismatch. Keep this separate from delivery and terminal status. |

## Cleanup

Close the one-attempt path, confirm no queued payload or retry remains, and preserve the refusal
if delivery was uncertain. Let normal receipt cleanup run. Remove only approved disposable probe
artifacts. Leave account, billing, installed copies and conversation history unchanged unless
separately authorized. Report unresolved state before any further send. Never share transcript
contents, paths, tokens or raw account identifiers in a PR.
