# Codex 0.177.4 question interface

**Decision on 16 December 2026** — Keep the [qualification check](model-tools.ts) and client registry unchanged. The model sees an unexpected namespace. The generated check expects a top-level function named `request_user_input`. A successful diagnostic here leaves the qualification refusal in force.

[OpenAI's change](https://github.com/openai/codex/pull/65952) describes grouping the question operation under `message_user`, conditional discovery and continued legacy routing. That is a plausible explanation for the observed behavior. We have no build-to-source attestation for this binary.

## Independent observation

On Windows with Node 24 and the exact executable SHA-256 `1b282960b16ec4295ca060ea1dd3f7db6825f6d4c5f030c8e63fb78ab717c418`, run from the repository root.

```powershell
node --test test/knowledge-codex-interface.test.ts
node experiments/codex-qualification/message-interface.mjs
node experiments/codex-qualification/message-interface.mjs --interactions
```

The [runner](message-interface.mjs) uses a fresh temporary Codex home, profile directories, workspace and ephemeral thread for each arm under the current Windows account. It reuses the launcher's handshake checks, disabled builtins, read-only sandbox, never-approve policy and teardown. Only a scripted loopback Responses endpoint receives the generated turn. No build registration, live tool handlers, owner interaction, authenticated model service, knowledge store, payment or permission change is involved. The first command tests fixtures only. The second inventories read tools. The last adds two inventories and four read-profile interactions.

Two complete runs of the final probe produced identical reports. In every profile `message_user` offered one operation, `request_user_input`. Its required questions array contains objects with an ID, header, question and labeled options with descriptions. No async variant appeared. These inventories concern declared tools. No proposal, actual push or memory read was executed.

| Profile | Other functions | SHA-256 of serialized tools |
| --- | --- | --- |
| Read | memory_search, memory_get_source | `d39cb0df99fcd743d0f361bb5d5b8524842386e635aec72612c898d1bf5d3f46` |
| Observe | Read plus memory_propose | `85f3d56ba7c5650b4669a8b4687e37aebf6dd723fd5cc13f91686eb9cf394633` |
| Push | case_list, case_read, memory_read_reference | `4165fe33493dc8f258a5281010af4b397801579aacb498cc0a6c4491cd80b31d` |

The digest covers the complete parsed tools array serialized with JSON.stringify, including nested descriptions and order. Read interactions require the pinned digest on every request. Observe and push compare the summarized namespace shape and function names. Their reported digests allow separate comparison.

| Scripted read call | Result on the next loopback request | End |
| --- | --- | --- |
| Bare request_user_input | Unavailable in Default mode | Scripted DONE |
| message_user.request_user_input | Same refusal | Scripted DONE |
| absent_fixture.request_user_input | Different response matching the original negative control | Scripted DONE |
| message_user.request_user_input, stop | Same Default-mode refusal | Held the continuation open and stopped the process tree |

Both spellings used identical arguments and produced the same correlated output digest `045bf037e48b30a9161aa2b1a57287e4fdf2042f0256da761ffda8e2eddfee92`. The control digest was `42a2595623ba5774f549d354871fcb018b16f249b2d3865b6c943688193fb02c`. Each inventory used one request and each interaction used two, totaling eleven per run. A local refusal still allowed a subsequent model request. No host RPC arrived. An unsolicited request would receive a method refusal and fail the diagnostic. That branch has fixture coverage only. The stop arm checks process exit and directory removal with a pending response. Owner cancellation, deadline behavior, other collaboration modes and real model decisions are outside this observation.

## Compatibility judgment

Matching behavior for two spellings in this mode cannot establish general equivalence. A name-only alias could hide new operations. A future review should check nested operation count, names, schemas, discovery settings, each delivery profile and the handling of any host request. Keep unknown shapes refused. Accepting a revised surface, qualifying a build, registering it and enabling real tasks require their own decisions.
