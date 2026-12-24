# Antigravity Desktop owner replies

New Antigravity sessions use the [Antigravity CLI connection](antigravity-cli.md). Desktop stays connected for its
existing history. The live-reply work below is not being continued for everyday use.

The normal Workbench can read Desktop history. All four billing modes still block live replies.
A connected helper can supply presence and plan readings. It has no peer delivery, session creation,
MCP identity, tools, Stop or Run Plan capability. No helper install or account change is needed for the tests.

## Offline exchange

Run `node --test test/antigravity-desktop.test.ts test/antigravity.test.ts` on Windows.
The HTTP rehearsal uses the actual Workbench handlers with a disposable ledger, fixture index and
scripted peer. A separate command test uses Node as the fake language server. The scripted route has
no engine registration or settings switch. It rejects file-backed ledgers.

1. The desktop owner opens an existing indexed conversation. Paired browsers cannot list, open,
   send to or inspect receipts for scripted sessions. The normal read-only history keeps its existing visibility.
2. The fixture requires an explicit Provider Managed override on `antigravity-desktop` and current
   authorization for that session. The experimental ACP route uses `antigravity`. Neither row
   authorizes the other. The integration ID `antigravity` continues to identify Desktop history.
   No quota or compatibility result grants authority.
3. The engine refuses busy or unknown state and hands off one prompt synchronously with a fresh ID.
   There is no delayed queue. Revocation blocks subsequent handoffs. It cannot recall a submission
   already made. Receipt collection and response display continue.
4. A peer receipt must bind the session, prompt ID and native message UUID. The matching file must
   be new in that conversation, from the Connector sidecar, addressed to the session and contain
   the submitted text. A fresh transcript step must corroborate it. The transcript rounds time to
   seconds, so an ambiguous same-second match cannot confirm delivery. A successful command exit,
   heartbeat or assistant text alone never confirms delivery.
5. `started` means the prompt appeared in the conversation. The next send also requires terminal
   evidence for that prompt and an idle conversation. The reply itself comes from the Desktop index.
   An unconfirmed attempt times out after 15 seconds on observation. It stays blocked for the
   engine run, even after receipt cleanup (10 minutes after the deadline). Restart discards this
   in-memory state. Always check the native conversation before considering another send.
   There is no automatic replay or durable recovery. Both time limits need live measurement.

## Installed peer under development

The internal registration option defaults off. It needs an existing Desktop Provider Managed
override and uses the shared Windows installation pins for both files. The ordinary engine never
requests it. A fresh desktop-app request is scoped to one conversation and ends with its HTTP
response. A replaced file, withdrawn authorization or unknown turn state blocks handoff.
Only the scripted fixture requires an in-memory ledger. The installed adapter can use an engine
ledger, but it cannot create an override. Registration pins an existing Desktop override at
startup. After a change to that override, a new registration at restart is required even if
the same terms are restored. Other providers' decisions do not supply this consent.

The installed footer stays read-only. A future owner composer needs a separate readiness check
for rendering. It must never cache the authority supplied to a send request.

The revised helper writes local helper and server paths and a prompt receipt capability flag
to the channel heartbeat when both paths are pinned. These paths stay in the local data directory.
It does not search PATH. It accepts only a single ID-shaped stdout candidate and discards raw
output. Empty, oversized (over 16 KiB per stream), ambiguous and unrecognized output cannot prove
delivery. No helper receipt establishes terminal idle. The installed peer therefore refuses sends.
There is no new language-server query, installer action or change to the Desktop billing policy.

## Before any installed trial

Separate approval is required for real client execution, installation changes, access to real
accounts or credentials, billing authorization and deployment. No live trial is ready.
The [supervised probe procedure](antigravity-desktop-probe.md) describes the disabled exception.
It accepts only the fixed request with the exact owner statement in one desktop request.
Registration and consumption last only for one engine run. The owner statement can cover unknown
idle for that request alone. It cannot override a busy signal or qualify any future send.

- Establish how the installed build maps an exact `agentapi send-message` attempt to a native
  message UUID and reports conversation-specific busy and terminal state. The scripted peer supplies
  these signals. The current helper cannot. Verify the supported command, prompt limits, sidecar
  identity, ordering and index delay. Qualify an atomic idle check at submission and recovery after
  restart before relying on them. Continue refusing command-like input and ambiguous submissions.
- Verify caller identity and workspace authorization independently. Desktop owner authentication
  does not identify an agent for relay, tools, shared memory or project trust. Existing ACP approvals
  cannot be reused.
- Verify the vendor review dialog and helper lifecycle before changing any installed copy.
  The current installer writes an enabled setting directly. A new helper protocol would require a
  separately approved update. A newer engine treats an old helper's successful exit as unconfirmed.
  Verify the actual running helper and server against the selected files and qualify the
  command and its authority at dispatch before live use.
- Verify support and data boundaries for the helper's language-server quota requests separately.
  Do not infer overage protection, funding, entitlement or permission from plan readings.
- On Windows the shared compatibility watcher checks the Desktop language server image and staged
  copy when found. The Registry may display an unknown version. A previously recorded installation
  retires on failed discovery. These checks never execute the client. Measure the cost of scanning
  large message folders and logs before enabling repeated confirmation reads on real histories.
