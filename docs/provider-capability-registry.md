# Provider Capability Registry

Status: revision 2 (2026-12-19). On 19 December 2026 the owner approved phases 0 to 2 subject to six
architectural revisions, which this revision makes (section 16 maps each one). They merged on 21 December (PR #203,
#204 and #205). Phases 3 to 7 are not approved and come back for separate approval. This document authorizes no new
external destination, no additional credential access, no paid API request, no billing-policy change and no production
deployment.

## 1. Summary

Agent Connector keeps its own versioned registry of what providers offer: models, harnesses, sign-in methods,
plans, funding sources, credit and reserve programmes, reasoning efforts, prices, limits, restrictions and
deprecations. Outside catalogues and provider documentation may feed it later, but never own it.

Three things stay separate throughout:

- **Discovery** says a fact exists and where it was read.
- **Verification** says, along five independent dimensions, what has been confirmed and for whom.
- **Authorization** is the owner's decision, recorded elsewhere (billing rules, launcher settings, operation
  authorization). The registry holds no authorization and cannot produce one.

The registry is read-only information for the rest of the engine. No registry record, however well verified,
enables spending, a data destination, a permission or a change to a running session.

## 2. What existed before phase 1

| Piece | Where | What it knows |
|---|---|---|
| Quota readers | `src/agents/*-quota.ts`, `src/quotas.ts` | The signed-in account's plan, usage windows, balances per pool |
| Balance book | `src/balances.ts` | Pools of money per account and currency; "not reported" is never taken as zero |
| Billing rules | `src/billing.ts`, `src/billing-types.ts` | Four modes, paid sources `credits`, `overage`, `api` |
| Integration registry | `src/messaging/integration.ts` | Capabilities of each connected agent |
| Workbench agent list | `web/src/api.ts` (`AGENTS`) | Display names and per-agent options |

Model names are nearly absent from shared code, so there is little hardcoding to undo. What is missing is one
place that says what a plan includes, which model runs under which harness, and what has been confirmed.

## 3. Concepts

Each is a record kind with a stable id. Shared code refers to kinds and ids, never to a provider's names.

| Kind | Examples of what it holds |
|---|---|
| Provider | Who bills and who serves; documentation roots |
| Model | Context and output limits, modalities, release, status, successor |
| Route | One model reached through one provider endpoint: price, effort levels, limits, restrictions |
| Harness | An agent program (native CLI, agent SDK, hosted agent API): which sign-in methods and routes it accepts |
| Sign-in method | Subscription sign-in, API key, cloud identity; what each may fund |
| Plan | A subscription tier: its windows, included models, benefits |
| Funding source | Subscription allowance, overage, purchased credits, promotional credits, API billing |
| Benefit | Something a plan includes: monthly API credits, a model, a higher limit; with expiry and rollover rules |
| Reserve programme | A provider-held allowance drawn on after the main one, with its own rules |
| Restriction | "API key only for third-party products", region limits, retention requirements, branding rules |
| Account | One sign-in of one agent: its plan, signals, entitlements |
| Deprecation | Announced date, retirement date, successor |

Purchased and promotional credits are separate funding sources because they differ in expiry, refund and what
they may pay for.

## 4. Record model

Every stored fact is an **observation**, and observations are append-only:

```
kind, subject   what it is about            (route, anthropic/claude-opus-5-5)
field           one declared field          (price.input, or a verification dimension)
scope           who and where it holds for  (section 4.2)
value           typed value
source          source kind, source id, exact locator (URL, file and commit, reader name)
fetchedAt       when it was read
validUntil      when the fact itself ends, if it says (a promotion's end, a benefit's expiry)
evidence        content hash of what was read; for documents, the quoted text
```

Every field is declared once, in the field table (section 6), with its class, its scope, and which sources may
speak to it. An observation for an undeclared field, from a source not allowed for the field, or with the
wrong scope, is refused when written.

### 4.1 Two classes of field

