# Isolated initiative dispatch rehearsal

> Archived experiment. Use the [pinned source and fixtures](../initiative-archive.md) for all commands and file paths below.

Run `node experiments/initiative-timing/run.mjs` from the checkout with Node 24. This is a negative control and a small functional rehearsal. It is **not** an A3 or A5 qualification run.

The orchestration process models the stdio relay. A worker hosts a disposable SQLite ledger, real AgentTools registry, two synthetic grants, A1 publication and A2/A3 intake. The fixture supplies the identity and project checks. There is no listener, model call, real project, startup registration, settings change or authorization. The existing token bucket algorithm uses its own fixture instance keyed by project and session. Fixture rates are not production policy.

Both callers discover the same version. The first exact join takes effect. The concurrent join receives the same acknowledgement shape but its private precondition is stale. The rehearsal checks the independent receipt namespaces, immediate exact replay, changed payload, malformed submission, ambiguous and absent matches, no placement signal in the response and no transaction held during the wait.

The negative case simulates a 1,250 ms engine stall after a committed proposal. The separate timer returns one padded transient response and ignores the late result. A latch in a generated temporary folder blocks forwarding and a new relay reading that same folder refuses to start. Missing evidence fails closed. Processing time includes the dispatch queue and the round trip. This explicitly fails a production deadline gate. This test does not demonstrate crash-safe production coordination or a bound on timer scheduling delay. The worker stall tests late completion only. No timing sample from this rehearsal may substitute for paired A5 evidence.

## Outstanding boundary

A relay can decide when to release its own output. The engine also accepts agent calls on its authenticated loopback listener. The existing grant and integration prove different properties from a guarantee that every reader passes through a particular timed relay. The engine uses synchronous SQLite. An engine-side timer on that event loop cannot itself guarantee independent release. Waiting a full second at each end would cause routine timeouts.

Keep all initiative tools unregistered. Before a provider trial, agree on an enforceable boundary for every permitted caller, missed-timer handling, requalification after a failure and crash recovery. A new listener or supervisor requires an architecture decision. Neither project participation nor first-contact consent is evidence of a qualified relay.
