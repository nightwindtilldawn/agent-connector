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

## Pre-execution billing

The [billing policy](subscription-only.md) blocks Claude memory tasks in all four modes. This includes bootstrap, which can incur usage before the first account or limit event is available. Anthropic describes how [usage credits can pay for continued use](https://support.claude.com/en/articles/12429409-manage-usage-credits-for-paid-claude-plans). A personal plan, previous successful turn or current positive balance cannot rule out that transition. A Provider Managed queue setting applies only to supported queue operations. The [CLI budget option](https://code.claude.com/docs/en/cli-reference) checks a client-side estimate and can overshoot. It cannot guarantee inclusion.

The workbench keeps its audited refusal. [The shared guard](../src/knowledge/claude-subscription.ts) independently rejects subscription launch before profile access and guards both writes in the [native launcher](../src/knowledge/claude-task-launcher.ts). The one-shot project operator stops before project selection or reservation. The qualification smoke and working-session drivers enforce the same rule. Generated loopback remains available. The separate `--preflight` diagnostic sends no prompt and grants no execution rights. This guard covers Connector memory launches. External sessions and standalone historical team and claiming experiments are outside its scope.

### Conditions for revisiting the refusal

A future provider integration would have to enforce included-only use for the selected account, connection and exact client at submission, including continuations, retries and fallback through the task deadline. An expired or missing guarantee must cause refusal even if an account check succeeds. Require fresh authority for each turn. A bootstrap cannot authorize the owner turn. Reject changed bindings or withdrawn policy before writing. Do not accept an agent-supplied flag, settings snapshot, observed balance, estimate or after-the-fact charge as a guarantee. No such verifier is wired here.

Run `node --test experiments/claude-qualification/subscription-preflight.test.mjs` alongside `npm test`. The tests use synthetic scopes and deliberately absent profiles. They check exact operator flags, refusal before profile access, no reservation, no prompt, no peer and no read effects. No genuine provider acceptance is implied.

## Evaluating an update

When Claude Code updates itself:

1. For an authorized generated qualification on Windows use `node experiments/claude-qualification/compat-qualify.mjs`. This creates a disposable candidate registry for the run.
   - The runner hashes the installed client and reads its version.
   - It copies this checkout to a disposable directory. There the registry lists only the candidate, so an arm that launched any other build is refused. If the installed digest changes before the run ends, the run is void.
   - It runs every applicable native check against the candidate (listed below).
   - `--genuine` stops before candidate setup. Claude recording requires this blocked arm.
   - A timed-out arm has its process tree stopped. If its exit can't be confirmed, the qualification aborts.
2. **Generated checks passed.** This supports only the generated surface. It cannot qualify a new subscription client. New registration requires separate owner approval, full evidence and independent review. No update to the registry is authorized by a passing diagnostic.
3. **Material change.** The runner treats every native protocol refusal other than a subscription limit as a material change and reports its predicate. It decides on any such refusal in an arm's output, even after a limit refusal. That covers any launch refused for these reasons:
   - a different model, permission mode, tool list, builtin inventory, MCP server, workspace or recipient;
   - an unknown system event, a missing init or an event after close;
   - an event out of order.

   Do not register the build. If the difference changes capabilities, permissions or recipients, escalate to the owner: accepting it requires a new surface label, so every profile changes and the owner must trust again.

   A content-free event that changes none of these is a compatibility tolerance. Handle it in the launcher with an exact shape check and a regression test, and submit it for independent review.
4. **Failed.** Investigate other failures. An arm that runs past ten minutes fails. The runner stops its process tree and aborts if it cannot confirm teardown. A plan-limit event describes the account at that instant. Retrying after a quota reset cannot establish the pre-execution guarantee.

Until a build is registered, the launcher refuses it and native tasks are unavailable. Nothing falls back to an unqualified build. Builds that weren't qualified stay unregistered even after a later build passes. The one-shot approved project read (`operators/claude-project-read.mjs`) was approved for 2.1.337 alone and stays bound to that build.

Genuine prompt arms in this table are historical qualification requirements and remain blocked.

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

The [generated Codex procedure](../experiments/codex-qualification/README.md) now qualifies the legacy and namespaced question interfaces separately. Select the reviewed contract explicitly. The new interface has no recording mode.

The [Codex app-server adapter](stage-8a-codex-app-server.md) has its own [registry](../src/knowledge/codex-builds.json) and surface label `CODEX_SURFACE`. A refused executable, home, build, model, workspace, instruction source, environment, permission, item type or tool is a material change. See the [0.177.4 generated interface diagnostic](../experiments/codex-qualification/message-interface.md) for a way to inspect the changed surface without candidate registration.

## Qualified builds

| Build | Date | Result |
|---|---|---|
| 2.1.337 | 5 December 2026 | First qualification, `read` only. [Subscription profile](../experiments/claude-qualification/subscription-profile.md) |
| 2.1.341 | 10 December 2026 | Compatible for `read` and `observe`. The surface is unchanged. 2.1.341 adds a content-free `thinking_tokens` system event during longer turns: integer token estimates, a session ID and a UUID. The launcher now accepts exactly that shape inside a turn: a UUID and nonnegative integer estimates. [Report](../experiments/claude-qualification/compatibility/2.1.341.json) |
| 2.1.345 | 11 December 2026 | Compatible for `read`, `observe` and `pilot`. [Report](../experiments/claude-qualification/compatibility/2.1.345.json) |
| 2.1.346 | 11 December 2026 | Compatible for `read`, `observe` and `pilot`. [Report](../experiments/claude-qualification/compatibility/2.1.346.json) |
