# Shared Memory with an existing agent

Use **Settings → Knowledge → Shared Memory** in the Workbench. The owner and each agent act separately. No Memory launcher, extra inference request, experiment or billing-mode change is needed.

1. Use a trusted local Codex or Claude Code session connected to Agent Connector's ordinary MCP server. Register the local project and enroll it in **Knowledge**. The current Workbench supports one active enrollment at a time. Existing notes stay private.
2. Choose **Edit policy**. Existing enrollments stay **Manual**. On new enrollments the editor preselects **Project Trusted** with all permissions off. Until you save, only Manual is available.
3. In **Project Trusted**, select Read and Contribute separately for each eligible integration. Review the recipients and confirm before **Save policy**. This covers every eligible session of that integration, including future models, transcripts, hooks and workers. The client controls routing. The local process check cannot validate each downstream recipient. Choose Manual if you only trust certain sessions. Check **Session exclusions** before enabling, especially for old revocations whose complete history might no longer exist.
4. In **Manual**, ask the intended agent to call `project_memory_request`. Enter the code directly within five minutes. Check the full ID, integration, workspace and project. Never accept a forwarded code. Choose permissions, confirm the recipient scope and allow selected access. A manual pairing never removes an automatic exclusion.
5. To publish an existing owner excerpt, inspect its exact current text and share that revision explicitly. Private corrections do not replace a published pin. Hide the old pin before sharing its successor. To share only new findings, leave every owner excerpt private.
6. Ask the writer to contribute a non-sensitive finding, for example “The generated weather fixture retries once” with grounds “Observed in the isolated retry test”. This becomes unverified text visible to current and future authorized readers of this project. A write-only session cannot search it.
7. Open another eligible session with read permission. Ask it to search for “weather”, fetch the matching source, check its basis and cite the revision and digest. A snippet may omit a condition.
8. In Shared Memory revoke a session, hide a pinned revision or remove a finding. Subsequent operations, including old handles and retries, are checked again. Revoking a contributor leaves its existing contributions available until removed. Withdrawal cuts off the entire enrollment. Previously delivered text can persist in conversations.

## Managing access

An existing or new session can call `project_memory_status` to check permissions. A matching trusted session receives the configured rights on its next Memory operation, without a pairing prompt. Check the active grants for **Inherited from project** or **Paired manually** and review the latest 50 authorization events. A conversation that hasn't used Memory yet has no active grant.

Use **Revoke access** or exclude a disconnected session by its integration and full session UUID. Exclusions block automatic access across policy updates and reconnections. Only remove an exclusion when you want that session to qualify again. Switching to Manual clears active grants and pending codes. If the directory goes offline, use **Disable automatic access** to do this before it returns. A changed integration profile requires fresh consent.

## MCP tools

| Tool | Input | Result |
| --- | --- | --- |
| `project_memory_status` | None | Current read and contribution permissions and transport expiry |
| `project_memory_request` | None | Manual only. Matching code, session identity and expiry. Gives no access by itself. |
| `project_memory_search` | Optional `query` (omit it to browse), optional `before` from prior `next` | Up to ten recent matches with provenance, excerpt, verification status and exact citation handles |
| `project_memory_get` | `revision`, `digest` | Full shared record with author, time and grounds when supplied by its contributor |
| `project_memory_contribute` | `body` up to 4,000 characters and `grounds` up to 500. Automatic findings require `checkpoint` and use the shorter limits below. | Revision and digest for this unverified submission, or `{ "skipped": true }` for a filtered checkpoint |

Search uses the existing all-terms tokenizer and literal matching on shared bodies. Newest shares appear first. A citation identifies the exact text, without certifying its truth. Avoid secrets, personal data and absolute paths. No files, transcript imports or automatic promotion. A channel permits up to 90 calls and ten contribution attempts per minute per binding.

## Contribution checkpoints

An agent that has learned something other sessions could use should share one concise finding during its current turn. Routine success, plans, raw review comments and conversations should stay out of Memory. An example of a finding after a fix follows.

```json
{
  "checkpoint": "incident",
  "body": "Closing a stream must cancel its retry timer or the client sends a second request.",
  "grounds": "Disconnect rehearsal: two requests before the fix, one after."
}
```

The relay adds a fixed `memoryCheckpoint` reminder to a successful tool response at most once an hour per connection with a known project and both Memory tools available. A reconnect can repeat the reminder. These events qualify.

- `publish_plan` publishes a nonempty plan with every step completed.
- `report_progress` records a proposal with at least one verification result and all checks passed.
- `review_task` records an approval or a request for changes that counts under the project's rule.

The reminder carries no work content and performs no Memory operation. The agent decides whether there is a reusable fact and makes the separate call. Clients that ignore the advice may contribute nothing. No background turn, transcript scan or extra model is required. The [Team skills](team-skills.md) also cover discoveries and fixes outside these events.

1. Follow the owner's instructions. Only after checking a new fact yourself, call `project_memory_status`. Stop unless **both** read and contribute are true. Never request access to meet a checkpoint. The engine checks both rights again at submission because duplicate detection reads shared text. Manual and Project Trusted access rules still apply.
2. Choose `task` for verified work, `discovery` for a reproduced finding or `incident` for a verified fix. Give a single-line condition and consequence in `body` (32–480 characters) and a named check followed by a colon and its observed result in `grounds` (20–300). Omit personal details, paths, links, secrets and speculation.
3. Stop on refusal or skip. Never drop the label to retry. Explicit contributions at the owner's request keep their existing interface and can still use contribution-only access. Older clients that omit the label use that same path. The checkpoint limits apply only to labelled calls.

The engine checks the form of the evidence and filters common status updates. It cannot establish truth. Accepted records remain **unverified** in the same Shared Memory and appear on the viewer's normal refresh. The audit entry records the checkpoint kind and outcome without the finding text.

**Limits.** A session can add at most one finding per rolling hour and two per rolling 24 hours. The project can receive at most six per rolling 24 hours. These checks count visible agent contributions, including explicit ones, across restarts. They run in the same transaction as the write. Dismissing a record frees capacity. The engine compares the finding with the latest 100 visible shared bodies, including owner shares. It skips normalized matches and close word overlaps (at least eight distinct words in the candidate and 85% overlap by intersection over union, with matching numbers, operators and checked negations). A paraphrase, an older finding or a new submission after dismissal can recur. Dismissed text is never retained for these checks.

## Connection changes

A running session can pair if its MCP client lists these tools and its relay supplies the private continuity channel. After upgrading, refresh the MCP tools and reconnect the agent's MCP server if needed. A client caching its catalog until startup may need a new session. Manual requires a new approval after idle expiry (10 minutes), absolute expiry (8 hours), engine restart or connection replacement. Project Trusted rechecks identity, integration profile, project and current permission after these events. Requesting a tool can renew the transport's idle timer. No code can move a previous approval to a different connection.

A separate project or new enrollment requires a fresh conversation. When switching projects, do not copy the old context. If the thread is unavailable, Claude ancestry cannot be corroborated or the observed workspace no longer matches, fix that condition before pairing. A shell changing folders does not select another project. If a request fails, verify the new code and session in the Workbench. The initial Project Trusted profiles require the normal Windows Node relay directly under the native client. Check the [trust boundary](adr/0006-project-trusted-memory.md) before relying on a custom launcher. Never loosen a provider billing policy to fix a Memory permission.
