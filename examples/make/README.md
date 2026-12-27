# Make.com recipes

Make (formerly Integromat) has no prebuilt module for this Actor, but every scenario is built
from the same three building blocks: **Webhooks → Custom webhook**,
**HTTP → Make a request**, and **Tools → Set variable**. Below are two complete scenarios.

Both call the Apify REST API directly, and both read the run's **`OUTPUT` key-value record** —
that is where
[`syncedge_solutions/syllabus-resource-aggregator`](https://apify.com/syncedge_solutions/syllabus-resource-aggregator)
puts the week-by-week plan. The dataset holds one item per resource, so the dataset endpoint
would give you the resource list without the plan:

```
POST https://api.apify.com/v2/acts/syncedge_solutions~syllabus-resource-aggregator/run-sync?outputRecordKey=OUTPUT
```

The response body is that record — a single JSON object with `summary`, `syllabus.weeks[]`,
`resources[]`, `warnings[]` and `markdownSyllabus`, not a run wrapper.

## Keep the token out of the scenario

Create your token at
[Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations),
then pick one of these:

- **Header (recommended).** In every **HTTP → Make a request** module add a header
  `Authorization: Bearer <APIFY_TOKEN>`. Headers live in the module, so nothing shows up in
  a mapped URL.
- **Query parameter.** Add `?token=<APIFY_TOKEN>` to the URL. It works too, but the token
  then appears in Make's execution logs — prefer the header.

Never map the token into a field that is sent back to a caller (a Webhook response, a Slack
message, a log line).

## Scenario A — weekly syllabus digest on a schedule

| # | Module | Configuration |
| --- | --- | --- |
| 1 | **Scheduling → At regular intervals** | Every week, Monday 07:00. |
| 2 | **HTTP → Make a request** | URL `https://api.apify.com/v2/acts/syncedge_solutions~syllabus-resource-aggregator/run-sync?outputRecordKey=OUTPUT&maxTotalChargeUsd=0.5`, method `POST`, headers `Authorization: Bearer <APIFY_TOKEN>` and `Content-Type: application/json`, body type **JSON**, body:<br>`{"skill": "Rust programming", "goals": ["Understand ownership and borrowing", "Build a command-line tool in Rust"], "level": "beginner", "timeframeWeeks": 6, "hoursPerWeek": 5, "pricing": "free", "platforms": ["youtube", "github", "docs"], "includeTranscripts": true, "maxResultsPerPlatform": 4}`<br>Tick **Parse response**. Set the module's **Timeout** to `300` seconds. |
| 3 | **Tools → Set variable** (`headline`) | `Study syllabus: {{2.syllabus.title}} ({{2.syllabus.level}}, {{2.syllabus.timeframeWeeks}} weeks, {{2.syllabus.hoursPerWeek}} h/week)` — then a newline plus `- {{2.summary.totalResources}} resources ({{2.summary.withTranscripts}} with transcripts) - about {{round(2.summary.totalEstimatedMinutes / 60)}} h of study time` |
| 4 | **Flow control → Iterator** | Iterate `{{2.syllabus.weeks}}` — one bundle per week. |
| 5 | **Tools → Text aggregator** | Source: the iterator's bundle. Text:<br>`Week {{4.weekNumber}}: {{4.title}} - {{4.estimatedMinutes}} of {{4.targetMinutes}} min planned` + newline + `{{4.goalFocus}}`<br>Row separator: newline. |
| 6 | **Flow control → Iterator** | Iterate `{{2.resources}}` — one bundle per resource. |
| 7 | **Tools → Text aggregator** | Text:<br>`- {{6.title}} ({{6.platform}}, {{6.pricing}}, score {{6.relevanceScore}}) - {{6.url}}`<br>Row separator: newline. Keep the **Limit** at 8. |
| 8 | **Slack → Create a message** (or **Email**, **Discord**, **Telegram**, **Webhooks → Custom webhook**) | Message:<br>`{{3.headline}}` + newline + newline + `{{5.text}}` + newline + newline + `Top resources` + newline + `{{7.text}}` |

`{{2.syllabus.weeks[]}}` is empty when a run finds nothing; add a **Filter** between modules
2 and 3 (`{{2.syllabus.weeks[]}}` **Array operators: Exists**) so an empty Monday digest is not
sent.

Cost: `$0.04` for the syllabus plus `$0.01` per extracted YouTube transcript — with the body
above that is normally **$0.04–$0.08** per week, and `maxTotalChargeUsd=0.5` is a hard
ceiling per run. Set `"includeTranscripts": false` to hold it at the flat `$0.04`.

## Scenario B — on-demand study plan webhook

Answers any form, bot or agent that POSTs a topic with a compact JSON study plan.

| # | Module | Configuration |
| --- | --- | --- |
| 1 | **Webhooks → Custom webhook** | Create a webhook named `syllabus-plan`; Make gives you a URL. The body will be `{"skill": "Rust programming", "timeframeWeeks": 6, "hoursPerWeek": 5}`. |
| 2 | **HTTP → Make a request** | URL `https://api.apify.com/v2/acts/syncedge_solutions~syllabus-resource-aggregator/run-sync?outputRecordKey=OUTPUT&maxTotalChargeUsd=0.3`, method `POST`, headers `Authorization: Bearer <APIFY_TOKEN>` and `Content-Type: application/json`, body type **JSON**, body:<br>`{"skill": "{{1.body.skill}}", "goals": [], "level": "{{ifempty(1.body.level; "beginner")}}", "timeframeWeeks": {{ifempty(1.body.timeframeWeeks; 12)}}, "hoursPerWeek": {{ifempty(1.body.hoursPerWeek; 12)}}, "pricing": "{{ifempty(1.body.pricing; "both")}}", "platforms": ["youtube", "docs", "github"], "includeTranscripts": false, "maxResultsPerPlatform": 3}`<br>Tick **Parse response**. Set **Timeout** to `300` seconds. |
| 3 | **Tools → Set variable** (`weekLines`) | `{{join(map(2.syllabus.weeks; "weekNumber"); ", ")}}` if you only want the week numbers, or use module 4 for a readable list. |
| 4 | **Flow control → Iterator** | Iterate `{{2.syllabus.weeks}}`. |
| 5 | **Tools → Text aggregator** | Text:<br>`{"weekNumber": {{4.weekNumber}}, "title": "{{4.title}}", "estimatedMinutes": {{4.estimatedMinutes}}}`<br>Row separator: `,` (comma). |
| 6 | **Webhooks → Webhook response** | Status `200`, body type **JSON**, body:<br>`{"ok": true, "skill": "{{2.syllabus.title}}", "level": "{{2.syllabus.level}}", "timeframeWeeks": {{2.syllabus.timeframeWeeks}}, "hoursPerWeek": {{2.syllabus.hoursPerWeek}}, "summary": {"totalResources": {{2.summary.totalResources}}, "withTranscripts": {{2.summary.withTranscripts}}, "totalEstimatedMinutes": {{2.summary.totalEstimatedMinutes}}}, "weeks": [{{5.text}}], "source": "syncedge_solutions/syllabus-resource-aggregator"}` |

`includeTranscripts` stays `false` here on purpose: an open webhook should not be able to add
`$0.01`-per-video transcript charges on its own. Map `{{1.body.includeTranscripts}}` into the
body only if the caller is trusted. `maxTotalChargeUsd=0.3` caps the run.

To validate the request before spending anything, add a **Router** after module 1 with a
filter `{{1.body.skill}}` **Text operators: Exists**; on the other branch answer
`{"ok": false, "error": "INVALID_INPUT"}` with **Webhooks → Webhook response** (status `400`).

## When a run is slower than the HTTP module

`run-sync` holds the HTTP request open until the Actor finishes, and Make's HTTP module gives
up on slow responses (the cutoff depends on your plan and the module's **Timeout** setting).
A syllabus run normally takes 30–120 s, and Apify itself fails a `run-sync` request after
**300 seconds** with HTTP `408`. If a call times out, raise the module's timeout first, and
otherwise switch module 2 to the asynchronous pair:

1. `POST /v2/acts/syncedge_solutions~syllabus-resource-aggregator/runs` → returns
   `{"data": {"id": "…", "defaultKeyValueStoreId": "…", "status": "RUNNING"}}`.
2. `GET /v2/actor-runs/{{id}}?waitForFinish=60` in a small loop until `status` is `SUCCEEDED`
   (a **Sleep** module between tries keeps it gentle).
3. `GET /v2/key-value-stores/{{defaultKeyValueStoreId}}/records/OUTPUT` → the same syllabus
   record, fetched after the fact.

Reading the record by key is the async twin of `outputRecordKey=OUTPUT`; the dataset endpoint
(`/v2/datasets/{{defaultDatasetId}}/items`) gives you one item per resource instead.

## Disclaimer

Titles, URLs and prices are read from the sources the Actor scraped at run time and can
change after the run. Apify usage is billed pay-per-event to your own account at the prices on
each Actor's Store page.

