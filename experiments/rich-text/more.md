## Load and cost

```chart
{ "type": "line", "title": "Response time", "unit": " ms", "labels": ["00:00", "04:00", "08:00", "12:00", "16:00", "20:00", "24:00"],
  "series": [ { "name": "p50", "values": [82, 79, 120, 161, 149, 117, 90] }, { "name": "p95", "values": [210, 198, 340, null, 420, 310, 228] } ] }
```

```chart
{ "type": "pie", "title": "Where the time goes", "unit": " ms", "labels": ["Provider", "Database", "Rendering", "Other"], "series": [ { "name": "Time", "values": [96, 34, 21, 10] } ] }
```

```chart
{ "type": "bar", "horizontal": true, "stacked": true, "title": "Turns by session", "labels": ["Payment sheet and retry job", "Refund rounding", "Independent review"],
  "series": [ { "name": "Work", "values": [14, 9, 3] }, { "name": "Review", "values": [2, 3, 11] } ] }
```

```mermaid
sequenceDiagram
  participant O as Owner
  participant L as Leader
  participant W as Worker
  O->>L: Make checkout reliable
  L->>W: Fix the payment sheet
  W-->>L: Done, with a test
  Note over L,W: Reviewed by another session
  L-->>O: Ready for you
```

A diagram with a mistake, and a chart with two scales:

```mermaid
flowchart LR
  A[Start --> B
```

```chart
{ "type": "line", "labels": ["a", "b"], "series": [ { "name": "x", "values": [1, 2] , "yAxisID": "left"}, { "name": "y", "values": [900, 100], "yAxisID": "right" } ] }
```

HTML stays text: <b>not bold</b> <img src=x onerror=alert(1)>, a [script](javascript:alert(1)) isn't a link, [a file](../../web/src/markdown.tsx) says where it is, and ![a picture](https://example.com/pixel.png) isn't loaded.
