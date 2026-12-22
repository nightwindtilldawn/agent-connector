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

So the native Codex clients tested here also keep a thread's settings once it has had a message. **The two are not
equivalent before the first message.** Choosing a model here fixes the settings at creation, while a Default thread
follows the configuration until its first message. If full access is tightened in between, the first turn of the
thread with a chosen model still runs with full access.

### Accepted difference

On 22 December 2026 the owner accepted this difference for personal local development: choosing a Codex model saves
the approval and sandbox settings at thread creation, not after the first message. The conditions, and how each
is met:

| Condition | How |
| --- | --- |
| Default preserves native behaviour | No model, settings update or experimental method is used, and nothing is asked first |
| The actual permissions are shown before confirmation | **Check settings** shows them. **Create session** is offered only after that, for that model |
| Choosing a model never elevates permissions | Connector passes no approval or sandbox value. The check starts one temporary thread with the model and one without, and refuses the model if their settings differ |
| Existing authorization checks stay enforced | Desktop owner, project identity, installation and Provider Managed billing are checked for the review and at each launch step |

The settings come from what a started thread reports, not from the configuration. With Codex 0.179.0 in a fresh
home on Windows, the configuration said `workspace-write` while the thread ran read-only. The temporary threads are
ephemeral: Codex doesn't save them, and no turn runs. Checking does start Codex in the project, so it can load the
project's configuration and integrations, as creating the session does.

Every part of the answer must be recognized. Custom permission profiles, granular approval rules, external
sandboxes and any field Connector doesn't know can't be shown in full, so the model is refused and Default stays
available. Extra writable folders, temporary folders, network access and an automatic approval reviewer each get
their own line, and long paths wrap.

At launch the new thread must report the same approval policy, reviewer, sandbox and profile that were shown. If not,
the launch is refused before the thread is named, so nothing is saved. After saving, what Codex wrote must
match too: approval policy, reviewer, profile, network access and the exact set of writable places. Anything missing,
unknown or different there is reported as a launch to check. Read-only exceptions inside a writable folder, such as
`.git`, are not compared, because a started thread doesn't report them.

Exact parity with native timing is not a goal. Reopen this only for a new material risk.

Not checked: what Codex Desktop's own permission control does to such a thread.

## Not covered

- Changing the model of an open conversation. Use the client's own control.
- Reasoning effort.
- Managed Grok sessions, whose model is part of a qualified release, and reviewer or Memory launches, which pin
  theirs.
