> [ADR 0006](0006-project-trusted-memory.md) adds explicit project-wide authorization for eligible integrations. The per-session pairing requirement below applies in Manual mode.

# ADR 0005 · Shared Memory in an existing MCP session

**Accepted direction, 16 December 2026.** The owner approved an independent opt-in product capability for ordinary sessions. Enabling any particular unit and publishing any private source still require owner action. [Operating guide](../ordinary-mcp-memory.md).

## Decision

Separate four concerns.

| Responsibility | Authority and trigger |
| --- | --- |
| Shared Memory | Owner enrollment, explicit source publication and a current session permission. The five ordinary MCP tools use the local engine and SQLite. |
| Session creation and inference | The user's existing client chooses when to run a model. Native Starts and task launchers retain their own admission rules. A memory operation starts neither a client nor a model turn. |
| Billing | Native dispatch and any operation initiating inference retain all spending and provider controls. A client's own use of returned evidence may consume its normal allowance. |
| Research | R1, P0, the two generated exercises and formal qualification retain their protocol, recipients, pinned inputs, permissions and cost restrictions. Research eligibility is neither required nor conferred here. |

This revises [ADR 0002](0002-ordinary-knowledge-session-unit.md), [ADR 0003](0003-trusted-local-agent-profile.md) and [ADR 0004](0004-task-scoped-project-knowledge.md) **only for this ordinary MCP surface**. The launcher-qualified task profile and the private pilot tools remain separate. No enrollment, matching client version, native session, Workstream, task, project role, messaging consent, billing mode or research fixture creates an ordinary permission.

## Who may act

Use the personal, single-owner trusted local environment in ADR 0003. This is an explicit weaker deployment option than independent caller attribution. The owner must confirm a fresh code from the intended local agent, compare the displayed session and project, accept the routing and recipient risks for that unit and choose read, contribute or both. All choices default off. An approval covers the routed conversation **including workers operating as that same unit**, the provider it uses, its transcript and hooks. Decline if any are untrusted, can change unexpectedly, the channel is forwarded, or unrelated callers can control the unit. Revoke before changing the configuration.

The engine requires a live eligible top-level session. Separately identified children and other threads have no inherited permission. A top-level ledger entry cannot identify an individual worker behind a shared client. Misrouting or forwarding by the trusted client can disclose data or misattribute a contribution. The owner expressly accepts this risk per pairing. Same-account compromise, transcript copying and transport forwarding by a malicious client are outside the assurance. Revocation stops subsequent calls and cannot recall previous disclosures.

- Each relay instance generates its own random private channel value. The engine associates its digest with a single live grant object on first memory contact and checks continuity per call. Neither value belongs in model-visible arguments, owner views, logs or the database. Random channel continuity does not attest to thread origin.
- Codex requires an unambiguous explicit thread claim, checked against the eligible open ledger thread on every call. Within a multiplexed relay the model-independent thread metadata is trusted client routing. It has no cryptographic per-thread guarantee. A transport session ID alone is insufficient.
- Claude Code must also corroborate the current connection against process ancestry and the live session registry, matching the session and original process. An environment-only fallback cannot enroll.
- A future integration explicitly declares the catalog and implements the binding check. Without both it has no access. Use synthetic tests for its identity, isolation, replacement, revocation, audience and limits before adding support.

## Scope and lifecycle

The active enrollment identifies a registered canonical project and directory instance. The engine checks strict placement of the admitted workspace and fresh integration observation, matching the original workspace and project. A shell directory change or a stale provider registry is not a reliable statement of current placement. The authorized destination remains the original project. Observed mismatch, unavailable placement, withdrawn enrollment, expired transport or lost eligibility prevents use. No tool accepts a project selector.

In one engine, a challenge is short lived, belongs to a particular channel and grant and is consumed upon approval. The owner inspects the code before granting. Another binding cannot inherit the approval or stack permissions. Reissuing the exact same transport object is idempotent. Replacement, expiry and engine restart require fresh pairing. The engine persists a digest of the integration and session ID bound to one enrollment on approval. This no-retarget marker contains no grant or project text and survives revocation and erasure. Use a new conversation to change enrollment. A provider that copies a transcript under a new ID can also copy old disclosures. Use a clean context for a different project.

## Evidence and contribution policy

Migration 34 starts the ordinary shared set empty. The owner can publish an exact current revision by digest. The private collection, predecessor, correction rationale, private successors and pilot classifications stay outside it. A pin stays fixed until the owner hides it or deletes the item. A different revision requires a fresh approval. Enrollment withdrawal immediately excludes its set. Erasure removes its remaining ordinary records.

Explicit contribution permission is a bounded free-text exception to ADRs 0003 and 0004. An agent may submit a finding and its basis. These are readable immediately by independently authorized readers of the same enrollment, including future readers. A write-only contributor can paste incorrect or confidential information. Validation and sensitive-text checks cannot determine whether content is safe. Grant contribution authority only with that audience in mind. No automatic extraction, source expansion, application of corrections or verification occurs. The author comes from the admitted session. All records are unverified, including owner pins. Treat them as evidence subject to rechecking.

The session store restricts eligibility before matching or producing previews, requires exact revision and digest for full text and uses a fresh check in the operation transaction. The owner can dismiss a contribution, hide a pin or revoke a unit. Keep request codes, channel values, queries, workspace paths and content out of memory audit entries. The ordinary path changes no spending controls, task authority, experimental protocol or release approval.
