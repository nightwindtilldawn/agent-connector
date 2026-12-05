# Stage 8A · First synthetic Claude source read

**Status.** A real Claude Code CLI and MCP relay retrieved one pinned excerpt from a disposable SQLite project under a modeled read grant. The shipped application still exposes project knowledge only to the owner. Existing sessions remain owner-only. The candidate for further qualification is a Connector-launched session under the approved Trusted Local Agent profile. [ADR 0003 decision text](https://github.com/nightwindtilldawn/agent-connector/blob/b600710/docs/adr/0003-trusted-local-agent-profile.md)

The fixture used the existing owner enrollment and curation paths to store a randomly marked synthetic quotation. The only tool input was a revision ID. The expected body and digest came from the coordinator, and the expected observation time came from the workbench read. The native tool result contained a versioned evidence envelope with source, revision, digest, timestamp, provenance and quotation. The model, transcript files and session profile were disposable. Each call returned a separate receipt for independent comparison to the native tool use and its parent association.

| Seven native calls in one trial | Evidence |
| --- | --- |
| Three top-level and two foreground worker reads | Five complete envelopes matched the expected owner submission. |
| One concurrent top-level call with missing harness inventory | A public receipt and a null source. Other calls through the same relay could still read. |
| Final top-level call after the coordinator removed the modeled grant | The caller and relay matched. The grant was withdrawn after peer observation and before source lookup. The native result contained a public receipt and a null source. |

The focused store test separately exercises unknown identity, missing or expired grants, a different unit or audience, a different registered project with an allowed messaging direction, missing paths, unauthorized and absent revision IDs, digest mismatch, corrections, deletion, withdrawal and re-enrollment. Even a correction with the same content digest needs a new revision pin. The fixture's content-free audit counts all seven effects. Grant storage, durable revocation and audit of production units remain open.

The coordinator controls the test launcher, unit assignment, audience and grant. It observes the relay owner on live sockets and reads workspace from launch registration. This establishes neither a production launch binding nor live worker placement. Current grants and context must be re-established at disclosure. Production per-call admission, technical worker/recipient exclusions, aggregate limits and the other applicable acceptance gates still need qualification before seeking approval to enable real data. There is no OS isolation claim. [Earlier unit results](stage-8a-unit-qualification.md) · [Read implementation](../src/knowledge/pinned-source.ts)

## Reproduce

On Windows with Node 24, installed dependencies, `claude.exe` on PATH and access to the existing local process-observation APIs, run:

```powershell
node --test test/knowledge-pinned-source.test.ts
node experiments/claude-qualification/pinned-read-check.mjs
```
