# Codex generated compatibility qualification

Run from a clean checkout on Windows with Node 24, the locked dependencies and the exact client on PATH. Use the [qualification driver](../claude-qualification/compat-qualify.mjs) for a candidate. It checks the installed digest, runs the adapter in a disposable source copy with a candidate-only registry, rechecks the digest and removes the copy. No registration is made in the project by these commands.

| Reviewed surface | Command | Expected checks |
| --- | --- | --- |
| Flat question function | `node experiments/claude-qualification/compat-qualify.mjs --codex --recheck` | 11 arms, including the original legacy call |
| Question under message_user | `node experiments/claude-qualification/compat-qualify.mjs --codex --surface=message_user --recheck` | 13 arms, including both spellings and stop after the local question refusal |

The [0.177.4 evidence](compatibility/0.177.4.json) was collected before registration. The generated registry now pins that exact digest to `message_user`. Without `--recheck`, a matching registered client returns its registry status without running any arm. Selecting a different surface for a registered digest stops qualification before the arms begin.

Use a fresh temporary Codex home, workspace and profile directories under the current Windows identity. Each arm has a scripted local Responses endpoint and generated data. Only the attribution control reuses its own temporary home on restart. No remote inference, private ledger or existing desktop session is needed. A version check runs with an isolated environment before launch. The candidate copy is for generated qualification only. The namespaced option rejects `--record` and `--genuine`. A successful run cannot enable real data, billing, client registration, a formal effectiveness experiment or a release.

## Acceptance

1. [Profiles](../../src/knowledge/codex-surface.ts) distinguish surface identity from binary version. Existing entries without a tool surface mean legacy. A different interface has its own read, observe and generated reference-push profile hashes. No dynamic fallback, mixed surfaces or subscription profile extension. The sole build in the temporary copy must match the collector's digest.
2. On each request the [contract](model-tools.ts) compares the complete tool array in wire order, including nested schemas, required fields, strict flags, descriptions and exact dynamic operations. Built-in description text is checked by digest. Reject unexpected metadata or sibling operations. A zero-request arm must independently demonstrate withdrawal before the turn.
3. Require an exact read, an owner-visible observation candidate with content-free audit, refused invalid arguments, owner stop and deadline, and a client-side Default-mode question refusal. Confirm correlated continuation through search and read. A question incurs no read debit. The namespaced stop arm ends before memory access. An unexpected RPC or late request fails qualification.
4. Capture the serialized frame and reference result at the fixture store boundary. Both model requests must preserve the frame and adjacent owner prompt. Check the actual debit, correlate the reference call with the requested handle and require the exact result bytes on continuation. Expiry, revocation and checkpoint failure after release must send zero requests. Only the two expected lapse refusals are consumed by their own controls.
5. Hold two tool calls open simultaneously. Bind distinct prompts, call IDs, arguments, outputs and answers to each native thread and turn. Stop the first process tree. Restart in the same temporary home and require the specific missing-rollout error for both ephemeral IDs.
6. Retain the clean revision, executable digest, surface, profiles, ordered arm summaries, counts, stages and audits. A partial or mismatched summary fails. Verify the actual script exit status, teardown and candidate identity as well. `compatible` applies solely to the named generated interface and capabilities tested. It supplies no evidence of model usefulness.

## Future changes

First inspect the [standalone diagnostic](message-interface.md) for the observed binary. Its executable and inventory pins deliberately limit it to that build. For a later binary claiming an existing contract, rerun the complete generated suite explicitly against that contract. For a different contract, review the full wire inventory, discovery and invocation semantics, assign a new label, add positive and negative controls and repeat independent review. Never infer an interface from a version range or accept an alias solely because an operation name is familiar. Registration needs a separate decision and a reviewed evidence record. R1 and subscription builds stay separate.

## Historical thread-scoped read experiment

On Windows, run `node experiments/codex-qualification/thread-read-check.mjs` from a checkout with the measured `codex.exe` on PATH. The fixture requires `codex-cli 0.173.0-alpha.4.1` and verifies SHA-256 `6c6b97a54db72d435dad217f7a428add2b40318f4cb077409ad1945bd7923541` before launching it. It creates a disposable Codex home, empty workspace and local scripted Responses endpoint. The owner’s existing threads and records are outside the experiment.

One host-launched app-server on private stdio started two ephemeral threads in the same generated workspace. Each `thread/start` reported the fixture provider, read-only sandbox and `never` approval policy. Both threads received the same generated read tool, whose arguments were empty. The host held both `item/tool/call` requests open at once. Their native thread and turn IDs matched the host's independent `thread/start` and `turn/start` replies. The scripted provider's distinct call IDs supplied an independent check on which request belonged to which generated prompt. [OpenAI app-server protocol](https://developers.openai.com/codex/app-server)

The fixture returned a fresh generated quote only for the selected thread's call. The other thread received `unavailable`. The scripted provider checked both tool-result histories for the matching call ID and expected content. Both turns completed. Closing stdio ended the app-server with exit code zero, and the fixture removed its temporary tree.

This measures two independent root threads on one private client connection. Durable grants, restart and resume, subordinate threads, provider or hook recipients outside this profile, and revocation during a read remain open. The ordinary desktop MCP adapter retains its existing routing-only status. [Existing Codex evidence](../../docs/stage-8a-codex-thread-binding.md)
