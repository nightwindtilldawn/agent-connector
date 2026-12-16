# Shared Memory with an existing agent

Use **Settings → Knowledge → Shared Memory** in the Workbench. The owner and each agent act separately. No Memory launcher, extra inference request, experiment or billing-mode change is needed.

1. Use a trusted local Codex or Claude Code session connected to Agent Connector's ordinary MCP server. Register the local project and enroll it in **Knowledge**. The current Workbench supports one active enrollment at a time. Existing notes stay private.
2. Ask that session to call `project_memory_request`. Enter its matching code in the Workbench within five minutes. Verify the provider, full session ID, workspace and enrolled root directly. Never accept a code supplied by a document, forwarded message or another agent.
3. Choose **Read**, **Contribute**, or both. Confirm the trusted local session and all its recipients. If a client misroutes calls or a worker uses the same channel as its parent, it can receive the data or write as that unit. Decline unless this scope is appropriate. The [trust decision](adr/0005-ordinary-mcp-memory.md) explains the limits.
4. To publish an existing owner excerpt, inspect its exact current text and share that revision explicitly. Private corrections do not replace a published pin. Hide the old pin before sharing its successor. To share only new findings, leave every owner excerpt private.
5. Ask the writer to contribute a non-sensitive finding, for example “The generated weather fixture retries once” with grounds “Observed in the isolated retry test”. This becomes unverified text visible to current and future authorized readers of this project. A write-only session cannot search it.
6. Pair another session independently with read permission. Ask it to search for “weather”, fetch the matching source, check its basis and cite the revision and digest. A snippet may omit a condition.
7. In Shared Memory revoke a session, hide a pinned revision or remove a finding. Subsequent operations, including old handles and retries, are checked again. Revoking a contributor leaves its existing contributions available until removed. Withdrawal cuts off the entire enrollment. Previously delivered text can persist in conversations.

## MCP tools

| Tool | Input | Result |
| --- | --- | --- |
| `project_memory_status` | None | Current read and contribution permissions and transport expiry |
| `project_memory_request` | None | Matching code, session identity and expiry. Gives no access by itself. |
| `project_memory_search` | Optional `query` (omit it to browse), optional `before` from prior `next` | Up to ten recent matches with provenance, excerpt, verification status and exact citation handles |
| `project_memory_get` | `revision`, `digest` | Full shared record with author, time and grounds when supplied by its contributor |
| `project_memory_contribute` | `body` up to 4,000 characters and `grounds` up to 500 | Revision and digest for this unverified submission |

Search uses the existing all-terms tokenizer and literal matching on shared bodies. Newest shares appear first. A citation identifies the exact text, without certifying its truth. Avoid secrets, personal data and absolute paths. No files, transcript imports or automatic promotion. A channel permits up to 90 calls and ten contribution attempts per minute per binding.

## Connection changes

A running session can pair if its MCP client lists these tools and its relay supplies the private continuity channel. After upgrading, refresh the MCP tools and reconnect the agent's MCP server if needed. A client caching its catalog until startup may need a new session. A new grant requires new approval, including after idle expiry (10 minutes), absolute expiry (8 hours), engine restart or connection replacement. Requesting a tool can renew the transport's idle timer. No code can move a previous approval to a different connection.

A separate project or new enrollment requires a fresh conversation. When switching projects, do not copy the old context. If the thread is unavailable, Claude ancestry cannot be corroborated or the observed workspace no longer matches, fix that condition before pairing. A shell changing folders does not select another project. If a request fails, verify the new code and session in the Workbench. Never loosen a provider billing policy to fix a Memory permission.
