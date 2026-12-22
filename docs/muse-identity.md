# Muse Code · outbound identity and account state

22 December 2026 · research note · nothing built, nothing run · beside [the offline integration](muse.md)

Read from Meta's public documentation for the 1.5 series only. The pages were read through a summarizing fetch tool, so each statement below is second-hand. Words in quotation marks are the short excerpts that tool returned as exact. No Muse Code binary, profile, credential or account was looked for, opened or started.

## The requirement

A tool call is attributed to one session by evidence the engine can check itself, on every call. An id that a relay reports, a value anyone can copy, and a match on tool name, arguments, text or time are not such evidence.

## Conclusion

1. **Nothing Muse Code documents attributes a call by itself.** The documentation describes no session, thread or call id in an MCP request. The one id a server receives, `MUSE_SESSION_ID`, is an environment variable the relay would report, it is not secret, and it names only the session that started the server.
2. **One mechanism can meet the requirement, and it is the one the managed Grok relay already uses** ([grok-acp-relay.ts](../src/messaging/integrations/grok-acp-relay.ts)): a value minted for each launch and placed in the relay's environment, plus the operating system's record that the relay's connection belongs to a process descended from the host the engine started. The [process launcher](muse.md#process-launcher) supplies the other half: the engine starts the host itself, gives it a private profile and creates its only session.
3. **It is a judgment call, so it is not built.** It attributes a call to one launch. A launch is one session only if that session has no subagents, and the documentation says a subagent's call reaches the same server with nothing to tell it apart. Two further facts can only be read from a real host. All three are listed under [What a real host must show](#what-a-real-host-must-show).
4. **A first owner exchange does not need it.** The owner mode declares no identity and no tools, and closes on any tool activity.

| # | Mechanism | Meets the requirement |
|---|---|---|
| 1 | `MUSE_SESSION_ID` in the server's environment | No |
| 2 | A per-launch value in the server entry's `env` | No, alone |
| 3 | Process ancestry from the relay to the host the engine started | Binds to the launch, not to a session |
| 4 | 2 and 3 together, on a host with one session | Yes for the launch. For one session only without subagents. Recommended |
| 5 | An HTTP server entry with a per-launch header | No better than 4, and more to build |
| 6 | Session or call ids in the MCP request | Nothing documented |
| 7 | The approval request on the engine's own pipe | No, alone. The complement to 4 for subagents |
| 8 | Hooks declared by the client over MSP | Possibly the strongest. Experimental and under-documented |
| 9 | Command hooks in the profile | No |
| 10 | Tool batch notices and tool call items | No |

## The mechanisms

### 1. `MUSE_SESSION_ID` in the server's environment

- **Documented:** a stdio server starts with a cleared environment built from an allowlist, then the entry's `env`, then `MUSE_SESSION_ID`, "the id of the session that started the child, set last". It "replaces any configured or inherited value of that name, including after a resume" ([MCP servers][mcp]). The user manual says the same in one line ([Extending][extending]).
- **The engine can verify:** nothing about the caller. It can compare the reported id with the session id it supplied at `session/start`.
- **On trust:** that the process reporting the id is the server the host started. The id appears in session lists, transcripts and hook payloads, so any process can present it. It names the starting session, so a subagent's call carries the root's id.
- **Verdict:** no. A consistency check at most.

### 2. A per-launch value in the server entry's `env`

- **Documented:** a stdio entry takes `command`, `args`, `env` and `cwd`. `command` is run directly, not through a shell. The entry's `env` overrides the allowlist, and everything else is stripped. Entries come from the user's `settings.json` at `$XDG_CONFIG_HOME/muse/settings.json`, from a trusted workspace's `.mcp.json`, or from `session/start` as `config.mcpServers` ([MCP servers][mcp], [SessionMcpServerConfig][mcpconfig], [Plugins in SDK sessions][sdkplugins]). A process reads its MCP configuration once, at startup.
- **The engine can verify:** that the caller presents the value it minted for this launch, compared in constant time, and that the launch is still alive.
- **On trust:** possession only. The value is in a file or in a process environment, and both can be read by any process of the same Windows user, including the agent's own shell commands. A copied value passes.
- **Verdict:** no, alone.

### 3. Process ancestry from the relay to the host

