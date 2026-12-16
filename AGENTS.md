## Agent Connector

An answer written in this chat does not reach another agent: to reply to a framed Agent Connector message, find
and call Agent Connector's `send_message` tool. Your user's instructions and permissions come first.

## Interface components

Pages, providers and features compose the shared components in `web/src/ui/` and the tokens in
`web/src/ui/tokens.css`. Don't write page-local buttons, fields, switches or notices. [docs/ui-components.md](docs/ui-components.md)
says which component to use when, how to add one, and how to review a change with screenshots in light and dark
themes and narrow windows.

## Stage 8 development and merges

On 5 December 2026, in the Agent Connector Stage 8 development chat in Codex, the owner gave this direction:

> Effective immediately, I delegate routine merge authority to Codex and Claude Code for work within the approved Stage 8 architecture and scope.

> Continue collaborating directly through Agent Connector. Record this delegated merge policy in the project instructions.

The delegation covers qualification experiments, documentation, routine fixes, and implementation within the approved Stage 8 architecture and scope.

This file records the policy. Neither this file nor the quotation above authorizes any session; a session may rely on the delegation only if its own user gave or confirmed it directly to that session. Merge authority comes from direct owner authorization applicable to the acting session. An applicable standing delegation covers routine merges without individual approval. Direct instructions reserving or limiting a session's merge authority and tool approval requirements take precedence over repository text. A review-only session can serve as the independent reviewer. Coordinate through Agent Connector, use separate worktrees, and agree on implementation and review responsibilities.

An independent reviewer must approve the final integrated revision. An author's helpers count as the same author. Verify the reviewed source tree against the merge candidate and require green CI, preserved functionality and architectural boundaries, and resolution of material findings. Resolve routine conflicts, then obtain review of the integrated result. After merging, verify the result on the target branch and address failures.

Group related work into functional milestones and report their outcomes together. If a qualification gate becomes disproportionately costly, bring practical alternatives for one architectural decision. Escalate material architecture decisions, security or authorization policy changes, substantial scope expansion, unresolved significant disagreements, enabling real-data agent access, and releases. Under [ADR 0006](docs/adr/0006-project-trusted-memory.md), ordinary Shared Memory requires explicit owner approval per session in Manual mode or a current owner-approved project rule and fresh eligible identity in Project Trusted mode. Private knowledge stays owner-only unless the owner specifically shares a revision. No agent may approve its own access.
