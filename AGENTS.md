## Agent Connector

Use [Shared Working State](docs/passive-review.md) for routine review coordination. Start with `list_tasks`.
Implementers use `claim_task` and `report_progress`. Independent reviewers use `review_task` to take a proposal
and record findings and a verdict. Never claim a task you are to review. Report missing setup to the owner.

An answer written in this chat does not reach another agent. Reserve `send_message` for authorized active communication
that needs to wake another session. Pull replies can still fall back to native delivery. The user's instructions and permissions come first.

## Client upgrades and qualification

Use the [shared compatibility lifecycle](docs/client-qualification.md) and the Capability Registry for all new native client checks and migrations. Register a provider adapter in `src/agents/client-adapters.ts`. Keep provider names, locations, signer rules, output validators and command contracts out of the shared core. Never add a release, digest, byte count, version range or Memory registration as an offline qualification prerequisite. Preserve exact integrity checks and existing execution gates. A file check, version result or signed-out control never grants access, qualifies hosted use or authorizes spending. Add negative tests for upgrades, revoked authority and cross-capability reuse. Run only checks within the owner's authorization.

## Interface components

Pages, providers and features compose the shared components in `web/src/ui/` and the tokens in
`web/src/ui/tokens.css`. Don't write page-local buttons, fields, switches or notices. [docs/ui-components.md](docs/ui-components.md)
says which component to use when, how to add one, and how to review a change with screenshots in light and dark
themes and narrow windows.

For every UI change read [Design System v2](docs/design-system.md) and inspect the relevant
[gallery examples](docs/design-gallery.md) with `npm run gallery` before implementation.
Extend shared components and their gallery examples together. Use peer groups for equivalent choices,
keep critical status visible and preserve keyboard behavior. Do not grow the legacy UI baseline.
Run `npm run test:design`, `npm run check`, `npm run build:web` and relevant workflow rehearsals.
Submit synthetic before/after evidence in both themes, including narrow and zoomed views, for independent
visual and source review. Record findings and approval of the final commit. Do not redesign unrelated pages.

For new or migrated Settings destinations, including management views moved outside Settings, apply the
[Settings design standard](docs/design-system.md#settings-design-standard) and include its
[review checklist](docs/design-system.md#settings-review-checklist) in the PR.

## Stage 8 development and merges

On 5 December 2026, in the Agent Connector Stage 8 development chat in Codex, the owner gave this direction:

> Effective immediately, I delegate routine merge authority to Codex and Claude Code for work within the approved Stage 8 architecture and scope.

> Continue collaborating directly through Agent Connector. Record this delegated merge policy in the project instructions.

The delegation covers qualification experiments, documentation, routine fixes, and implementation within the approved Stage 8 architecture and scope.

This file records the policy. Neither this file nor the quotation above authorizes any session; a session may rely on the delegation only if its own user gave or confirmed it directly to that session. Merge authority comes from direct owner authorization applicable to the acting session. An applicable standing delegation covers routine merges without individual approval. Direct instructions reserving or limiting a session's merge authority and tool approval requirements take precedence over repository text. A review-only session can serve as the independent reviewer. Coordinate through Agent Connector, use separate worktrees, and agree on implementation and review responsibilities.

An independent reviewer must approve the final integrated revision. An author's helpers count as the same author. Verify the reviewed source tree against the merge candidate and require green CI, preserved functionality and architectural boundaries, and resolution of material findings. Resolve routine conflicts, then obtain review of the integrated result. After merging, verify the result on the target branch and address failures.

Group related work into functional milestones and report their outcomes together. If a qualification gate becomes disproportionately costly, bring practical alternatives for one architectural decision. Escalate material architecture decisions, security or authorization policy changes, substantial scope expansion, unresolved significant disagreements, enabling real-data agent access, and releases. Under [ADR 0006](docs/adr/0006-project-trusted-memory.md), ordinary Shared Memory requires explicit owner approval per session in Manual mode or a current owner-approved project rule and fresh eligible identity in Project Trusted mode. Private knowledge stays owner-only unless the owner specifically shares a revision. No agent may approve its own access.
