# Provider Capability Registry

Status: proposal, revision 1 (2026-12-19). Nothing here is approved or built. It authorizes no spending, no
credential use, no new network destination, no change to a session and no deployment.

## 1. Summary

Agent Connector would keep its own versioned registry of what providers offer: models, harnesses, sign-in
methods, plans, funding sources, credit and reserve programmes, reasoning efforts, prices, limits, restrictions
and deprecations. Outside catalogues (Models.dev, LiteLLM, OpenRouter) and provider documentation feed it, but
never own it.

Three things stay separate throughout:

- **Discovery** says a fact exists and where it was read.
- **Verification** says how far that fact has been confirmed for this account and this Connector.
- **Authorization** is the owner's decision, recorded elsewhere (billing rules, launcher settings, operation
  authorization). The registry holds no authorization and cannot produce one.

The registry is read-only information for the rest of the engine. No registry record, however well verified,
enables spending, a data destination, a permission or a change to a running session.

## 2. What exists today

| Piece | Where | What it knows |
|---|---|---|
| Quota readers | `src/agents/*-quota.ts`, `src/quotas.ts` | The signed-in account's plan, usage windows, balances per pool |
| Balance book | `src/balances.ts` | Pools of money per account and currency; "not reported" is never taken as zero |
| Billing rules | `src/billing.ts`, `src/billing-types.ts` | Four modes, paid sources `credits`, `overage`, `api` |
| Integration registry | `src/messaging/integration.ts` | Capabilities of each connected agent |
| Workbench agent list | `web/src/api.ts` (`AGENTS`) | Display names and per-agent options |

Model names are nearly absent from shared code (three files mention one), so there is little hardcoding to
undo. What is missing is one place that says what a plan includes, which model runs under which harness, and
how sure we are.

## 3. Concepts

Each is a first-class record kind with a stable id. Shared code refers to kinds and ids, never to a provider's
names.

| Kind | Examples of what it holds |
|---|---|
| Provider | Who bills and who serves; documentation roots |
| Model | Context and output limits, modalities, release, status, successor |
| Route | One model reached through one provider endpoint or harness: price, effort levels, limits, restrictions |
| Harness | An agent program (native CLI, agent SDK, hosted agent API): which sign-in methods and routes it accepts |
| Sign-in method | Subscription sign-in, API key, cloud identity; what each may fund |
| Plan | A subscription tier: its windows, included models, benefits |
| Funding source | Subscription allowance, overage, purchased credits, promotional credits, API billing |
| Benefit | Something a plan includes: monthly API credits, a model, a higher limit; with expiry and rollover rules |
| Reserve programme | A provider-held allowance drawn on after the main one, with its own rules |
| Restriction | "API key only for third-party products", region limits, retention requirements, branding rules |
| Eligibility | Whether this account has a plan, benefit or model; always account-specific |
| Deprecation | Announced date, retirement date, successor |

Purchased and promotional credits are separate funding sources because they differ in expiry, refund and what
they may pay for. Eligibility is never inferred from a plan record: a plan saying "includes X" is a claim about
the plan, and only an account read can say this account has X.

## 4. Record model

Every stored fact is an **observation**:

```
subject    kind + id                      (route: anthropic/claude-opus-5-5 via claude-agent-sdk)
field      one named field of that kind   (price.input)
value      typed value with unit
source     which source and its exact locator (URL, file path and commit, reader name)
fetchedAt  when it was read
evidence   content hash of what was read; for documents, the quoted text
level      announced | plan-eligible | account-verified | connector-verified
```

Observations are append-only. The **resolved view** that consumers read is computed from them by the rules in
section 6, and each resolved value keeps a pointer to the observations behind it.

### Verification levels

| Level | Meaning | Who can set it |
|---|---|---|
| Announced | A public source says so | Catalogue import, documentation watcher |
| Plan-eligible | A provider document ties it to a named plan | Documentation watcher, after owner review |
| Account-verified | A runtime or authenticated read saw it on this account | Quota readers, provider API discovery |
| Connector-verified | A qualification run in this repo passed with it | A recorded qualification result only |

Consumers state the lowest level they accept. Display may use Announced. Model selection needs
Account-verified. Billing and launchers need Connector-verified plus the owner's separate authorization.

## 5. Sources

| Source | Role | Licence and terms | Reliability notes |
|---|---|---|---|
| Runtime readers (existing) | Authority for account facts | Own data | Already paced and cached by `src/quotas.ts` |
| Provider model-list APIs | Authority for which models an account can call | Provider API terms | Needs a credential; phase 4 |
| Official documentation | Authority for plans, benefits, restrictions, prices | Read, quote briefly, link; never republished | Pages change shape; watcher handles that |
| Models.dev | Supplement: public model and route facts | MIT ("Copyright (c) 2025 models.dev") | Community pull requests plus a sync job "every six hours"; no accuracy guarantee |
| LiteLLM cost map | Cross-check: prices, deprecation dates, successors | MIT outside `litellm/enterprise/` | "we update it routinely"; one 6 MB file; each entry carries a `source` URL |
| OpenRouter models API | Cross-check for routes through OpenRouter only | Terms forbid tools that "scrape or copy any information on the Site or the Services" | See below |

