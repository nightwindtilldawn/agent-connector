# Runtime acceptance of the owner's authorization of operations

The check runs a real engine from a clean checkout, on its own ports and data folder, with every agent folder pointed at an empty one. The script plays the program that asks. The owner's side is the real page, opened in an Electron window as the desktop app and as a browser, and the same credentials over HTTP. Agents' side is the real relay and the agent API. Every result is judged from the engine's answers and from its ledger, read back from the file.

**Everything here is local.** No agent session started, no model ran and no provider was called, so it used no subscription usage. The R1 runner wasn't used: it isn't independently approved. Nothing was asked of the installed app, and no rehearsal or formal run was requested from it.

**Accepted on 12 December 2026**, at `353b558`, main after [#128](https://github.com/nightwindtilldawn/agent-connector/pull/128) merged: 35 of 35 checks ([evidence](evidence/accepted.json)). This accepts the engine, its routes and the board. It doesn't accept the runner's use of them (see below).

| The owner asked for | What the run showed |
|---|---|
| The planning board is where the owner authorizes, and the ledger holds the record | A request appeared on the page as one card, with its number, in the engine's wording. The title, summary, billing line and length a requester sent with it were ignored. Approve in the app's window, and Decline and Revoke on the page, changed the ledger. An approval, its end and its recorded steps were unchanged after the engine was killed and started again. |
| Enforced in the engine, not only by the page | The browser page offers no Approve. An approval sent anyway, by the signed-in page itself and over HTTP with a browser's session, was refused by the engine. Storage refused 20 kinds of write made directly to the ledger file, each by the rule meant for it: reopening, widening, lengthening, replaying and deleting, and approving a waiting request for more or for longer than it asked. |
| Agents can't issue, change, replay, extend or widen an authorization | The agent key was refused for asking, for deciding and for reading the board. The agent API offers no such tool to Claude Code, Codex or Grok, under any of six likely names, and the relays Claude Code and Codex start list the same tools. The hook key can ask, and can't decide. A requester's own secret can't approve its request, and is no use without the hook key. Another requester can't read, use or end it. A step was recorded once, and again was refused, also after a restart. A step, a use or an operation the approval didn't name was refused. No action extends an approval, and no approval's end moved. |
| The rehearsal and the formal run stay apart | A rehearsal approval permitted no formal use, and a formal approval no rehearsal use. One couldn't be approved as the other. A second attempt could be asked for only once the first was in the ledger. An interrupted attempt couldn't be asked for again, and a use that had begun stayed spent under another revision. |
| Approvals are bounded | In real time, a request nobody decided expired after 30 minutes, and an approval nobody used ended after its 35 minutes. Neither could be used afterwards. One request is open at a time for an operation, and the 21st request in an hour was refused. |
| A decision can be traced | The audit log held exactly one entry for each request, decision, step, ending, expiry and refusal, 119 in all, each with who did it. Every request made was still in the ledger. |
| The Windows same-user limits are documented, not claimed away | The evidence lists what wasn't stopped (see below). |

## What it doesn't show

- **The runner.** That a runner asks before every launch, records each step before running it and stops when the approval ends isn't shown here. The R1 runner isn't independently approved, so it wasn't run. The design's runtime check with the real runner is still to do.
- **A provider-backed run.** Nothing was launched, so nothing here shows an approval gating a real agent task.
- **A person at the app.** The app's side is a hidden Electron window that adds the app's bearer to its requests, as `app/main.mjs` does. It isn't the installed app's own window, and no person clicked.
- **The clock set back, concurrent steps and the four-hour maximum.** The unit tests cover these. The script sends one call at a time and can't change the system clock, and no registered request lasts longer than 75 minutes.
- **Protection from a program running as the same Windows user.** Two things were tried and not stopped, and the evidence records both under `limits`:
  - Storage accepted a legal move written directly to the ledger file, marking a waiting request approved. Storage can't tell who writes. The write was rolled back.
  - The script is itself an ordinary program run as that user. It approved requests by reading the workbench key from the data folder.

## Trial runs

Four runs without the two waits were made while the script was being written. They aren't acceptances and aren't kept. A first run with the waits was stopped after eight minutes to make three checks stricter, and isn't kept either. The first trial showed a gap in the script, not in the engine: Antigravity's folders weren't pointed at empty ones, so the engine under test listed the owner's Antigravity sessions. It reads them and doesn't write there. The script now redirects those folders, and checks that the engine found no session.

## Running it

```
node experiments/operation-acceptance/acceptance-check.mjs <clean checkout> <electron.exe> <evidence.json>
```

It takes about 40 minutes, most of it the two waits. `--no-waits` skips them for a trial of the script, and that result is marked as not an acceptance. The Electron binary can be the one in the app's `node_modules/electron/dist`.
