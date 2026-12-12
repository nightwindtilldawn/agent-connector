# Runtime acceptance of task claiming

The check runs a private engine from a clean checkout, with real Claude Code and Codex sessions on their dedicated subscription profiles. Each session has its own relay, and works in a generated repository. Nothing is shared with the installed app. Every result is judged from what each client's tools returned and from the engine's ledger, never from a model's wording.

**Accepted on 12 December 2026**, at `8fb276d`, the revision Codex approved and [#127](https://github.com/nightwindtilldawn/agent-connector/pull/127) merged: 35 of 35 checks ([evidence](evidence/accepted.json)).

| The owner asked for | What the run showed |
|---|---|
| Concurrent claims | Two Claude Code sessions claimed six tasks at once. Each task got one holder, and only that session was told so. |
| One holder | A second claim was refused while the first lived. Approving two waiting requests gave the task to the first only. No two claims on a task ever overlapped. |
| Authorization changes | Off refuses, Ask waits for the owner, and Allow grants. Leaving Allow or turning Off ended live claims, and returning to Allow revived none. Codex still waits for the owner under Allow. |
| How claims end | Release, owner's revocation, loss of access, inactivity, confirmed completion and policy changes each ended the claim. Claims survived an engine restart. |
| Late updates from former holders | Progress and release were refused after release, revocation, leaving Allow, Off and completion, and the ended claim didn't change. |

## What it doesn't show

- The two sessions' calls arrived about 100 ms apart, so this isn't a test of simultaneous writes to the database. The unit tests and storage constraints cover that.
- Most calls were scripted: a small model was told which tool to call. One session chose the tools by itself.
- The inactivity check used a one-minute limit, not the default day.
- The paid-overage check covers the Claude Code sessions, which report it. Codex's included allowance was checked separately before the run.

## An earlier run that failed

[One run](evidence/failed-driver.json) ended at 33 of 34. Codex was told to wait by using its shell, and that needed an approval that can't be given in that mode, so it never called Agent Connector. The product wasn't involved. The step no longer depends on the shell, a check for two waiting requests was added, and everything ran again.

## Running it

```
node experiments/claiming-acceptance/acceptance-check.mjs <clean checkout> <codex.exe> <evidence.json>
```

It uses included subscription usage on both harnesses. Check Codex's included allowance first: the script doesn't. A run isn't accepted unless every Claude Code session is on its subscription sign-in and none reports paid overage.