| | Reference | Operational |
|---|---|---|
| What | Public description: prices, limits, effort lists, plan definitions, restrictions | What is true for one account or one installation now: plan held, entitlement, eligibility, balance facts, qualification |
| Scope | Global, or by plan, route or harness version | Always an account, connection or installation |
| In snapshots | Yes | Never |
| Rollback | Restores an earlier view | Not affected |
| When old | Shown as stale, still readable | Unusable until read again |
| Owner pin | Allowed | Refused |

### 4.2 Scope

A scope is a set of keys from: `account`, `organization`, `connection`, `plan`, `route`, `harness`,
`harnessVersion`. Each field declares the keys it requires and the keys it allows.

- Resolution matches scope exactly. A fact observed for one account is never returned for another, and never
  for a query that names no account. There is no wildcard over accounts.
- Listing an account-scoped field requires naming the account. No call returns facts of several accounts.
- An account key is `agent|account id`, the same key the balance book uses, where the reader gives an id.
  Where it gives only a label (an address), the key is a digest of the label: two sign-ins stay apart and the
  registry keeps no address. A reading that cannot tell which account it saw is scoped to that agent's unnamed
  account and is never merged with a named one.
- An organization or connection narrows further where the reader reports it: the same person may hold different
  entitlements through a personal sign-in and an organization.
- Compatibility and qualification facts carry `harness` and `harnessVersion`. A fact for one harness version
  says nothing about another: the other version resolves as unknown.

### 4.3 Verification dimensions

Verification is five separate questions, not one ladder. Each is a field with a yes or no claim, its own
scope, and its own permitted sources. None implies another.

| Dimension | Question | Scope | Class | Who may answer |
|---|---|---|---|---|
| Global availability | Does the provider offer it at all | global | reference | Documentation, provider API; catalogues as supplement |
| Plan eligibility | Does a named plan include it | plan | reference | Documentation, after owner review |
| Account entitlement | Does this account have it | account (plus organization, connection) | operational | Runtime readers, provider API |
| Harness compatibility | Does it work under this harness version | harness, harnessVersion | reference | Documentation; qualification results |
| Connector qualification | Has this installation qualified it | harness, harnessVersion | operational | A recorded qualification result only |

Each dimension resolves, for a given scope, to one of: `confirmed`, `denied`, `unknown`, `stale`, `disputed`.
Only `confirmed` satisfies a requirement.

A consumer states which dimensions it needs and how fresh each must be. Display may need none. Model selection
needs availability and entitlement. A launcher needs entitlement, compatibility and qualification. A public
announcement can confirm availability and nothing else; a plan page can confirm plan eligibility and nothing
about the account.

One operational field is not a dimension and answers none of them: `toolStartup`, the furthest point any client of
a harness reached lately in starting Agent Connector's MCP tools, as its relays reported it to this engine
([MCP readiness](mcp-readiness.md)). Its scope is the harness, only a reader source may write it, the owner
cannot pin it and it is unusable ten minutes after its last recorded confirmation. One feed writes it; a row from
any other reader or with any other value is displayed as unknown. It is a summary for display and diagnosis. It
is not an installation fact, it names no session, and it is never read to decide what a session may do.

**Authorization is not a dimension.** All five confirmed still authorizes nothing. The owner's decision is
recorded where it already lives, and those places may consult the registry but are never written by it.

## 5. Sources

Only the first row is used in phases 0 to 2.

| Source | Role | Licence and terms | Status |
|---|---|---|---|
| Runtime readers (existing) | Authority for account facts | Own data | Phase 1 |
| Seed in the code (`seedAgents`, `src/registry/feed.ts`) | The agents the engine reads: ids and names | Own data | Phase 1 |
| Provider model-list APIs | Authority for which models an account can call | Provider API terms | Phase 5, not approved |
| Official documentation | Authority for plans, benefits, restrictions, prices | Read, quote briefly, link | Phase 6, not approved |
| Models.dev | Supplement: public model and route facts | MIT | Accepted in principle; phase 3, not approved |
| LiteLLM cost map | Cross-check: prices, deprecation dates, successors | MIT outside `litellm/enterprise/` | Accepted in principle; phase 4, not approved |
| OpenRouter models API | Cross-check for routes through OpenRouter only | Terms forbid tools that "scrape or copy any information on the Site or the Services" | Disabled pending clarification |

