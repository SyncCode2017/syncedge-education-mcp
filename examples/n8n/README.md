# n8n blueprints

Two importable n8n workflows that call
[`syncedge_solutions/syllabus-resource-aggregator`](https://apify.com/syncedge_solutions/syllabus-resource-aggregator)
over the plain Apify REST API — no MCP client required.

| File | Trigger | What it does |
| --- | --- | --- |
| [`weekly-syllabus-digest.json`](weekly-syllabus-digest.json) | Schedule (Mondays 07:00) | Builds a syllabus for the topic in the **Config** node and posts one digest message — resource counts, a week-by-week preview, the top resources by relevance, warnings — to a Slack- or Discord-style webhook |
| [`syllabus-plan-api.json`](syllabus-plan-api.json) | Webhook (`POST /webhook/syllabus-plan`) | Answers with a compact JSON study plan (weeks + top resources) for any `skill` a caller sends; anything without a `skill` gets HTTP 400 |

Both read the run's **`OUTPUT` key-value record**, which is where the Actor puts the full
syllabus JSON. The dataset is one item per resource, so
`run-sync-get-dataset-items` would return the resource list without the week-by-week plan —
these blueprints call `POST /v2/acts/<actor>/run-sync?outputRecordKey=OUTPUT` instead, which
returns that record directly in the response body.

## 1. Import

n8n → **Workflows → ⋯ → Import from File…** (or paste the JSON into the canvas with
`Ctrl/Cmd + V`). The workflows import **inactive** so nothing runs until you turn it on.

## 2. Create the "Apify token" credential

Both blueprints use the generic **Header Auth** credential type, so the token never sits in
the workflow JSON:

1. n8n → **Credentials → Add credential → Header Auth**.
2. **Name:** `Apify token`.
3. **Header Name:** `Authorization`
4. **Header Value:** `Bearer <your APIFY_TOKEN>` — create one at
   [Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations).
5. Save, then open each workflow and pick that credential on the `Apify syllabus` HTTP Request
   node (the imported placeholder says "credential not found" until you do).

## 3. Configure

### `weekly-syllabus-digest.json`

Open the **Config** node and set:

| Field | Meaning |
| --- | --- |
| `actor` | `syncedge_solutions~syllabus-resource-aggregator`. Kept in the node so you can point the workflow at another SyncEdge Actor. |
| `skill` | The topic to build a syllabus for, e.g. `Rust programming`. Required by the Actor. |
| `goals` | One learning goal per line; blank lines are dropped. |
| `level` | `beginner` (default), `intermediate` or `advanced`. |
| `timeframeWeeks` | 1–52. Default `6` here. |
| `hoursPerWeek` | 1–60. Default `5` here. |
| `pricing` | `free`, `paid` or `both`. Default `free` here to keep a weekly digest to free resources. |
| `platforms` | Comma-separated subset of `youtube,coursera,udemy,pdf,github,docs,web`. |
| `includeTranscripts` | `true` adds YouTube transcripts to the resources (and to the run's charge). |
| `maxResultsPerPlatform` | 1–15. Default `4` here. |
| `maxChargeUsd` | Sent as `maxTotalChargeUsd`, a hard ceiling on the run's charge. Default `0.5`. |
| `notifyFormat` | `slack` (`{"text": …}`) or `discord` (`{"content": …}`). |
| `notifyWebhookUrl` | Your incoming webhook URL. The placeholder `https://hooks.slack.com/services/REPLACE/REPLACE/REPLACE` must be replaced before activating. |
| `maxWeeksInMessage` | How many weeks the message previews. Default `4`. |
| `maxResourcesInMessage` | How many resources the message lists. Default `8`. |

The **Has plan** filter drops the message when a run comes back without `syllabus.weeks`, so a
failed scrape does not post an empty Monday digest (the run itself is still visible in your
Apify console).

### `syllabus-plan-api.json`

Nothing to edit — the webhook path is `syllabus-plan`. Call it with:

```bash
curl -s -X POST https://<your-n8n-host>/webhook/syllabus-plan \
  -H 'Content-Type: application/json' \
  -d '{"skill": "Rust programming", "timeframeWeeks": 6, "hoursPerWeek": 5, "maxResources": 5}'
```

Body fields: `skill` (required) plus optional `goals` (array), `level`, `timeframeWeeks`,
`hoursPerWeek`, `pricing`, `platforms` (array), `maxResultsPerPlatform`, `language`,
`includeTranscripts`, `maxResources` (1–25, default 10) and `maxChargeUsd` (clamped to
`0.1`–`1`). The response is a single JSON object:

```json
{
  "ok": true,
  "skill": "Rust programming",
  "level": "beginner",
  "timeframeWeeks": 6,
  "hoursPerWeek": 5,
  "goals": ["Understand ownership and borrowing"],
  "summary": { "totalResources": 12, "withTranscripts": 0, "totalWeeks": 6, "totalEstimatedMinutes": 1820, "warningCount": 1 },
  "weeks": [
    {
      "weekNumber": 1,
      "title": "Foundations: ownership and the borrow checker",
      "goalFocus": "Understand ownership and borrowing",
      "estimatedMinutes": 300,
      "targetMinutes": 300,
      "resources": [{ "title": "The Rust Book — Chapter 4", "url": "https://doc.rust-lang.org/book/ch04-00-understanding-ownership.html", "platform": "docs", "pricing": "free", "hasTranscript": false }]
    }
  ],
  "resources": [{ "title": "The Rust Book — Chapter 4", "url": "https://…", "platform": "docs", "kind": "documentation", "pricing": "free", "durationMinutes": null, "relevanceScore": 0.94, "hasTranscript": false }],
  "warnings": [],
  "generatedAt": "2026-01-14T09:12:44.512Z",
  "source": "syncedge_solutions/syllabus-resource-aggregator"
}
```

A body without `skill` gets HTTP 400 and `{"ok": false, "error": "INVALID_INPUT"}`. If the
Actor run itself fails, the blueprint answers HTTP 200 with `{"ok": false, "error":
"ACTOR_FAILED", "message": …}` — the `Apify syllabus` node sets **Never Error**, so the code
node can turn an Apify error body into a structured reply instead of n8n returning a bare 500.

`includeTranscripts` is off in this blueprint unless the caller explicitly sends
`"includeTranscripts": true`: an open webhook should not be able to add $0.01-per-video
transcript charges on its own.

## 4. Cost and limits

- Pay-per-event on your own Apify account: **$0.04** per generated syllabus (a run that
  returns at least one resource) plus **$0.01** per extracted YouTube transcript. A run that
  finds no resources is free.
- A weekly digest with the shipped defaults (3 platforms, 4 results each, `free` pricing) usually
  lands around **$0.04–$0.08**, and `maxChargeUsd` (`0.5`) is a hard ceiling either way.
- Both blueprints call `run-sync`, which the Apify API answers within **300 seconds** and
  otherwise fails with HTTP **408**. A syllabus run normally takes 30–120 s; if you raise
  `timeframeWeeks` or `maxResultsPerPlatform` a lot, keep an eye on the n8n execution timeout and
  on the 300 s ceiling.
- Transcripts are the only per-item cost. Turn `includeTranscripts` off for the cheapest
  digests, on when you want the transcripts quoted in the message.

## 5. Nodes used

| Node | Type | Version |
| --- | --- | --- |
| Schedule Trigger | `n8n-nodes-base.scheduleTrigger` | 1.2 |
| Webhook | `n8n-nodes-base.webhook` | 2 |
| Set | `n8n-nodes-base.set` | 3.4 |
| HTTP Request | `n8n-nodes-base.httpRequest` | 4.2 |
| Filter | `n8n-nodes-base.filter` | 2.2 |
| If | `n8n-nodes-base.if` | 2.2 |
| Code | `n8n-nodes-base.code` | 2 |
| Respond to Webhook | `n8n-nodes-base.respondToWebhook` | 1.4 |

Everything else is plain JavaScript inside Code nodes, so the blueprints stay readable and
you can point them at any other SyncEdge Actor by changing the `acts/…` slug.

Titles, URLs and prices in a digest come from the sources the Actor scraped at run time —
re-check a price or a link before you rely on it.

