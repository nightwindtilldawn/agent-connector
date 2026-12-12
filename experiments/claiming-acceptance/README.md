# Runtime acceptance of task claiming

The check runs a private engine from a clean checkout, with real Claude Code and Codex sessions on their dedicated subscription profiles. Each session has its own relay, and works in a generated repository. Nothing is shared with the installed app. Every result is judged from what each client's tools returned and from the engine's ledger, never from a model's wording.

**Accepted on 12 December 2026**, at `8fb276d`, the revision Codex approved and [#127](https://github.com/nightwindtilldawn/agent-connector/pull/127) merged: 36 of 36 checks ([evidence](evidence/accepted.json)). This run was made after the merge, with stricter checks than the run the merge relied on (see below).

| The owner asked for | What the run showed |
|---|---|
| Concurrent claims | Two Claude Code sessions each claimed the same six tasks in parallel. Each task got one holder. The holder alone was told so, and the other session was refused. |
| One holder | A second claim was refused while the first lived. Approving two waiting requests gave the task to the first only, and the second became stale. No two claims on a task overlapped in the ledger. |
| Authorization changes | Off refuses, Ask waits for the owner, and Allow grants. Leaving Allow or turning Off ended live claims, and returning to Allow revived none. Codex still waited for the owner under Allow. A request whose session had closed couldn't be approved. |
| How claims end | Release, the owner's revocation, loss of access, inactivity, confirmed completion and policy changes each ended the claim. A live claim survived an engine restart. |
| Late updates from former holders | Progress and release were refused after release, revocation, leaving Allow, Off and completion, and the ended claim didn't change. After a lapse, progress was refused. |

## What it doesn't show

- The two sessions' claims on a task were decided 5 to 30 milliseconds apart in this run. The engine takes one at a time, so this isn't a test of two writers on the database. The unit tests check contention in sequence. Storage refuses a second live claim on a task, whatever the timing.
- Most calls were scripted: a small model was told which tool to call. In one turn it chose the tools by itself.
- The inactivity check used a one-minute limit, not the default day.
- The paid-overage check covers the Claude Code sessions, which report it. For Codex, the run starts only if its plan's included allowance is available and under 70% used.
- The engine in these runs wasn't fully cut off from the owner's other agents. Antigravity's and Grok Bot's folders weren't pointed at empty ones. Its session list could therefore include the owner's sessions from those folders, and it could copy Antigravity's usage figures into its scratch ledger. No evidence file here holds any of them. The script now redirects both, and hasn't been run since.

## Earlier runs

All are at the same revision. None showed a fault in claiming.

| Run | Result | Why |
|---|---|---|
| [4](evidence/earlier-4.json) | 33 of 34 | Codex was told to wait by using its shell, which needed an approval that mode can't give, so it never made a request. |
| [5](evidence/earlier-5.json) | 35 of 35 | The merge relied on this run. Codex's review of this record then found that some checks could pass without showing what they named. Successful claims were counted but not matched to their holders, and a closed session wasn't shown to be closed. |
| [6](evidence/earlier-6.json) | 34 of 35 | Stricter checks. The shell wait was blocked, so Codex used up its tries before the engine had listed its session. |
| [7](evidence/earlier-7.json) | Stopped after 7 | The script hadn't told the model that the owner had approved its claim, so it declined to write on it. |
| [8](evidence/earlier-8.json) | Stopped after 28 | It timed out waiting for the engine to list Codex's session. The script's lookup was then corrected, and run 9 passed that step. |
| [9](evidence/earlier-9.json) | 36 of 36 | Review then asked for a stricter allowance check, and for a released task's new claim to be matched to its holder. |

Runs 1 to 3 were made while the script was being written, and aren't kept here.

## Running it

```
node experiments/claiming-acceptance/acceptance-check.mjs <clean checkout> <codex.exe> <evidence.json>
```

It uses included subscription usage on both harnesses.