Models.dev is community pull requests plus a sync job "every six hours", with no accuracy guarantee. LiteLLM
says "we update it routinely" and each entry carries a `source` URL; it has `deprecation_date` and
`successor_model`, which Models.dev lacks. No adapter for any outside source is built in phases 0 to 2, and no
code in those phases opens a network connection.

## 6. Field table, authority and conflicts

One table in `src/registry/fields.ts` declares every field: its class, scope keys, value type, freshness limit,
which source kinds are **authoritative** and which may **supplement**. Adapters do not decide authority.

Source kinds: `reader`, `provider-api`, `documentation`, `qualification`, `catalogue`, `seed`, `owner`.

| Field group | Authoritative | May supplement |
|---|---|---|
| Account plan, signals, entitlement | reader, provider-api | none |
| Connector qualification | qualification | none |
| Tool startup summary (`toolStartup`) | reader | none |
| Installed client identity (`installation`) | reader | none |
| Harness compatibility | qualification, documentation | none |
| Plans, benefits, credits, reserve rules, restrictions | documentation | none |
| Global availability, list price, limits, effort levels | documentation, provider-api | catalogue, seed |
| Deprecation and successor | documentation | catalogue |
| Names and other display text | documentation, provider-api | catalogue, seed |

### 6.1 Resolution

For one subject, field and exact scope:

1. Each source's newest observation stands for that source. Its older ones are history.
2. An observation past its `validUntil` no longer counts, whichever class it is. Nor does an operational
   observation past the field's freshness limit: when every one is that old the field is `stale`.
3. **Authoritative sources that agree** give the value.
4. **Authoritative sources that disagree:**
   - For a field that declares a ranking (for example provider API over documentation for limits), the higher
     ranked source gives the value and the disagreement is listed for review.
   - Otherwise the field is `disputed`. Nothing is picked by age or by majority.
   - A disputed verification dimension or operational field is not confirmed. In particular, when one
     authoritative source denies an entitlement and another confirms it, it is not confirmed until they agree.
   - A disputed reference field shows every value with its source. Consumers that need it treat it as unknown.
5. With no authoritative observation, supplements that agree give the value, marked as supplementary.
   Supplements that disagree are `disputed`.
6. A supplement that contradicts an authoritative value changes nothing and is listed for review.

### 6.2 Owner pins

A pin is an observation with source kind `owner`. It settles a reference field: it outranks supplements and
breaks a dispute between authoritative sources.

A pin is refused for every operational field and for every verification dimension. The owner cannot make an
account entitled, eligible or qualified by saying so; only a reader, a provider API or a qualification result
can. A pin never changes what an authoritative source observed, only which value the resolved view shows.

### 6.3 Freshness

Each field has a limit. A reference value past its limit is still returned, marked stale. An operational value
past its limit is `stale`, which is not confirmed: the consumer must cause a new read. Nothing extends an
operational fact's life except a new observation from a permitted source.

## 7. Snapshots, rollback and turn references

### 7.1 Snapshots

A snapshot is the resolved view of all **reference** fields, stored whole with a content hash and validated
before it becomes current. It contains no operational fact. The engine reads reference data only from the
current snapshot, so it works with the network off and after a failed refresh.

### 7.2 Rollback

Rollback writes a new snapshot with an earlier snapshot's content and makes it current. Each snapshot records
which observations it was resolved from. The reference observations the restored snapshot did not use stay in
history but are left out of later resolution, so the next refresh does not silently bring them back. A source
that reads the same value again afterwards makes a new observation, which counts. A pin is a reference
observation like any other: a rollback to a snapshot from before it sets it aside.

