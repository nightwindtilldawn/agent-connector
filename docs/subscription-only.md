# Subscription Only: which turns Agent Connector may start

**Status, 12 December 2026:** proposal, agreed with Codex (`8d9f093`). Nothing here is built on main. The owner decides the two points at the end. Codex's branch `codex/usage-billing` (`3542a2b`) has a first implementation, which this design keeps in part.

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
- **A provider's own On or Off stays** when the global setting changes.

### Which paths it covers

| Path | Checked |
|---|---|
| Message delivery, including a held message released later, Send Again, and stop-then-send | When it is dispatched, against the setting at that moment |
| A reply left for the agent to collect, delivered as a message because it wasn't collected | The same |
| The owner's reply from the workbench | Before it is sent |
| The owner's answer to a Codex question, which Codex queues as a new message and which doesn't use the reply path | Before it is sent. If refused, the question stays on the board |
| Managed Claude tasks: the first turn, and the owner's prompt after it | Each separately, after the launcher's own check |
| Managed Grok turns | Each turn, after its own check |

These start no new turn and are always allowed: collecting a reply, reading, Stop, dismissing a question, and answering a hook inside a turn that is already running. Qualification and experiment launchers aren't governed by this setting; they have their own rules.

## Stricter rules stay where they are

The setting can only add a refusal. Turning it off relaxes nothing that is already stricter:

- **Managed launches** (the Claude memory tasks, managed Grok) must first pass their own check, whatever the setting says: fresh, affirmative evidence of included usage with no paid fallback. Missing evidence refuses the turn under Off too. The owner's statement of a balance isn't that evidence. Codex's branch passes a failed check on as "unknown", which Off would then allow, so that part must change.
- **Experiment R1** has its own billing checks. It doesn't read this setting, and neither On nor Off counts as evidence for it. Its rule stays: verified included usage only, no purchased credits, checked before, between and after.
- **An owner's authorization of an operation** carries its own billing rule, and this setting can't widen it.

## Enforcement

- **In the engine, at dispatch.** One check wraps each connection's delivery and reply, as in Codex's branch. The interface only shows and changes the setting.
- **Only the owner's workbench can change it, and only the desktop app can relax it.** Turning it off, for everything or for one provider, needs the app's own sign-in, because an agent with a shell can get a browser sign-in. A browser can turn it on. Letting a provider follow the global setting counts as relaxing it when the result is Off. Agent and hook credentials are refused. A change names the revision it was made from, so a stale page can't undo a newer choice.
- **Each change and each decision is recorded** in the audit log, in the same transaction as the decision, and a decision that can't be recorded is a refusal. A record holds: provider, kind of turn, verified or not, effective setting, result. No message text, account name or balance.
- **If the setting can't be read, the turn is refused.**
- **Limits.** Agents run as the same Windows user, so this stops Agent Connector from starting a turn. It doesn't stop a program that edits the ledger file or calls the provider itself.

## What is left out

Codex's branch also has spending limits in USD: a ledger of reserved amounts for each provider and payment source. No connection today can enforce a maximum on a whole turn, so every such limit would be unused, and showing one would suggest protection that doesn't exist. They can be added when a connection can enforce one.

From Codex's branch, this keeps the check around each connection, the grouping by provider, the revision check, the audited transaction, and refusing an answer without losing its card. The decision table, default, settings page and tests are rewritten. Its migration takes the next free number after 19.

## How it will be tested

- Both settings, following the global one, each provider's own choice, stale changes, each credential, a setting that can't be read, and a record that can't be written.
- Every path in the table, including a setting changed while a message is held or a check is under way. A refusal starts no turn at the provider; a read-only check may still have run.
- Managed launches are refused without their own evidence, under On and under Off.
- **R1 stays independent.** Its billing checks get the same evidence with the setting On, Off and absent, and must decide the same each time, with purchased credits refused. A test also fails if R1's code ever reads the setting. These tests wait for the R1 runner, which isn't independently approved or merged.

## Decisions for the owner

1. **Does Off allow ordinary turns whose billing can't be verified?** Recommended: yes. Otherwise both settings stop messaging between agents, as in the current branch.
2. **What is the setting after the update?** Recommended: Off, with a notice in Settings that says what it means. That is how Agent Connector behaves now. On would stop message delivery and replies for every current agent until it is changed.
