# Model selection for new sessions

The desktop owner can choose a model in **New session**. No agent or tool can: the route accepts only the
desktop app.

## How it works

- An integration's `nativeStart` ([src/native-start.ts](../src/native-start.ts)) may declare `models()`. The shared
  code knows no provider or model names. A provider without `models()` shows no Model field.
- The list is read when the dialog selects a provider, once per preview. It is not stored, and it is not
  written to the [Capability Registry](provider-capability-registry.md). It grants nothing and is no evidence
  of entitlement or price.
- A choice is accepted only if the same preview offered it, and only while the adapter and installation that
  gave the list are still the ones that would launch. Clients don't check this themselves: Codex
  0.179.0 saved a made-up model name without an error.
- **Default** passes no model, so the client's own configuration decides.
- If the list can't be read, the session can still open with the default.

| Client | List | Choice |
| --- | --- | --- |
| Codex | app-server `model/list`, without hidden models | `thread/start` with `model`, then `thread/settings/update` after naming |
| Claude Code | the `initialize` control request of `claude -p`, the list its `/model` picker uses | `--model` on the interactive terminal |

Neither list runs a model turn. Claude Code is asked from Connector's data folder with hooks and MCP servers
off, so listing never loads the project. The setting that turns hooks off is given on the command line, not in a file.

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

Permission to launch is checked again just before that step. By then the thread exists, so a refusal is reported
as a launch to check, not one that is safe to retry.

## Codex: approval and sandbox settings

Codex saves its whole settings snapshot with the model, including the approval policy and sandbox in force at
that moment. The owner asked on 22 December 2026 for a comparison with native Codex, and preferred allowing the
choice with clear disclosure if the behaviour is equivalent.

Checked with Codex 0.179.0 in throwaway homes against a scripted local model. Each thread was created under one
configuration, the configuration was changed, and a new Codex process reopened the thread and ran a turn. The
last two columns are what that turn used.

| Thread | Full access, then tightened | Read-only, then loosened |
| --- | --- | --- |
| Native app-server thread after one message | full access | read-only |
| Native `codex exec` after one message | full access | read-only |
| Blank thread with a model chosen here | full access | read-only |
| Blank thread with the default model | read-only | full access |

So Codex itself keeps a thread's settings once it has had a message. Choosing a model here does it at creation,
which matters only if the configuration changes between creation and the first message. The dialog says this
whenever a Codex model is chosen. Not checked: what Codex Desktop's own permission control does to such a thread.

## Not covered

- Changing the model of an open conversation. Use the client's own control.
- Reasoning effort.
- Managed Grok sessions, whose model is part of a qualified release, and reviewer or Memory launches, which pin
  theirs.