**Models.dev.** Supplementary metadata source as directed. Its v2 format has per-route reasoning effort lists
and a `deprecated` status but no deprecation dates, credit programmes or harness facts. Fetch `api.json` (or the
v2 index with `If-None-Match`) at most daily. MIT allows keeping and shipping a copy with attribution.

**LiteLLM.** Worth using for route enrichment in two fields Models.dev lacks: `deprecation_date` with
`deprecation_source`, and `successor_model`. Also a second opinion on price. Fetch the raw file from GitHub at
most daily, keep only the fields used.

**OpenRouter.** Not recommended as a default source. Its terms prohibit copying information from the service by
automated means, and whether a documented API response falls under that is a legal reading I cannot settle. Its
prices describe OpenRouter's own hosting, not a first-party route. Recommendation: off by default, enabled only
if OpenRouter becomes a provider here, used only with the owner's own key, never bundled or redistributed. The
unauthenticated endpoint I tried returned no price field, so the price unit is unverified.

### Maintenance cost

Each source needs an adapter of roughly one file that maps its fields onto observations and declares which
fields it may speak to. Format changes fail the adapter's schema check and leave the last good data in place.
Expected upkeep is one small fix per source per format change; Models.dev is mid-migration from v1 to v2, so
the adapter should read v1 until v2 stops being called experimental.

## 6. Authority and conflicts

Authority is per field, declared in one table in the registry, not in adapters.

| Field group | Authoritative | May supplement | Never |
|---|---|---|---|
| Account plan, balances, windows, eligibility | Runtime readers, provider API | none | Any catalogue |
| Models callable by this account | Provider API | none | Any catalogue |
| Plans, benefits, credits, reserve rules, restrictions | Official documentation, owner-reviewed | none | Any catalogue |
| List price | Official documentation | Models.dev, LiteLLM | OpenRouter for first-party routes |
| Context and output limits, modalities, effort levels | Provider API where it reports them, else documentation | Models.dev, LiteLLM | |
| Deprecation and successor | Official documentation | LiteLLM | |
| Harness compatibility | Qualification results in this repo | Documentation | Any catalogue |

Resolution rules:

1. An authoritative observation wins over any supplement, whatever their ages.
2. With no authoritative observation, supplements that agree resolve at Announced. Supplements that disagree
   resolve to "disputed": the registry shows both values and consumers that need the field treat it as unknown.
3. A supplement that contradicts an authoritative value raises a pending item for review. It changes nothing.
4. The owner can pin a value. A pin is an observation with source "owner" and outranks everything except a
   newer account read of an account fact.
5. A field's freshness limit comes from the same table (prices 7 days, account facts as the readers already
   pace them). A stale value stays visible, marked stale, and drops one usable level for consumers that set a
   freshness requirement.

## 7. Refresh and change detection

- **Schedules.** Per source: off, manual only, or an interval. Defaults: catalogues daily, documentation daily,
  runtime readers as today. "Refresh this provider" and "Refresh all" in Settings. Event triggers: a sign-in
  change, an unknown model id appearing in usage, a provider error that names a model or plan, a deprecation
  date coming within 30 days.
- **Deterministic first.** Catalogues are compared field by field after normalising. Documents are fetched,
  reduced to text, split by heading, and hashed per section. An unchanged hash costs no model tokens.
- **AI-assisted interpretation.** Only changed sections go to a model. The page text is passed as data, the
  model has no tools, and it returns proposed observations, each with a verbatim quote and the section's URL.
  The engine checks every quote appears in the fetched text and discards any that does not. Results are pending
  items, never applied directly.
- **Funding the interpretation.** It runs on a subscription session by default and is opt-in. If no subscription
  session is available it waits; it does not fall back to an API key.
- **Change history.** Every refresh writes a snapshot id. Settings shows what changed between any two
  snapshots, who or what accepted each change, and offers rollback to an earlier snapshot.

## 8. Safety boundary

- The registry exposes read functions only. It has no call that changes a billing rule, a launcher, a
  credential, a permission or a session.
- **Automatic** acceptance is limited to informational fields from a source allowed to speak to them: display
  names, limits, list prices, effort lists, status.
- **Owner review** is required for anything in the plan, benefit, credit, reserve, restriction or eligibility
  groups, and for any new provider, route, harness or sign-in method.
