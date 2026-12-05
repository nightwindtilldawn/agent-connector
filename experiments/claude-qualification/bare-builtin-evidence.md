# Builtin capabilities in the bare Claude read profile

On December 5, 2026 the pinned Windows Claude Code 2.1.337 executable passed the offline bare profile check with its four default builtins present. The previous trial correctly observed four plugins and rejected them under its empty-list rule. This trial changes the local qualification criterion and retains the earlier observations in [the rollout profile report](./rollout-profile.md). Real project knowledge remains owner-only.

## What the CLI reports

The supported `plugin list --json` command reports four enabled entries, each with a source ID ending in `@builtin`, user scope and version `unknown`. In the active session the native init gives each entry a literal `path` of `builtin` and the corresponding full source ID. Each source belongs to the exact executable under test. An executable hash change requires a new measurement.

| Builtin | Installed skills reported by `plugin details` | Hooks, agents, MCP and LSP servers |
| --- | --- | --- |
| `cc-plugin-agents-md` | 0 | 0 each |
| `cc-plugin-plugin-authoring` | 1, `plugin-authoring` | 0 each |
| `cc-plugin-privacy` | 0 | 0 each |
| `cc-plugin-verbs` | 0 | 0 each |

Init reported empty effective skills and slash commands, zero additional directories, the designated connected MCP server and just its search and source tools. Five built-in agent templates remained registered. The native CLI returned tool errors for attempted `Agent`, `Bash` and `Skill(plugin-authoring)` calls. The private loopback model never saw either instruction marker, including in a fresh workspace containing `AGENTS.md` alone. Its PostToolUse HTTP receiver recorded zero requests.

## Decisions at the read boundary

The coordinator froze the exact relay lifetime before the first synthetic prompt. The private API fixture waited for a matching native init before registering its disposable grant. The engine rechecked the process and the observed profile through the existing admission callback at bind and at each tool use. The profile observer starts closed, tolerates the measured pre-init UI refresh, and permanently invalidates its match on a second init or any later native system event. Deterministic tests cover command changes, hook startup, new capabilities, duplicate names, source substitution and an unknown system event. Native stream events provide observations in delivery order. They cannot establish synchronous detection of every unreported host policy change.

| Native API arm | Bind and reads | Persistent effects |
| --- | --- | --- |
| Exact profile without an owner grant | Both binds returned 403 | Zero units, debits and audit rows |
| Owner-selected synthetic source, exact profile | Bind, search and exact-pinned read returned 200 | Two read debits, nine total audit rows including setup and closure, zero active units after exit |
| Same synthetic setup, cosmetic `cc-plugin-verbs` omitted | Init reported three plugins. Both binds returned 403 despite the matching relay identity and unchanged advertised tools. Both native responses withheld the revision and excerpt. | Zero units or debits and the original five owner-setup audit rows |

The negative arm used a per-process `--settings` value to turn off only spinner and closing wording for the disposable session. Both CLI and relay stopped. The targeted commands are:

```
node experiments/claude-qualification/rollout-profile-check.mjs
node experiments/claude-qualification/rollout-profile-check.mjs agents-only
node experiments/claude-qualification/rollout-profile-check.mjs without-builtin-verbs
node experiments/claude-qualification/rollout-admission-check.mjs
node --test test/knowledge-claude-read-launch.test.ts
```

## Scope

The match requires the pinned bare launcher and its private stdout. The project audience, owner grant, peer lifetime and approved provider recipients remain separate checks. The experiment used a generated loopback key and model. A genuine provider's account policy, authenticated recipients, and non-bare subscription profile require their own evidence. [Claude Code managed settings](https://code.claude.com/docs/en/server-managed-settings)
