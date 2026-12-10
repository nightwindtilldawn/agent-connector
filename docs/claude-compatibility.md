# Claude CLI compatibility qualification

Connector-launched Claude tasks run only on a **registered** native build. [`src/knowledge/claude-builds.json`](../src/knowledge/claude-builds.json) lists each qualified Windows x64 build by version and SHA-256 digest, with its evidence and the profiles it was qualified for: `read`, or `read` and `observe`.

- Every launch hashes `~/.local/bin/claude.exe` and refuses a digest that isn't registered.
- Native init must then report the version of that exact build, along with the qualified surface.
- Observation tools also need a build qualified for `observe`. 2.1.337 serves reads only.
- A malformed registry admits no build.

## What the owner trusts

Owner trust and the deployment marker pin a **profile**. A profile names the qualified native surface, not one build:

- the model;
- the permission mode;
- the memory tools;
- the builtin plugins, agents, skills and commands;
- the single MCP server;
- the recipient: generated loopback, or the dedicated first-party subscription.

The surface is labeled by the build that first established it (`CLAUDE_READ_SURFACE`, currently `2.1.337`). A registered build that reproduces the surface exactly keeps the existing profiles. Existing owner trust and the installed marker therefore stay valid across a compatible update, with no owner decision. A regression test pins the profile values.

## Routine update

When Claude Code updates itself:

1. Commit every change, then run the qualification on Windows: `node experiments/claude-qualification/compat-qualify.mjs --genuine --record`.
   - The runner hashes the installed client and reads its version.
   - It copies this checkout to a disposable directory. There the registry lists only the candidate, so an arm that launched any other build is refused. If the installed digest changes before the run ends, the run is void.
   - It runs every applicable native check against the candidate (listed below).
   - `--genuine` adds the arms that submit generated tasks to the owner's dedicated subscription. They have no paid fallback and a 90-second native deadline.
   - A timed-out arm has its process tree stopped. If its exit can't be confirmed, the qualification aborts.
2. **Compatible.** Every check passed. Recording requires `--genuine` and a clean tree, because the registry grants subscription use and the report must name a reproducible revision. A run without them reports but never records, so it can't replace existing evidence. With `--record`, the runner writes the report to `experiments/claude-qualification/compatibility/<version>.json` and registers the build for `read` and `observe`. Submit both in a PR for independent review and merge under the delegated merge policy. No owner decision is needed. Restart the app to use the new build.
3. **Material change.** The runner treats every native protocol refusal other than a subscription limit as a material change and reports its predicate. It decides on any such refusal in an arm's output, even after a limit refusal. That covers any launch refused for these reasons:
   - a different model, permission mode, tool list, builtin inventory, MCP server, workspace or recipient;
   - an unknown system event, a missing init or an event after close;
   - an event out of order.

   Do not register the build. If the difference changes capabilities, permissions or recipients, escalate to the owner: accepting it requires a new surface label, so every profile changes and the owner must trust again.

   A content-free event that changes none of these is a compatibility tolerance. Handle it in the launcher with an exact shape check and a regression test, and submit it for independent review.
4. **Failed.** Any other failure needs investigation before the build can be registered. An arm that runs past ten minutes fails. The runner stops its process tree and aborts the whole run if, within 15 seconds, taskkill can't report the tree stopped or the arm's exit isn't seen. A subscription limit refusal (`limit-…`) reflects the plan, not the build: for example, the guard refuses a task once the plan draws on extra usage. Rerun when the plan allows it. Nothing is recorded meanwhile.

Until a build is registered, the launcher refuses it and native tasks are unavailable. Nothing falls back to an unqualified build. Builds that weren't qualified stay unregistered even after a later build passes. The one-shot approved project read (`operators/claude-project-read.mjs`) was approved for 2.1.337 alone and stays bound to that build.

| Arm | Command | What it establishes |
|---|---|---|
| Generated | `workbench-read-check.mjs` | Engine flag default, owner HTTP flow, exact surface, search and read, accounting, teardown |
| Generated | `workbench-read-check.mjs observe` | `memory_propose` through the relay, receipt, owner page, content-free audit |
| Generated | `workbench-shutdown-check.mjs` | Shutdown during an admitted read, restart, scratch removal |
| Generated | `native-owner-task-check.mjs` and `--loopback-owner-stop`, `--loopback-owner-expiry` | Two-turn protocol, owner stop and native deadline |
| Generated | `rollout-admission-check.mjs --subscription-profile` | Subscription launch settings, unregistered unit and changed builtin refused |
| Genuine | `subscription-smoke.mjs --preflight`, `--run-subscription-smoke` | First-party subscription without an API key, policy, builtins, exact quote |
| Genuine | `native-owner-task-check.mjs --run-subscription-owner-task`, `-stop`, `-expiry` | Owner flow, stop and deadline on the real recipient |
| Genuine | `workbench-read-check.mjs --run-subscription-observe` | The deployment's observe profile on the real recipient; the model repeats the candidate ID from its receipt |

The launcher logs a refused task as `[claude-task] protocol refusal: <phase> <predicate> <event category>`. The log line carries no content, and the runner uses it to classify failures.

## Codex

The [Codex app-server adapter](stage-8a-codex-app-server.md) follows the same process with its own registry, [`codex-builds.json`](../src/knowledge/codex-builds.json): `node experiments/claude-qualification/compat-qualify.mjs --codex --record`. It runs the generated adapter check. Genuine Codex arms will follow once a dedicated Codex profile exists. The Codex surface is labeled `CODEX_SURFACE`. A refused executable, home, build, model, workspace, instruction source, environment, permission, item type or tool is a material change.

## Qualified builds

| Build | Date | Result |
|---|---|---|
| 2.1.337 | 5 December 2026 | First qualification, `read` only. [Subscription profile](../experiments/claude-qualification/subscription-profile.md) |
| 2.1.341 | 10 December 2026 | Compatible for `read` and `observe`. The surface is unchanged. 2.1.341 adds a content-free `thinking_tokens` system event during longer turns: integer token estimates, a session ID and a UUID. The launcher now accepts exactly that shape inside a turn: a UUID and nonnegative integer estimates. [Report](../experiments/claude-qualification/compatibility/2.1.341.json) |
