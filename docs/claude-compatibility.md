# Claude CLI compatibility qualification

Connector-launched Claude tasks run only on a **registered** native build. [`src/knowledge/claude-builds.json`](../src/knowledge/claude-builds.json) lists each qualified Windows x64 build by version and SHA-256 digest, with its evidence. Every launch hashes `~/.local/bin/claude.exe` and refuses a digest that isn't registered. Native init must then report a registered version and the exact qualified surface. A malformed registry admits no build.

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

1. Run the qualification on Windows: `node experiments/claude-qualification/compat-qualify.mjs --genuine --record`.
   - The runner hashes the installed client and reads its version.
   - It copies this checkout to a disposable directory and registers the candidate only there.
   - It runs every applicable native check against the candidate (listed below).
   - `--genuine` adds the arms that submit generated tasks to the owner's dedicated subscription. They have no paid fallback and a 90-second native deadline. Run them for any build that will serve the subscription deployment.
2. **Compatible.** Every check passed. With `--record`, the runner writes the report to `experiments/claude-qualification/compatibility/<version>.json` and adds the build to the registry. Submit both in a PR for independent review and merge under the delegated merge policy. No owner decision is needed. Restart the app to use the new build.
3. **Material change.** A launch was refused for any of these reasons:
   - a different model, permission mode, tool list, builtin inventory, MCP server, workspace or recipient;
   - an unknown system event;
   - an event out of order.

   Do not register the build. If the difference changes capabilities, permissions or recipients, escalate to the owner: accepting it requires a new surface label, so every profile changes and the owner must trust again.

   A content-free event that changes none of these is a compatibility tolerance. Handle it in the launcher with an exact shape check and a regression test, and submit it for independent review.
4. **Failed.** Any other failure needs investigation before the build can be registered.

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
| Genuine | `workbench-read-check.mjs --run-subscription-observe` | The deployment's observe profile on the real recipient |

The launcher logs a refused task as `[claude-task] protocol refusal: <phase> <predicate> <event category>`. The log line carries no content, and the runner uses it to classify failures.

## Qualified builds

| Build | Date | Result |
|---|---|---|
| 2.1.337 | 5 December 2026 | First qualification. [Subscription profile](../experiments/claude-qualification/subscription-profile.md) |
| 2.1.341 | 10 December 2026 | Compatible. The surface is unchanged. 2.1.341 adds a content-free `thinking_tokens` system event during longer turns: integer token estimates, a session ID and a UUID. The launcher now accepts exactly that shape inside a turn. [Report](../experiments/claude-qualification/compatibility/2.1.341.json) |
