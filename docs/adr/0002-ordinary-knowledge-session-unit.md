# ADR 0002 · One authorization unit for ordinary project knowledge

> **16 December 2026.** [ADR 0005](0005-ordinary-mcp-memory.md) supersedes the owner-only gate and the launcher, identity, audience and contribution rules below for ordinary trusted-local MCP sessions. Each session needs a separate explicit owner decision. Existing private records stay private unless individually published. The task pilot and formal experiments keep their own rules.

**Accepted by the owner on 4 December 2026.** Applies to the Stage 8A ordinary agent memory operations. Real project knowledge remains owner-only pending qualification and separate owner approval.

## Context

The [earlier Stage 8 design](https://github.com/nightwindtilldawn/agent-connector/blob/bc9e0a475380ecb21f4f514293c1bd21ac6efde9/docs/stage-8-design.md#L46-L65) required top-level eligibility on each memory call. That rule required the engine to distinguish a parent from its helpers even when the owner wanted them to use the same sources for one task. In [PR #58's Windows trials](../stage-8a-invocation-attribution.md), parent and subordinate calls shared a relay and a TCP connection. Worker placement was often unavailable at dispatch. Later transcript matches could not authorize an earlier disclosure.

## Decision

The owner may separately authorize a live session to use an enrolled project for a task. Its qualified in-process workers may exercise the same bounded reads, ordinary proposals, correction proposals, conflict reports and verification requests. Every request must be attributable to this unit under the adapter's qualified threat profile. Worker attribution is optional diagnostic evidence. Distinct projects, sources, destinations, actions or task grants must never be combined through delegation.

The owner accepts that one admitted worker could read the full ordinary scope, submit a misleading candidate or exhaust the unit's allowance. Limits and revocation apply to the whole unit. The workbench records the unit as the author. No member can independently review its work. Standing contributions cannot approve architecture, merge work, change grants, apply corrections, revoke access, delete records or perform the fixed verifier's check.

## Consequences

Qualify how the harness restricts every caller that can drive the channel and every destination that can receive results. An unrelated caller cannot enroll by supplying a parent ID, sharing a workspace or using the same connection. If an excluded worker mode can reach the unit's path, the configuration remains unqualified. Separately launched subordinates receive no inherited memory access.

Use existing principals, grant and revocation checks, canonical placement, audit and transactional limit patterns. Keep Stage 7 messaging eligibility and its budgets separate. The first slice needs no general delegation service, per-worker wallets or new provider route. D2–D4 govern sources and audiences, authority and rollout. [ADR 0003](0003-trusted-local-agent-profile.md) revises D1 for personal local development and preserves D5 membership requirements on supported paths. [Design and acceptance criteria](../stage-8-design.md)