- A reviewed registry change is still only information. Turning it into behaviour is a separate owner action in
  the place that already governs it: a billing rule, a launcher setting, a qualification run.
- Active sessions keep the resolved values they started with. A registry change applies to sessions started
  afterwards.
- Fetching is limited to a fixed list of hosts per source. Adding a host is a reviewed change, because a new
  host is a new data destination. Requests carry no account detail and no project detail.
- Fetched text is untrusted. It is never executed, never placed in an agent's instructions, and reaches a model
  only inside the interpretation step above.

## 9. Offline and failure behaviour

- The engine ships with a seed snapshot and works from it with the network off.
- A failed or malformed fetch keeps the last good snapshot and marks the source "last refresh failed".
- A source that disappears keeps its last observations, which age into stale. Fields where it was the only
  source become "unsupported by a current source" after their freshness limit; nothing is deleted.
- A snapshot that fails validation is never promoted. Rollback is promotion of an older snapshot id.
- A catalogue that suddenly drops many records (for example more than a fifth of a provider's models) is held
  as pending, not applied.

## 10. Settings interface

One expandable section, built from the shared components in `web/src/ui/`:

- A card per provider: freshness, last refresh result, counts by verification level, a refresh button.
- "Refresh all" and the schedule for each source.
- **New**: capabilities discovered since the owner last looked, each with its level and source.
- **Pending**: changes waiting for review, with the quote and link, accept or dismiss.
- **Disputed**: fields where sources disagree, both values shown.
- **History**: snapshots, a comparison between any two, rollback.

Wherever the workbench shows a registry value elsewhere, it shows the level in words ("announced, not checked
on your account") when it is below Account-verified.

## 11. Storage and interface

- SQLite tables through the existing migrations: `registry_observation`, `registry_snapshot`,
  `registry_pending`, `registry_source`. Schema name `capability-registry/1`.
- One module, `src/registry/`, with `resolve(kind, id, { minLevel, maxAge })`, `list(kind, filter)`,
  `history(subject)`. Source adapters register against an interface, the same pattern as `AgentIntegration`.
- Consumers: workbench display, model selection, billing (which paid sources a route can draw on), Team Mode
  (which roles a model may fill), API agent routes (proposed in pull request #202), future providers.

## 12. Phases

Each phase is separately reviewed and can be the last.

| Phase | Delivers | Network | Owner approval needed |
|---|---|---|---|
| 0 | This proposal agreed; field authority table fixed | none | Yes, architecture |
| 1 | Schema, store, snapshots, rollback, resolution rules, seed from existing quota readers | none | No further |
| 2 | Read-only Settings section; manual refresh of runtime readers | none | No further |
| 3 | Models.dev adapter; pending and disputed lists; history comparison | models.dev | Yes, new destination |
| 4 | LiteLLM adapter for deprecations and price cross-check | raw.githubusercontent.com | Yes, new destination |
| 5 | Provider model-list discovery with existing credentials | provider APIs | Yes, credential use |
| 6 | Documentation watcher with hash detection, then AI interpretation | provider doc hosts | Yes, destinations and token spend |
| 7 | Consumers adopt the registry one at a time: model selection, then billing, Team Mode, API routes | none | Billing change: yes |

Recommended stopping point for a first judgement: after phase 2, when the registry shows real account data and
nothing has left the computer.

## 13. Owner decisions

| # | Decision | Recommendation |
|---|---|---|
| 1 | Approve the registry as shared infrastructure | Approve phases 0 to 2 only |
| 2 | Models.dev as a supplementary source | Yes, daily, v1 API |
| 3 | LiteLLM as a cross-check | Yes, for deprecations and prices only |
| 4 | OpenRouter | Off unless it becomes a provider here |
| 5 | AI interpretation of documentation | Opt-in, subscription-funded, never automatic acceptance |
| 6 | Ship a seed snapshot containing Models.dev data | Yes with attribution; MIT permits it |
| 7 | Who implements | Billing adoption by the billing owner; the rest open |

## 14. Not verified

- Models.dev's sync schedule beyond the first part of its `sync.md`, which begins "TODO: delete".
- Whether `github.com/sst/models.dev` formally redirects to `anomalyco/models.dev`; the page served was the
  latter.
- The content of `litellm/enterprise/LICENSE`; it does not cover the root cost map by the main licence's wording.
- OpenRouter's price unit, its rate limits, and whether its terms permit keeping API responses.
- Which providers' model-list APIs report limits and effort levels.
- No legal review has been done. The licence readings above are mine.

## 15. Sources

Read on 2026-12-19: models.dev README, `sync.md` and LICENSE; LiteLLM LICENSE, `model_cost_map` and
`keep_prices_up_to_date` documentation; OpenRouter terms (updated 2026-08-31) and models API reference. Parts of
the Models.dev and OpenRouter field lists reached me as summaries, not verbatim text.
