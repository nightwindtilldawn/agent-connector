# Checkout reliability

**Two of three** problems are fixed, and the retry job is *in review*. The ~~old workaround~~ is gone; `src/jobs/retry.ts` now takes a lock. See [the report](https://example.com/report) or https://example.com/runs/42.

## What changed

1. Safari payment sheet
   - It stays open during a second card check
   - A failed check says why
     - in the sheet itself
     - and in the log
2. Refunds
   1. `0.01` to `0.99` are refunded exactly
   2. Totals still add up
3. Retry job

- [x] Tests for both paths
- [ ] The owner's approval

> The payment provider changes its sandbox on Monday.
> Nothing here depends on it.

### Results

| Check | Before | After | Change | Note |
|:--|--:|--:|--:|:--|
| Sheet closed early | 41 | 0 | −100% | `sheet.spec.ts`, Safari 18 and 17 |
| Refunds rounded | 212 | 0 | −100% | Amounts under 1.00 |
| Jobs run twice | 9 | 1 | −89% | The last one is **in review** |

```mermaid
flowchart LR
  A[Card needs a check] --> B{Second check?}
  B -->|yes| C[Keep the sheet open]
  B -->|no| D[Pay]
  C --> E{Passed?}
  E -->|yes| D
  E -->|no| F[Say why]
```

```chart
{
  "type": "bar",
  "title": "Failed payments per day",
  "data": {
    "labels": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
    "datasets": [
      { "label": "Before", "data": [38, 41, 35, 44, 52, 61, 48] },
      { "label": "After", "data": [12, 9, 11, 7, 6, 8, 5] }
    ]
  }
}
```

```ts
// One run for each deploy: the lock outlives the process that took it.
export async function retry(job: Job, limit = 3): Promise<Result> {
  const lock = await take(`retry:${job.id}`, { minutes: 10 });
  if (!lock) return { state: "skipped", why: "another run has it" };
  for (let attempt = 1; attempt <= limit; attempt++) {
    const answer = await job.run();
    if (answer.ok) return { state: "done", attempt };
  }
  throw new Error("The job failed " + limit + " times");
}
```

---

Next I'll ask for a review.[^1]

[^1]: By a session that wrote none of it.
