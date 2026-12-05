# Native Claude task-collection reads

On Windows, one fresh Connector-launched Claude session retrieved the same A evidence before and after its Bash working directory moved to neighboring project B. The loopback scripted model used only the handles it received from search. The harness observed two independent native `pwd -W` results and joined each engine receipt to the native tool use and result. This experiment exercises a synthetic task grant. Project knowledge remains owner-only.

| Native operation | Observed result |
| --- | --- |
| Search in A, then again in B | Both answers contained exactly the ten newest of twelve eligible A revision/digest handles in the same order, and A's authorized enrollment ID. |
| Read in A, then again in B | Each selected handle returned the complete expected A evidence envelope, including the pinned revision, digest and quotation. |
| Search for a word present only in withheld records; search for an absent word | Each returned an empty list. The fixture stored an owner-private record, records in another collection and audience, and a retained record from withdrawn B. |
| Withhold the candidate harness inventory for search | The engine observed no eligible member and the native result contained a receipt and a null result. |
| Withhold the modeled recipient for read; revoke the grant before a later read | Both native results contained a receipt and a null result. No enrollment identifier or excerpt was disclosed. |

The workbench enrolled and submitted all records via its authenticated HTTP routes. Only the coordinator could assign collection and audience labels in this fresh in-memory database. Both agent tools required the actual engine's corroborated admission plus a per-call socket and process-lifetime match to the designated relay. The engine passed the relay's request key to the task fixture. No MCP input supplied a unit, project, collection or receiving audience. A file movement or a directory name never selected B's records.

The launcher fixed the one local model endpoint, isolated profile, explicit MCP server, empty settings and settings sources. The fixture modeled the approved recipient from that launch and explicitly withheld it for one call. This control does not establish that all recipients, hooks, plugins or workers can be identified or technically excluded in a production installation. No native workers or changed project-local recipient configurations participated in this run. The test covers one top-level caller and one controlled Bash directory move. The integrated run checks six admitted requests and charges their 22 returned items and serialized payload bytes. Separate in-memory tests exercise shared unit and project limits, retries, expiry and rollback. Durable withdrawal, production admission and recipient qualification remain open.

An admitted miss counts toward call and byte limits and returns zero items. A logical retry is free only while the same request still has the same authorized result. If its inputs or eligible results change, a fresh request needs a new key. The final accounting transaction re-reads the scoped result and records a content-free denial if authorization changes.

Run from the repository root with Node 24, dependencies and `claude.exe` on PATH, with local process visibility:

```powershell
node experiments/claude-qualification/engine-read-check.mjs task-collection
```

## Structured observation from B

Run `node experiments/claude-qualification/engine-read-check.mjs task-proposals` for the separate write trial. The scripted session searched A, moved its shell to B, read the A revision returned by the search, and proposed a typed observation spanning the first seven code points of that revision. The owner-selected collection and audience came from the bound A task. Neither appeared in the model's proposal arguments.

Across five native memory calls, one proposal returned a candidate ID. The handler recorded exactly one candidate with the same ID and request key, unit author, A enrollment, source item, revision, digest, collection, audience and span. A one-nibble digest mismatch returned no candidate. A repeat using the correct revision and digest after grant revocation also returned no candidate. The workbench's source history, enrollment, record classifications, access revocations, project messaging directions and pair approvals matched their snapshots before the run. This is an unverified observation in the temporary candidate store. The existing read-only scenario continues to run with a separate read grant.

The disposable ledger permits two accepted proposals per unit and three per registered project over its lifetime. An authorized retry with the same unit and request key returns the original ID. Separate units can submit the same span as distinct candidates. Cross-unit deduplication, conflict detection and the production accounting window remain open. [Earlier proposal experiment](../../docs/stage-8a-structured-proposal.md)

### Withdrawal between commit and relay retry

Run `node experiments/claude-qualification/engine-read-check.mjs task-proposal-retry` for the retry control. The temporary coordinator intercepted one successful response after the database committed the candidate. It withdrew enrollment through the authenticated owner endpoint before returning a synthetic HTTP 401 bind challenge in place of the candidate acknowledgement. The installed relay rebound and retried the same request key and finding. The task grant still had time and capacity, and the direct relay and modeled recipient remained eligible.

The native result contained a receipt and a null candidate. Neither the original acknowledgement nor the enrollment ID reached the scripted model on that proposal. The model then submitted two fresh requests, one with an invalid digest and one with the original valid finding. Both returned a null candidate. The ledger contained the original unverified candidate with identical authorship and source metadata, one submission audit entry and three denials. The enrollment withdrawal was the only change to the source and governance snapshots. The control ran in memory with generated records and a loopback model. It exercised the relay's rebind retry without assigning review or verification authority.
