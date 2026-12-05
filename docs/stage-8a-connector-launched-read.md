# Stage 8A · A pinned excerpt through the engine HTTP API

The [live workspace follow-up](stage-8a-live-workspace.md) measures which placement evidence changes while this relay and session continue running.

**One Connector-launched Claude session retrieved a synthetic excerpt through the repository’s relay entry point and the engine HTTP API.** The owner selected Connector-launched Claude sessions as the first candidate in the Agent Connector project chat on 4 December 2026. Already-running sessions stay owner-only. The app ships without registration of this memory tool, and this experiment cannot grant access to real data. [Trusted Local Agent decision](https://github.com/nightwindtilldawn/agent-connector/pull/62)

The runner starts the normal loopback HTTP server with an in-memory ledger, a disposable Claude registry, an experiment-only tool registration and a scripted loopback model. It enrolls a project, submits an excerpt and corrects it using authenticated workbench HTTP calls. The record and pinned revision have different IDs. The launcher starts Claude with one explicit MCP configuration and records the harness creation time. Before sending the prompt it independently identifies the designated direct Node child by executable, arguments and creation time. This run uses `src/relay/relay.ts` without a self-reported PID marker. [Launch check](../experiments/claude-qualification/controlled-launch-check.mjs)

The engine's ordinary agent HTTP route performs its existing bind and admission checks. The test tool additionally checks the actual connection's OS owner and lifetime, the session registry and the frozen launch reference for each read. The model supplies only the revision. A fixture grant selects the unit, audience, project enrollment and exact revision digest. A synchronous lookup rechecks project enrollment and the current pinned revision before returning the excerpt. [Read implementation](../src/knowledge/pinned-source.ts)

| Native calls in one trial | Result |
| --- | --- |
| Three parent calls and two foreground worker calls | Each returned the exact versioned envelope, including separate source and revision IDs, digest, observation time and quoted excerpt. |
| One concurrent parent call with the observer's harness inventory withheld | Returned a public fixture receipt with a null source. The other concurrent call succeeded. |
| One parent call after the workbench withdrew the enrollment while the call was active | Returned the same denial shape. The in-memory grant alone could not revive the source. |

The grader joins each random receipt to the native tool use, result and parent association. The read audit records only the opaque unit when known and an outcome. Run on Windows with Node 24, dependencies, Claude Code on PATH and OS visibility for the launched processes.

```powershell
node experiments/claude-qualification/engine-read-check.mjs
```

**Deployment is still unqualified.** The launcher and grant in this trial are experiment code. The session registry reports launch placement, so the experiment cannot establish the current working project after a move. The seven calls cover cooperative foreground workers and one known model destination. Installation trust and withdrawal, all supported worker-mode and recipient exclusions, lifetime transitions, production grant issuance, aggregate read limits, and effect-time expiry and revocation across every supported path still need qualification. The D1 same-account exposure is accepted. No filesystem containment claim follows from this run. Real data requires separate owner approval.

The launcher uses its explicit MCP configuration and an isolated profile. Loading another plugin entry with the same arguments could make the selection ambiguous. The observed command line comes from the process, so this comparison relies on D1’s trust in the local harness and its launch configuration. The reference is frozen before the prompt. A replacement relay must be denied until independently rebound; a live relay restart was outside this trial.
