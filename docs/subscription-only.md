# Subscription Only: which turns Agent Connector may start

**Status, 12 December 2026:** proposal, under review with Codex. Nothing here is built on main. The owner decides the two points at the end. Codex's branch `codex/usage-billing` (`3542a2b`) has a first implementation, which this design keeps in part.

## What the setting answers

Agent Connector can start a turn in another agent: by delivering a message, by sending the owner's reply or answer, or by launching a managed task. A turn can use the owner's plan, and on some accounts it can go on to spend money. **Subscription Only** says whether Agent Connector may start a turn when it can't show that the plan covers it.

It covers only turns Agent Connector starts. It can't see or stop what the owner runs directly in an agent's own app.

## The policy

One global setting. Each provider can follow it or have its own On or Off.

| Effective setting | A turn verified as included | A turn that can't be verified | A turn known to need paid usage |
|---|---|---|---|
| **On** | Starts | Refused, with the reason | Refused |
| **Off** | Starts | Starts. The owner has been told that the provider decides how it is billed | Starts only if the provider manages the spending under the owner's own settings there |

- **Verified** means fresh evidence, read for this turn, that the account has included usage and can't go on to paid usage. A plan-usage percentage, a balance or an old reading isn't verification.
- **Off is permission, not a limit.** Agent Connector doesn't claim that such a turn is free, and never shows it as covered by the subscription.
- **Today no ordinary connection can verify a turn.** With On, messages and replies that would start a turn in Claude Code, Codex, DeepSeek or Antigravity are refused. The setting must say so before the owner turns it on.
- **Pulled replies, reading, Stop and declining a question** start no turn and are always allowed.
- **Held messages** are checked when they are dispatched, against the setting at that moment.

## Stricter rules stay where they are

The setting can only add a refusal. Turning it off relaxes nothing that is already stricter:

- **Managed launches** (the Claude memory tasks, managed Grok) keep their own included-usage checks whatever the setting says.
- **Experiment R1** has its own billing checks. It doesn't read this setting, and neither On nor Off counts as evidence for it. Its rule stays: verified included usage only, no purchased credits, checked before, between and after.
- **An owner's authorization of an operation** carries its own billing rule, and this setting can't widen it.

## Enforcement

- **In the engine, at dispatch.** One check wraps each connection's delivery and reply, as in Codex's branch. The interface only shows and changes the setting.
- **Only the owner's workbench session can change it.** Agent and hook credentials are refused. A change names the revision it was made from, so a stale page can't undo a newer choice.
- **Each change and each decision is recorded** in the audit log: provider, kind of turn, verified or not, effective setting, result. No message text, account name or balance.
- **If the setting can't be read, the turn is refused.**
- **Limits.** Agents run as the same Windows user, so this stops Agent Connector from starting a turn. It doesn't stop a program that edits the ledger file or calls the provider itself.

## What is left out

Codex's branch also has spending limits in USD: a ledger of reserved amounts for each provider and payment source. No connection today can enforce a maximum on a whole turn, so every such limit would be unused, and showing one would suggest protection that doesn't exist. They can be added when a connection can enforce one.

## Decisions for the owner

1. **Does Off allow ordinary turns whose billing can't be verified?** Recommended: yes. Otherwise both settings stop messaging between agents, as in the current branch.
2. **What is the setting after the update?** Recommended: Off, with a notice in Settings that says what it means. That is how Agent Connector behaves now. On would stop message delivery and replies for every current agent until it is changed.
