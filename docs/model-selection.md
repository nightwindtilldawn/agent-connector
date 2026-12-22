# Model selection for new sessions

The desktop owner can choose a model in **New session**. No agent or tool can: the route accepts only the
desktop app.

## How it works

- An integration's `nativeStart` ([src/native-start.ts](../src/native-start.ts)) may declare `models()`. The shared
  code knows no provider or model names. A provider without `models()` shows no Model field.
- The list is read when the dialog selects a provider, once per preview. It is not stored, and it is not
  written to the [Capability Registry](provider-capability-registry.md). It grants nothing and is no evidence
  of entitlement or price.
- A choice is accepted only if the same preview offered it. Clients don't check this themselves: Codex
  0.179.0 saved a made-up model name without an error.
- **Default** passes no model, so the client's own configuration decides.
- If the list can't be read, the session can still open with the default.

| Client | List | Choice |
| --- | --- | --- |
| Codex | app-server `model/list`, without hidden models | `thread/start` with `model`, then `thread/settings/update` after naming |
| Claude Code | the `initialize` control request of `claude -p`, the list its `/model` picker uses | `--model` on the interactive terminal |

Neither list runs a model turn. Claude Code is asked from Connector's data folder with hooks and MCP servers
off, so listing never loads the project.

## Codex: why the second step

Checked on 22 December 2026 with Codex 0.179.0, in empty Codex homes with no sign-in and no turn:

| Blank thread, then resumed by a new Codex process | Resumed model |
| --- | --- |
| `thread/start` with a model | the configured default: the choice was lost |
| settings updated before the thread was named | the configured default: the choice was lost |
| settings updated after the thread was named | the chosen model |

The launch is reported only once the thread's own file records the chosen model. `thread/settings/update` is one
of Codex's experimental methods. If Codex drops it, a launch with a chosen model reports that it could not be
confirmed. A launch with the default doesn't use it.

**Side effect.** Codex saves its whole settings snapshot with the model, including the approval policy and
sandbox in force at that moment. If its configuration changes before the first message, a thread with a chosen
model keeps the earlier settings. In the check, a thread created under full access kept it after the
configuration was tightened; a thread with the default model did not. The dialog says so when a model is chosen.

## Not covered

- Changing the model of an open conversation. Use the client's own control.
- Reasoning effort.
- Managed Grok sessions, whose model is part of a qualified release, and reviewer or Memory launches, which pin
  theirs.