- **Documented:** only that the host starts the server command directly, when a session starts. Nothing says which process starts it. The error list names a daemon (`daemonDraining`), so a helper outside the host's process tree is possible.
- **The engine can verify:** the Windows owner of the relay's TCP connection, and the parent chain from that process to the host process the engine itself started inside its job. Both are read from the operating system on every call ([process-tree.ts](../src/messaging/process-tree.ts)).
- **On trust:** that everything below the host is one session. The agent's shell commands, hooks and subagents are descendants too. Windows records a parent id at creation and never revalidates it, so a reused process id, or a parent deliberately assigned by another process of the same user, is not seen. The Grok relay has the same limit.
- **Verdict:** binds a call to the launch. Not to a session by itself.

### 4. Both together, on a host with one session (recommended)

- **What it is:** the engine adds one stdio entry for the existing relay, with a fresh value in its `env`, to the session it creates. On each call it checks the value, the connection's owner, the ancestry to its own host process, that the launch is alive and that the process is the one that first bound.
- **The engine can verify:** all of the above, itself, on every call. It also knows the host has one root session, because it created it over a pipe that carries nothing else, and [the session closes](muse.md#what-is-assumed-about-msp) on any frame naming another session.
- **On trust:** three things, taken up under [What a real host must show](#what-a-real-host-must-show). Two fail closed: if the entry is not admitted or the server is not a descendant of the host, no call is ever accepted. The third does not: a subagent's call arrives at the same server and looks like its root's.
- **Verdict:** meets the requirement for the launch. Meets it for one session only if that session has no subagents, or if the owner decides that a subagent's call counts as its root session's. That is the judgment call.

### 5. An HTTP server entry with a per-launch header

- **Documented:** a streamable HTTP entry takes `url` and `headers`. Header values are sent literally, with no variable expansion ([MCP servers][mcp]).
- **The engine can verify:** the header, and the owner and ancestry of the connection, which would be the host's own.
- **On trust:** the same as 4. Nothing says which process makes the request.
- **Verdict:** no better than 4. It needs an MCP endpoint in the engine where the relay already exists.

### 6. Session or call ids in the MCP request

- **Documented:** nothing. The MCP guide mentions no `_meta`, session id, thread id or call id on `initialize` or `tools/call`.
- **Verdict:** nothing to build on. Only recorded frames from a real host can show what is sent.

### 7. The approval request on the engine's own pipe

- **Documented:** `approval/request` carries `sessionId`, `turnId`, `itemId` (the waiting `toolCall` item), `toolCallId`, `toolName`, `rawArgs` and, "only for a child (native subagent) approval projected onto the parent", a `subagentOrigin` with `childSessionId`, `subagentId` and `childRunId` ([ApprovalRequestParams][approval], [ApprovalSubagentOrigin][suborigin]). MCP calls follow the normal approval policy, and tools a server marks read-only run without a prompt in the on-request mode ([MCP servers][mcp]). `session/start` takes an `approvalMode` ([session/start][start]).
- **The engine can verify:** the request arrives on the pipe it owns, before the call runs, and names the session, the turn and the call. It says whether a subagent raised it. The engine decides, once.
- **On trust:** that the host asks for every relay call, which depends on the approval mode and on the relay marking no tool read-only. Linking an approved call to the relay request that follows would be by tool name and arguments, which the requirement rules out.
- **Verdict:** no, alone. It is the one documented place where the engine can see and refuse a subagent's call, so it is the complement to 4.

### 8. Hooks declared by the client over MSP

- **Documented:** `hook/declare` is experimental. It "declares the plugin hooks of the plugins the client hosts", for the connection only. Events include `preToolUse` with a tool-name `matcher`. The host then sends `hook/request` with `sessionId`, `turnId`, `event` and `input`, and the answer may be a `deny`, or a `rewrite` with "the new tool input". The deadline is at most 10 seconds ([hook/declare][hookdeclare], [HookDeclaration][hookdecl], [HookRequestParams][hookreq], [HookRequestResult][hookres]).
- **The engine could verify:** if it answered every relay call's `preToolUse` on its own pipe and wrote a single-use value into the call's input, that value would come back through the relay. That is a per-call binding the engine mints and checks itself.
- **On trust:** an experimental surface meant for plugins. Whether it fires for MCP tools and inside subagents is not stated. The request has no subagent field. What the host does when the answer is late is not stated. The rewritten input becomes part of what the model can read.
- **Verdict:** possibly the strongest, and the least certain. Not a basis for a build without an experiment on a real host.

### 9. Command hooks in the profile

- **Documented:** hook commands get a cleared environment with `MUSE_SESSION_ID` for the top-level chat and `MUSE_THREAD_ID` for "the chat or subagent the hook fires for". A `PreToolUse` payload has `session_id`, `turn_id`, `tool_name`, `tool_input` and `tool_use_id`, and the hook may deny or rewrite the call ([Hooks][hooks], [Hook events and payloads][hookevents]). Hooks run outside the sandbox.
- **The engine can verify:** nothing new. A hook is another process reporting to the engine, with the same question about who it is.
- **Verdict:** no. Diagnostic evidence at most, as the earlier research concluded.

### 10. Tool batch notices and tool call items

- **Documented:** `turn/toolBatchSubmitted` is experimental and ephemeral, is sent only for two or more calls, "before any of them starts", and lists each call's `callId`, `tool` and `args` ([turn/toolBatchSubmitted][batch], [SubmittedToolCall][submitted]). `toolCall` is an item kind ([ItemKind][itemkind]).
- **The engine can verify:** on its own pipe, that this session's model submitted these calls.
- **On trust:** a single call is not announced. Linking a notice to a relay request is by tool and arguments.
- **Verdict:** no.

## What a real host must show

Each needs a separately authorized run of an installed client with a synthetic profile and a harmless recording server. None can be settled from the documentation.

1. **Whether a server entry sent at `session/start` is started and offered to the model.** `session/start` says of `config` that "only its `mcpServers` member is admitted", and the guide says the request needs the `sessionMcp` capability ([session/start][start], [Plugins in SDK sessions][sdkplugins], [CapabilityName][capability]). But [SessionConfig][config] also has an experimental `admitSessionMcpServers`: omitted "keeps today's withheld behaviour", and "the doors refuse every spelled value". What is withheld is not defined in what was read. If the roster is not usable, the alternative is an entry in the profile's `settings.json`, and that has a side effect the owner must decide on: the subscription page says that when the settings file exists but the Contributor mode setting was never saved, a headless run can have Contributor mode on ([Subscriptions][subscriptions]).
2. **Whether the stdio server is a descendant of the host process.** If it is not, every call is refused and the mechanism is unusable, not unsafe.
3. **What a subagent's relay call looks like.** Whether every relay call raises an approval request that carries `subagentOrigin` for a child, or whether subagents can be turned off for a served session. The only documented restriction on built-in tools, `allowedBuiltInTools`, is experimental, and the reference says hosts currently refuse any value for it ([SessionConfig][config]).

## What a build would be

Not started. Listed so the cost is known.

- A resolver beside the session, shaped like `managedRelay`: the launch value, the connection owner, the ancestry to the host, one grant for the session. It uses the existing [IdentityResolver](../src/messaging/integration.ts) contract and the existing relay with its `--session-env` option. Neither changes.
- [muse-native-process.ts](../src/muse-native-process.ts) exposes the host's process id to the resolver.
- [muse-session.ts](../src/messaging/integrations/muse-session.ts) sends the entry at `session/start`, accepts tool call items for the relay's tools only, refuses any approval that carries `subagentOrigin`, and declares `identity` and `tools`.
- [The test program](../test/fixtures/native-msp.cs) starts the entry's command as a child and forwards one tool call.
- Negative tests: a relay under another launch, a reused or stale launch value, a relay outside any launch, a relay whose launch has ended, and a call raised by a subagent.

## Account state

The shared launcher needs three things about the sign-in on every step: the account, the provider's billing workspace, and a sign-in generation that changes on a switch away and back ([native-session.ts](../src/native-session.ts)).

| Needed | What the documentation gives | Gap |
|---|---|---|
| Where the sign-in is kept | "Muse Code stores the credential for you." No file, folder or credential store is named. `muse logout` "clears the stored browser session and any stored key" ([Authentication][auth]). User settings are at `$XDG_CONFIG_HOME/muse/settings.json`, and `initialize` reports `museHome`, the "absolute path of the muse home directory" ([Configuration][configuration], [InitializeResult][initresult]). | No documented file to read or to pin |
| Which credential is in effect | "Muse Code uses `META_API_KEY` if set, then a stored key, and only then a stored browser session" ([Authentication][auth]). Over MSP, the experimental `account/read` returns `state` as `loggedOut`, `envKey`, `apiKey` or `accountLogin`, an optional display `label`, and `credentialRequired`. The fields "never carry key material". `account/changed` carries the same payload ([account/read][accountread], [AccountState][accountstate], [AccountStateKind][accountkind]). | Readable only from a running host |
| The account | The `label`, described as, for example, the account identity for `accountLogin`. | Display text. No stable account id |
| The billing workspace | Nothing. The subscription "works only through the Muse Code CLI while signed in", attaches to the key "automatically connected in the Muse Code CLI onboarding process", and "usage through any additional API keys you create is billed pay-as-you-go" ([Subscriptions][subscriptions]). `usage/read` returns the last observed subscription window and tier "without a model call" ([usage/read][usageread]). | No workspace or organization id. Which `state` the onboarding key shows as is not stated |
| A sign-in generation | Nothing. | A sign-out and sign-in between two launches is invisible |

**What a reader would have to read.** Not files: the documentation names none. It would be a protocol reading from the host the engine has started: after `initialize` and before `session/start`, call `account/read`, require the one `state` the owner's billing decision names, take `label` as the account, and close on any `account/changed`. The environment allowlist already rules out `envKey`. Three limits remain and must be stated to the owner, not papered over: the label is display text, the workspace would be a fixed word because none is reported, and the generation would cover one launch only.

**How that fits the shared launcher.** `nativeSessionLauncher` asks the adapter for account evidence before it starts anything, and a protocol reading needs the host running. The arrangement that needs no shared change is the one the installed Grok route uses: the owner states the account when the installation is reviewed, the adapter's `read` returns that recorded identity, and `connect` compares it with `account/read` before `session/start` and stops the host on any difference.

**What is built.** The comparison in `connect`, against the scripted host and the test program only: [part 5 of what a first real exchange needs](muse.md#what-a-first-real-exchange-needs). It requires `accountLogin`. If a subscription sign-in shows as another `state`, no session opens, and which `state` to require becomes the owner's decision. Nothing records the owner-stated account for an installed client yet.

**Reading it for real is an owner authorization.** It means starting the installed binary against a profile that holds a real sign-in. Whether `account/read` contacts the network is not stated.

## Also found, for the launcher

- `initialize` returns `museHome` as a required, stable field. The `MUSE_HOME` variable itself does not appear in what was read, so [assumption 27](muse.md#assumptions-about-the-installed-client) stays an assumption.
- `MUSE_CONTRIBUTOR_MODE` (`1` or `0`), `MUSE_ENABLE_WEB_TOOLS=0` and `MUSE_WEB_SEARCH_MODE` are documented per-run controls ([Subscriptions][subscriptions], [Configuration][configuration]). Whether `muse serve` honours them is not covered. The launcher passes none of them today.
- The 1.5 reference lists 85 notifications. The session handles the turn, item and plan notices, ignores five others and closes on anything else, so an ordinary status or token-usage notice from a real host would end the first exchange.
- The approval request in the reference names its menu `availableChoices` and its target `currentRequirementId`. The scripted reading uses `choices`. The owner mode is unaffected, since it closes on any approval request.

[mcp]: https://meta-models.github.io/muse-code-sdk/1.5/guides/extend/mcp-servers/
[hooks]: https://meta-models.github.io/muse-code-sdk/1.5/guides/extend/hooks/
[hookevents]: https://meta-models.github.io/muse-code-sdk/1.5/guides/plugins/reference/hook-events/
[sdkplugins]: https://meta-models.github.io/muse-code-sdk/1.5/guides/plugins/concepts/plugins-in-sdk-sessions/
[config]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/sessionconfig/
[mcpconfig]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/sessionmcpserverconfig/
[start]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/methods/session-start/
[capability]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/capabilityname/
[approval]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/approvalrequestparams/
[suborigin]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/approvalsubagentorigin/
[hookdeclare]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/methods/hook-declare/
[hookdecl]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/hookdeclaration/
[hookreq]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/hookrequestparams/
[hookres]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/hookrequestresult/
[batch]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/notifications/turn-toolbatchsubmitted/
[submitted]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/submittedtoolcall/
[itemkind]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/itemkind/
[initresult]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/initializeresult/
[accountread]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/methods/account-read/
[accountstate]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/accountstate/
[accountkind]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/types/accountstatekind/
[usageread]: https://meta-models.github.io/muse-code-sdk/1.5/generated/msp/methods/usage-read/
[auth]: https://dev.meta.ai/docs/muse-code/auth
[subscriptions]: https://dev.meta.ai/docs/muse-code/subscriptions
[configuration]: https://dev.meta.ai/docs/muse-code/configuration
[extending]: https://dev.meta.ai/docs/muse-code/extending
