# ADR 0004 · One project grant for the lifetime of a task session

**Proposed for owner decision.** Project knowledge remains owner-only. Approval would authorize synthetic implementation and qualification under this policy. Enabling any agent on real data requires a separate owner decision.

## Decision requested

Let the owner authorize one fresh Connector-launched session to work with one enrolled project's Shared Knowledge for a task. The owner chooses the source collection, receiving audience, permitted operations and expiry once. Qualified foreground in-process workers share that grant. The session may search, retrieve and contribute within it wherever it works. Sharing an individual memory remains an optional handoff.

The engine binds the grant to the live authorization unit. It derives the project and write destination from that grant on every call. A task description, directory, MCP root, model-supplied ID or tool argument cannot select a different project. Changing projects requires a fresh, independently authorized session with clean context. No resume of the previous context, grant stacking or retargeting. If a task genuinely needs both projects' knowledge, the first version does not authorize that combined task.

## Source and audience boundaries

Start with one owner-approved collection of existing Connector record types in the enrolled project, such as project evidence explicitly classified for the approved session audience. The owner opts into a bounded definition that covers current and future eligible records and revisions. New eligible records become searchable automatically. An owner-private or unclassified record stays private, including in an enrolled project. Broadening the definition, adding a source class or changing a recipient requires a new authorization. Withdrawal and narrower record restrictions take effect immediately on subsequent operations.

Search only the intersection of the live grant, collection, source permissions and approved recipients, including the model provider, transcript handling and configured hooks. Apply these checks before matching, ranking, counting or making snippets. Recheck all contributing sources before returning results or committing a write, including retries, pages, cached views and handles. A forbidden record cannot influence what the caller sees. Retrieval returns bounded evidence with its exact revision, digest and provenance. Pins identify the evidence used. They need no separate owner approval for each read.

For the first contribution, accept a typed observation consisting of scoped references to current evidence from the same project, a bounded span and an allowed classification. Validate those references in the engine and retain their source and audience restrictions on the candidate and its derived uses. Record the unit as author and show the candidate's verification status. The agent can file it autonomously. Free text, raw paths, caller-selected destinations and arbitrary attachments are outside this first operation. Automatic extraction from workspace documents is a later source expansion requiring privacy and provenance qualification. The first milestone can operate entirely on the project's existing eligible ledger records.

## Cross-project disclosure

If an A-authorized session opens B, its memory tool still searches A and its proposals still land in A. B records and even their existence remain outside its grant. The workbench and tool results should identify the authorized project so an agent or owner can recognize a mismatch. When available, record coarse placement diagnostics such as same project, different project or unknown. Raw paths, queries and content stay out of audit.

The owner would accept that an agent editing B can incorporate an A result into B's files, conversation or an otherwise permitted message. Conversely, B's text can influence which A evidence the agent selects or how it classifies it. Typed references prevent directly submitting B's body as an A observation. They cannot establish the truth or motivation of a proposal. Revocation cannot recall information already delivered. Use separate clean sessions for work that must stay apart. ADR 0003's same-account risks still apply. Remote or untrusted configurations remain ineligible.

## Implementation and qualification

Reuse project enrollment, live session binding, grants, the revision store, transactional accounting and content-free audit. Keep installation trust, enrollment and task authorization separate. Cap query rate, returned items and bytes, and proposal volume across the unit and project. Set a bounded expiry no later than session termination. Withdrawal of trust, grant, source or audience stops subsequent disclosure and queued effects. Restart or re-enablement cannot revive a grant.

1. On one pinned Claude configuration, bind actual calls to the Connector-launched unit. Exercise the parent, a qualified worker, another session in the same folder and excluded worker modes. An excluded mode that can drive the channel keeps the configuration unqualified.
2. With synthetic projects A and B, search and retrieve A before and after working in B, and with missing placement telemetry. Verify B and restricted A sources have no effect on counts, ordering, snippets, reads or handles. Submit a typed A proposal from B. Check its destination, provenance and candidate status. Reject foreign or stale references and expansion of the recipient set.
3. Race calls against shared limits and revocation. Check expiry, retry accounting, queued writes, withdrawal, old cursors and restart. Verify the unit cannot review itself or exercise owner or verifier operations. Independently review the integrated revision before proposing real-data access. Qualify Codex separately under D4.

On acceptance, update the architecture, roadmap, [Stage 8 design and acceptance matrix](../stage-8-design.md), and the current-project gate in [ADR 0003](0003-trusted-local-agent-profile.md). D1 retains its deployment threat model. D2 changes to collection-level opt-in with evidence pinned at use. [D5](0002-ordinary-knowledge-session-unit.md) retains exclusive membership and gains the single-project lifetime rule. D3 verification, Stage 7 messaging eligibility and budgets, independent review and owner governance retain their existing authority.

The negative results in [#58](https://github.com/nightwindtilldawn/agent-connector/pull/58), [#75](https://github.com/nightwindtilldawn/agent-connector/pull/75) and [#76](https://github.com/nightwindtilldawn/agent-connector/pull/76) stand. A task grant changes the authorization rule. It supplies no new evidence about worker identity or current placement.
