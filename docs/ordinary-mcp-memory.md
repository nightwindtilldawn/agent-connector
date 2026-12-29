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
| `project_memory_search` | Optional `query` (omit it to browse), optional `before` from prior `next`, optional `compact` | Up to ten recent matches with provenance, excerpt, dispute indicator and exact citation handles. Compact pages fit 4 KiB |
| `project_memory_get` | `revision`, `digest` | Full shared record with author, time and grounds when supplied by its contributor |
| `project_memory_contribute` | `body` up to 4,000 characters and `grounds` up to 500. Readers can also supply `dependsOn`, `disputes` or `supersedes` | Revision and digest for this unverified submission |

Use [explicit evidence links](memory-lifecycle.md) when reporting a finding that relies on shared material. If its source is removed or superseded, readers lose access to that dependent finding too. The owner can inspect retained history. Correcting a private note has no effect on a published revision. An author can replace its own contribution. Disputes flag a conflict for readers to check.

Search uses the existing all-terms tokenizer and literal matching on shared bodies. Newest shares appear first. A citation identifies the exact text, without certifying its truth. Avoid secrets, personal data and absolute paths. No files, transcript imports or automatic promotion. A channel permits up to 90 calls and ten contribution attempts per minute per binding.

## Connection changes

A running session can pair if its MCP client lists these tools and its relay supplies the private continuity channel. After upgrading, refresh the MCP tools and reconnect the agent's MCP server if needed. A client caching its catalog until startup may need a new session. Manual requires a new approval after idle expiry (10 minutes), absolute expiry (8 hours), engine restart or connection replacement. Project Trusted rechecks identity, integration profile, project and current permission after these events. Requesting a tool can renew the transport's idle timer. No code can move a previous approval to a different connection.

A separate project or new enrollment requires a fresh conversation. When switching projects, do not copy the old context. If the thread is unavailable, Claude ancestry cannot be corroborated or the observed workspace no longer matches, fix that condition before pairing. A shell changing folders does not select another project. If a request fails, verify the new code and session in the Workbench. The initial Project Trusted profiles require the normal Windows Node relay directly under the native client. Check the [trust boundary](adr/0006-project-trusted-memory.md) before relying on a custom launcher. Never loosen a provider billing policy to fix a Memory permission.
