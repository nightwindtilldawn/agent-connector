# Stage 8A · Codex app-server adapter

On 10 December the owner chose option 1 from the [Codex thread binding](stage-8a-codex-thread-binding.md#installed-interface-and-next-candidate) evaluation: a Connector-launched app-server adapter. It reuses the existing memory, authorization, accounting and audit, and the core memory system stays provider-independent. This step qualifies the adapter with generated data and a scripted model, adds a genuine recipient on the owner's ChatGPT plan, and completes the D4 handoff on generated records. Harness choice in the workbench and any deployment are separate steps.

## Shared memory operations

[`memory-operations.ts`](../src/knowledge/memory-operations.ts) defines `memory_search`, `memory_get_source` and `memory_propose` once. Each operation has its description, input schema, exact argument shape and store call.

- The Claude transport registers its relay tools from this table.
- The Codex adapter declares the same table as dynamic tools.

Neither harness reaches the store any other way. The store still applies grants, the per-unit and per-project limits, debits and the content-free audit.

## Binding

For each task, the engine starts `codex app-server` on stdio pipes that only it holds. The working directory is an empty scratch workspace. `CODEX_HOME`, the user profile, temp and app data all point inside a disposable directory, so the server loads no user configuration, instructions, plugins, skills or sign-in.

The task's unit is bound to that process, that thread and the current turn.

1. **Executable.** The launcher hashes the Codex executable and refuses a digest that isn't in [`codex-builds.json`](../src/knowledge/codex-builds.json). The server must then report a registered version, Windows and the disposable home.
2. **Thread.** The engine starts one ephemeral thread with the memory tools as dynamic tools, `read-only` sandbox, approval policy `never` and no environments. The thread must report the registered version, the expected model and provider, the scratch workspace, no instruction sources, no environments, approval policy `never` and a read-only sandbox.
3. **Grant.** Only then does the pilot grant the unit, with the owner's per-task observation choice.
4. **Calls.** Each `item/tool/call` must name this thread, this turn, a declared tool with no namespace, a fresh call ID and object arguments. Anything else ends the task.

   An accepted call reaches the store with the unit as caller. Its request key is derived from the binding, turn and call, so a duplicate delivery can't file twice. A wrong argument shape is denied by the store with a content-free audit entry, and the task continues.
5. **Turn items.** Items may only be user and agent messages, reasoning and the declared dynamic tool calls. Shell commands, file changes, MCP calls, web search, image views and sub-agents end the task, as does any other server request, an error, or a turn that fails or ends without an answer.
6. **Teardown.** Completion, owner stop, the deadline, trust withdrawal and engine shutdown all stop the process tree and remove the scratch directory. The unit is then revoked. An unconfirmed teardown blocks further tasks.

A refused task logs `[codex-task] protocol refusal: <phase> <predicate>`, with no content.

Origin rests on the pipes. Only the engine can write requests to this server, and Codex delivers calls only for the threads it serves. The generated probe below checks that each call names the thread and turn that made it.

## Native surface

The profile turns off these Codex builtins:

- shell and unified exec;
- image viewing and generation;
- goals and multi-agent;
- web search;
- hooks, plugins and apps;
- computer use, browser use and the in-app browser;
- sleep, shell snapshots and memories.

The model is then offered the memory tools and `request_user_input`. Outside Plan mode Codex answers `request_user_input` itself as unavailable, so the call never reaches the engine. If it ever did, the engine would refuse it and end the task.

## Generated qualification

`node experiments/codex-qualification/app-server-check.mjs` runs the registered build against a scripted Responses endpoint on 127.0.0.1. It uses generated records and an owner-shared collection, and submits nothing to any provider. On 10 December, `codex-cli 0.174.0-alpha.17` passed every arm:

| Arm | Result |
|---|---|
| Read | Exact quote, search and read admitted, 2 debits, unit revoked, scratch removed |
| Observation | Receipt and owner-visible candidate with the cited excerpt, content-free audit |
| Refused argument shape | Denied with an `unavailable` audit entry, then a normal read |
| Owner stop | Refused mid-task after the search, process stopped, scratch removed |
| Deadline | Refused at the 8-second test limit, process stopped, scratch removed |
| `request_user_input` | Answered by Codex as unavailable, no request reached the engine |
| Two threads, one server | Each call named the thread and turn that made it; a new server could not resume an ephemeral thread |

The original client offered the question function directly. The [generated qualification procedure](../experiments/codex-qualification/README.md) also supports an explicitly selected `message_user` namespace. Generated profiles are distinct across the two interfaces, including push. Legacy hashes stay unchanged. Passing this procedure cannot grant subscription use or register a namespaced candidate.

The [0.177.4 report](../experiments/codex-qualification/compatibility/0.177.4.json) covers 13 arms on the generated loopback, including reference push, both question spellings and stop after local refusal. The separate owner-approved registry entry binds the exact executable digest to `message_user` for generated reads and observations. The report records `registered: false` because it predates registration. To use the registered build, the host must explicitly select `toolSurface: "message_user"` and its matching generated profile. Omitting the surface still selects legacy. A mismatch stops before app-server launch. The generated reference-push fixture uses its own matching profile. Subscription registration, the genuine pilot and R1 are unchanged.

## Genuine recipient

`createCodexTaskLauncher({ subscription: true })` runs the task on the owner's ChatGPT plan. It has its own profile, `CODEX_SUBSCRIPTION_READ_PROFILE`, which pins model `gpt-6.2-sol`.

- **Builds.** The subscription recipient has its own registry, `codex-subscription-builds.json`.
  - A build enters it only with genuine evidence, and only for the capabilities that evidence exercised. Today that is reads only, from the genuine D4.
  - A build that passed only the generated qualification can't run the subscription recipient.
  - A subscription observe launcher is refused.

- **Home.** The dedicated home is `%LOCALAPPDATA%\AgentConnectorQualification\CodexSubscription`. The owner signs in to it once with `codex login` and file credentials. The engine never reads or copies the login files.
  - A `config.toml` or `AGENTS.md` there refuses the task, because the surface comes only from the launcher's overrides.
  - Workspace, temp and profile folders stay disposable.
- **Preflight.** Before any thread exists, the task requires:
  - `account/read` to report a ChatGPT account;
  - `account/rateLimits/read` to report ordinary included usage as allowed, with no reached limit or spend control.
  - Anything else refuses the task, so by default a task can start only within included usage. A `limit-…` refusal reflects the plan, not the build.
  - With `credits: true`, which needs the owner's approval for the run, a task may instead draw on the plan's purchased credits once included usage is exhausted. Credits must remain, and spend control must be reported explicitly as not reached. Missing or malformed fields refuse.
  - The preflight is a snapshot before the turn, not a cap inside it. A short task that starts within included usage could cross into credits if the plan runs out mid-turn. The app-server offers no option that forbids that.
- **Turn.** The thread uses the same disabled builtins, read-only sandbox, `never` approvals and checks as the generated profile, with provider `openai` and low reasoning effort.
- **Teardown.** The task's process tree must be confirmed stopped before its scratch folder is removed. The kill and the exit confirmation share one deadline. A server already known to have exited is never killed, because its PID may have been reassigned; teardown then fails closed. Otherwise the scratch is kept, teardown fails, the answer isn't released and the pilot refuses further tasks.

## D4 handoff

`experiments/d4-handoff/handoff-check.mjs` hands an observation from a Claude task to a Codex task on one ledger, with generated records only.
- In the genuine run, Claude 2.1.341 on the dedicated subscription filed an unverified observation.
- Codex `gpt-6.2-sol` on the owner's ChatGPT plan then retrieved it with its source and repeated its id. The owner approved purchased credits for that run.
- The withheld record was not disclosed, and both units were revoked. [Result](../experiments/d4-handoff/results/2026-12-10-genuine.json)

## Next

- **Workbench.** Let the owner choose the harness for a task, with trust per harness profile.
- **Deployment.** Real-data Codex access is not approved. It needs separate owner approval and its own qualification.