Rollback cannot resurrect an operational fact, by construction:

- Entitlements, account eligibility, plan held, balances and qualification are never in a snapshot, so no
  snapshot can restore them. After any rollback they resolve from the current observations exactly as before.
- A revocation is the reader's newest observation. Observations are append-only, so it cannot be removed.
- Balances stay in the balance book, which the registry does not write.
- A time-limited reference fact (a promotion, a benefit's dates) carries `validUntil`. Resolution checks it at
  read time, so a restored snapshot that still contains an expired offer does not show it as current.
- After a rollback, operational facts older than their freshness limit are `stale` like any others and need a
  new read. Rollback never resets a fact's age.

### 7.3 Turn references

When a turn starts, the engine may take a **registry reference**: the current snapshot id, the scopes asked
about, each resolved value used and the observation behind it, stored once with a content hash and never
changed. A reference answers "what did the registry say when this turn ran" exactly, whatever has been
refreshed, rolled back or expired since.

- The unit is the turn, not the session. A session that lasts a week has one reference per turn.
- A registry change never alters a running turn and never changes which route a session has selected.
- A later, user-initiated model switch inside a conversation selects a new route. The next turn takes a new
  reference for that route; earlier turns keep theirs. The registry needs no change to support this.
- At each turn start the selected route's operational requirements are resolved again. If an entitlement has
  been revoked or gone stale, the turn does not start on it; that is the consumer's rule, not a registry write.

## 8. Refresh and change detection (phases 3 to 6, not approved)

- **Schedules.** Per source: off, manual only, or an interval. Manual refresh per provider and for all.
- **Deterministic first.** Catalogues are compared field by field. Documents are hashed per section. An
  unchanged hash costs no model tokens.
- **AI-assisted interpretation.** Only changed sections go to a model. The text is passed as data, the model has
  no tools, and each proposed observation carries a verbatim quote that the engine checks against the fetched
  text. Results are review items, never applied directly.
- **Funding the interpretation is configurable:** a subscription session, API billing, or local inference.
  None is the default and there is no fallback from one to another. Each choice takes effect only with the
  owner's explicit authorization for that funding source, recorded in billing settings, and API billing is
  subject to the billing rules like any other paid work. With nothing authorized, changed sections wait.
- **Change history.** Settings shows what changed between any two snapshots and who or what accepted it.

## 9. Safety boundary

- The registry exposes read functions to consumers. It has no call that changes a billing rule, a launcher, a
  credential, a permission or a session.
- Automatic acceptance, when outside sources exist, is limited to reference fields from a source allowed to
  speak to them. Plans, benefits, credits, reserves and restrictions need owner review.
- A reviewed registry change is still only information. Turning it into behaviour is a separate owner action
  in the place that already governs it.
- Each outside source will be limited to a fixed list of hosts, and adding a host is a reviewed change.
  Requests will carry no account detail and no project detail.
- Fetched text is untrusted. It is never executed and never placed in an agent's instructions.

## 10. Offline and failure behaviour

- The engine ships with a seed and works from it with the network off. Phases 0 to 2 never use the network.
- A failed or malformed refresh keeps the current snapshot. A snapshot that fails validation is never made
  current.
- A source that disappears keeps its observations, which age. Nothing is deleted.
- A reader that fails leaves the account's operational facts to go stale; a failure is never read as "no".

## 11. Settings interface (phase 2)

One read-only section, built from the shared components in `web/src/ui/`:

- A card per agent, for its signed-in account: the plan and the paid-usage signal its reader reports, each with
  how long ago it was read and where from. A fact too old to use says "Needs a new read" and what was last read.
- Each agent has five separate checks from §4.3. The page reads only that harness's own evidence, with an
  exact plan or account where required. Checks needing an unidentified installation version stay unchecked.
  Model and route results never imply a harness result. None of the checks grants permission.
- Account changes and expiry refresh the local view. A failed refresh cannot keep a result current past its deadline.
  Stale values retain the time and source of the last reading.
- The header's refresh asks the existing runtime readers to read again. It reaches nothing the readers do not
  already reach.
- The page is called Capabilities, and reads `GET /api/registry`, which changes nothing.
- Snapshot history with comparison and rollback arrives with phase 3, when there is something to compare.

## 12. Storage and interface

SQLite tables through the existing migrations, schema name `capability-registry/1`:

| Table | Holds |
|---|---|
| `registry_observation` | Append-only observations; a trigger refuses deletes and every update except moving "last confirmed" forward |
| `registry_snapshot` | Reference views, with parent, origin, the observations each was resolved from, and a content hash |
| `registry_head` | Which snapshot is current |
| `registry_reference` | Immutable turn references |

One module, `src/registry/`. Reads: `resolve`, `verify` (dimensions for a scope), `list`, `history`,
`reference`. Writes are internal to the registry and its sources: `observe`, `pin`, `promote`, `rollback`.

PR #202 (API-funded agent routes) fits this without change to its design: its route would be a registry route
whose launcher requires entitlement, compatibility and qualification confirmed, and its billing questions stay
with the billing owner.

## 13. Phases

Each phase is its own pull request with independent review, and can be the last.

| Phase | Delivers | Network | Approval |
|---|---|---|---|
| 0 | This document, revision 2 | none | Approved with revisions |
| 1 | Migration, store, field table, resolution, snapshots, rollback, turn references, seed, quota reader feed | none | Approved |
| 2 | Read-only Settings section; manual refresh of runtime readers | none | Approved |
| 3 | Models.dev adapter; review and disputed lists; history comparison | models.dev | Not approved |
| 4 | LiteLLM adapter for deprecations and price cross-check | raw.githubusercontent.com | Not approved |
| 5 | Provider model-list discovery with existing credentials | provider APIs | Not approved |
| 6 | Documentation watcher, then AI interpretation with configurable funding | provider doc hosts | Not approved |
| 7 | Consumers adopt the registry one at a time | none | Not approved |

Tests required in phases 1 and 2: migration from the previous schema, offline operation, account isolation,
stale data, conflicting evidence, rollback, and regression of quota, balance and billing behaviour.

## 14. Not verified

- Models.dev's sync schedule beyond the first part of its `sync.md`, which begins "TODO: delete".
- Whether `github.com/sst/models.dev` formally redirects to `anomalyco/models.dev`.
- The content of `litellm/enterprise/LICENSE`.
- OpenRouter's price unit, its rate limits, and whether its terms permit keeping API responses.
- Which providers' model-list APIs report limits and effort levels.
- No legal review has been done. The licence readings are the author's.

## 15. Sources

Read on 2026-12-19: models.dev README, `sync.md` and LICENSE; LiteLLM LICENSE, `model_cost_map` and
`keep_prices_up_to_date` documentation; OpenRouter terms (updated 2026-08-31) and models API reference. Parts of
the Models.dev and OpenRouter field lists were read as summaries, not verbatim text.

## 16. Owner revisions of 19 December 2026

| # | Revision | Where |
|---|---|---|
| 1 | Independent verification dimensions, authorization separate | 4.3 |
| 2 | Scope by account, organization, connection, route and harness version; no cross-account leakage | 4.2 |
| 3 | Rollback cannot resurrect expired, consumed, revoked or outdated account facts; stale needs revalidation | 4.1, 6.3, 7.2 |
| 4 | Immutable per-turn references; model switching inside a conversation | 7.3 |
| 5 | Conflicts between authoritative sources; pins cannot fabricate entitlement or qualification | 6.1, 6.2 |
| 6 | AI-assisted discovery funding configurable, each subject to explicit authorization | 8 |
