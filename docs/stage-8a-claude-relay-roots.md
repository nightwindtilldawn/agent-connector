# Stage 8A · Claude workspace roots on the MCP connection

**Claude Code 2.1.337 answered the relay's workspace-roots queries. Its answers stayed fixed while Bash moved between two projects.** The observed roots described the directories configured at launch. They did not identify which project was active at the time of a read. The current-project requirement remains open and project knowledge remains owner-only.

## Windows observations

| Restricted launch | Native directory and passive read hook | Roots after initialization and at each of three reads | Root-list change notifications |
| --- | --- | --- | --- |
| Sibling B included with `--add-dir` | A → B → A | A and B at every sample | 0 |
| Separately registered B inside launch folder A | A → nested B → A | A at every sample | 0 |
| Sibling B included only in the explicit settings file | A → B → A | A and B at every sample | 0 |
| Same settings, with B removed on disk during the first read | A → B → A | A and B at every sample | 0 |

All four clients advertised `roots.listChanged: true`. In the settings-removal trial, the coordinator replaced its own launch settings, reread the file to verify the edit, and waited two seconds before releasing the first read. The subsequent native move to B succeeded. The file edit had no observed effect on access or root reporting through the end of that run. Other settings sources, longer reload intervals and interactive changes were outside this test.

## What the relay measured

The fixture used the production stdio server and HTTP relay client, with a local observer on that same connection. It installed the notification handler before connecting. After the client's initialized notification, the server issued one bounded `roots/list` request outside a tool call. It then queried again inside each read before forwarding the ordinary engine call. Only the local trace received the root labels. The coordinator joined each reading to the native tool result by its engine-issued receipt. Native `pwd -W` probes and read hooks established the tool-directory round trips independently. The engine returned a null source on every public read. The protocol defines roots as client-supplied filesystem locations. [MCP roots specification](https://modelcontextprotocol.io/specification/2025-11-25/client/roots)

The observer distinguishes an absent capability, an empty successful list, timeout, method refusal and other errors. It maps file URIs to known fixture labels without opening any reported path. A separate SDK client control sent a root-list change from A to B, then answered an in-call query with an empty list. The observer recorded the notification, queried the changed list and preserved the empty response. A client without the capability was recorded separately.

These were foreground parent calls on one relay per session. The measurements establish a connection-level signal. They provide no evidence of worker-specific placement or immediate revocation of a knowledge grant. Neither root reports nor change notifications were used for authorization.

## Reproduce

Run each mode sequentially on Windows with Node 24, Claude Code, Git for Windows and the repository dependencies. Each creates disposable project registrations, a private profile, an in-memory ledger and a loopback scripted model.

```powershell
node experiments/claude-qualification/engine-read-check.mjs roots-added
node experiments/claude-qualification/engine-read-check.mjs roots-nested
node experiments/claude-qualification/engine-read-check.mjs roots-settings
node experiments/claude-qualification/engine-read-check.mjs roots-settings-remove
node --test experiments/claude-qualification/roots-relay.test.mjs
```
