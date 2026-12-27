# syncedge-education-mcp

An open-source **Model Context Protocol (MCP)** server that turns any learning goal into a ready-to-study
syllabus — real courses, YouTube videos **with timestamped transcripts**, PDF guides, GitHub repositories,
and official documentation — in one tool call.

It is a thin wrapper around the Apify Actor
[`syncedge_solutions~syllabus-resource-aggregator`](https://apify.com/syncedge_solutions/syllabus-resource-aggregator):
the Actor does the scraping and syllabus planning, this server exposes it to Claude Desktop, Cursor,
VS Code, or any other MCP client and formats the result so it fits comfortably in an LLM context window.

- **Ask for a study plan in plain language** — "Build me a 6-week beginner plan for Rust, 5 hours a week."
- **Get structure, not a link dump** — weekly themes, daily tasks with minutes, ranked resources.
- **Keep context small** — a compact Markdown report by default; transcript text is opt-in.

```bash
npx -y syncedge-education-mcp@latest    # npm: https://www.npmjs.com/package/syncedge-education-mcp
```

Also listed in the official MCP registry as
[`io.github.SyncCode2017/syncedge-education-mcp`](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.SyncCode2017/syncedge-education-mcp).

[![Syncedge Education Syllabus MCP server](https://mcprush.com/badge/syncedge-education-syllabus-mcp/card.svg)](https://mcprush.com/to/syncedge-education-syllabus-mcp?ref=badge)

[![mcprush](https://img.shields.io/endpoint?url=https%3A%2F%2Fmcprush.com%2Fbadge%2Fsyncedge-education-syllabus-mcp%2Fshields.json)](https://mcprush.com/to/syncedge-education-syllabus-mcp?ref=badge)

## For AI Agents

Add this to your agent's system prompt (or tool description) so it knows when to reach for the tool:

```text
You have the MCP tool "build_study_syllabus" from the server syncedge-education-mcp.
Call it whenever the user asks for a learning path, study plan, curriculum, "roadmap to learn X",
or a curated list of courses, videos, PDFs, and docs on a topic — do not answer those from memory.
Send: {"skill": "<topic>", "goals": ["<outcome>"], "level": "beginner|intermediate|advanced",
       "timeframeWeeks": <1-52>, "hoursPerWeek": <1-60>, "pricing": "free|paid|both"}.
Present syllabus.weeks[].days[].tasks[] as the plan, keep resource URLs intact, and never invent
titles or URLs — quote only what the tool returned.
If a call returns a runId without a plan, call get_syllabus_run with that runId until it finishes.
Each call costs about $0.04 plus $0.01 per extracted transcript; confirm with the user before
setting includeTranscriptText or maxResultsPerPlatform above 5.
```

A machine-readable summary of this repo is in [`llms.txt`](./llms.txt).

## Tools


| Tool                   | What it does                                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `build_study_syllabus` | Runs the Actor for a topic and returns the report: run metrics, weekly plan, resource list, warnings, Markdown syllabus |
| `get_syllabus_run`     | Reads or polls an existing run by `runId` — no extra charge, useful for long runs or re-reads                           |

### `build_study_syllabus` arguments

| Argument                  | Type                                                                    | Default       | Notes                                                  |
| ------------------------- | ----------------------------------------------------------------------- | ------------- | ------------------------------------------------------ |
| `skill` **(required)**    | string                                                                  | —             | Topic to learn, e.g. `"Rust programming"`              |
| `goals`                   | string[]                                                                | Actor default | Concrete outcomes that rank resources and title weeks  |
| `level`                   | `beginner` \| `intermediate` \| `advanced`                              | `beginner`    | Starting experience level                              |
| `timeframeWeeks`          | integer 1–52                                                            | `12`          | Weeks to spread the plan across                        |
| `hoursPerWeek`            | number 1–60                                                             | `12`          | Study hours available per week                         |
| `pricing`                 | `free` \| `paid` \| `both`                                              | `both`        | Only free/audit-friendly resources, only paid, or both |
| `platforms`               | array of `youtube`, `coursera`, `udemy`, `pdf`, `github`, `docs`, `web` | all seven     | Sources to search                                      |
| `seedUrls`                | string[] (max 25)                                                       | `[]`          | Extra public URLs to extract from directly             |
| `includeTranscripts`      | boolean                                                                 | `true`        | Downloads captions; **$0.01 per extracted transcript** |
| `maxTranscriptChars`      | integer 500–50000                                                       | `8000`        | Characters kept per transcript                         |
| `maxResultsPerPlatform`   | integer 1–15                                                            | `5`           | Resources kept per platform                            |
| `language`                | ISO code, e.g. `en`, `en-GB`                                            | `en`          | Search language and preferred caption track            |
| `useApifyProxy`           | boolean                                                                 | `false`       | Route scraping through Apify Proxy                     |
| `maxChargeUsd`            | number 0.1–10                                                           | `0.1`         | Pay-per-event cap for the run                          |
| `maxWaitMinutes`          | number 0.5–15                                                           | `8`           | How long the tool waits for the run to finish          |
| `includeMarkdown`         | boolean                                                                 | `true`        | Append the Actor's Markdown syllabus to the report     |
| `includeTranscriptText`   | boolean                                                                 | `false`       | Inline transcript text (keeps context small when off)  |
| `transcriptCharsPerVideo` | integer 200–8000                                                        | `1200`        | Characters of transcript text per video                |
| `maxResources`            | integer 1–100                                                           | `25`          | Resources listed in the report                         |

`get_syllabus_run` takes `runId` plus the last four report options.

## Quick start

You need an Apify account and an API token
([Apify Console → Settings → API & Integrations](https://console.apify.com/settings/integrations)).
A run costs roughly **$0.04** per syllabus plus **$0.01** per extracted YouTube transcript, and the
free Apify plan includes $5 of monthly usage.

### Option A — run it with npx (recommended)

Published on npm: [`syncedge-education-mcp`](https://www.npmjs.com/package/syncedge-education-mcp).
Add it to your MCP client with the configs below — `npx -y syncedge-education-mcp@latest` fetches
the package on demand, nothing to clone or build. Runs on Node 20+.

```bash
# try it by hand (Ctrl+C to stop; stdout is the MCP transport, logs go to stderr)
APIFY_TOKEN=apify_api_your_token npx -y syncedge-education-mcp@latest
```

<details>
<summary>Or run it from source</summary>

```bash
git clone https://github.com/SyncCode2017/syncedge-education-mcp.git
cd syncedge-education-mcp
npm install
npm run build
```

Then use `"command": "node"` with `"args": ["/absolute/path/to/syncedge-education-mcp/dist/index.js"]`
in place of the `npx` command shown below.

</details>

### Option B — use Apify's hosted MCP server (no install)

Apify hosts an MCP server that can expose this Actor directly:

```json
{
  "mcpServers": {
    "apify-syllabus": {
      "url": "https://mcp.apify.com?tools=syncedge_solutions/syllabus-resource-aggregator",
      "headers": {
        "Authorization": "Bearer <APIFY_TOKEN>"
      }
    }
  }
}
```

The tool is then called `syncedge_solutions--syllabus-resource-aggregator` and takes the Actor's own
input schema (see the [Actor page](https://apify.com/syncedge_solutions/syllabus-resource-aggregator)).
Option A gives you the compact report and the `get_syllabus_run` helper instead.

### Client configuration

**Claude Desktop** — `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS,
`%APPDATA%\Claude\claude_desktop_config.json` on Windows:

```json
{
  "mcpServers": {
    "syncedge-education": {
      "command": "npx",
      "args": ["-y", "syncedge-education-mcp@latest"],
      "env": {
        "APIFY_TOKEN": "apify_api_your_token"
      }
    }
  }
}
```

**Cursor** — `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (per project): same `mcpServers` block
as above.

**VS Code** — `.vscode/mcp.json` uses a `servers` key:

```json
{
  "servers": {
    "syncedge-education": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "syncedge-education-mcp@latest"],
      "env": { "APIFY_TOKEN": "apify_api_your_token" }
    }
  }
}
```

Restart the client, then ask something like:

> Build me a 6-week beginner study plan for Rust programming, 5 hours a week, focused on ownership and
> borrowing and on building a command-line tool. Free resources only.

## What the response looks like

`build_study_syllabus` returns a compact Markdown report, for example:

```text
# Study syllabus: Rust programming (1.0.0)

- Run: abc123 · SUCCEEDED · https://console.apify.com/actors/...?runs=abc123
- Plan: beginner · 6 weeks · 5 h/week · generated 2026-01-14T09:12:44.512Z
- Resources: 18 total, 4 with transcripts, 2 filtered out by pricing preference
- Pricing mix: free 14, freemium 3, paid 1
- Platform mix: youtube 5, coursera 3, udemy 3, pdf 2, github 2, docs 2, web 1
- Estimated study time: 33 h
- Run cost: $0.0800

## Learning goals

- Understand ownership and borrowing
- Build a command-line tool in Rust

## Study plan

Week 1 — Understand ownership and borrowing (5.2 h of target 5 h)
- Day 1 (Monday) Setup & Cargo — 120 min
  - [watch] Rust Programming Full Course for Beginners (75 min, youtube) https://www.youtube.com/watch?v=...
```

The report continues with the full week-by-week plan, a numbered resource list (URLs plus transcript
status), any per-platform warnings, and the Actor's Markdown syllabus. Set `includeMarkdown: false`
or `maxResources` to trim it further, and `includeTranscriptText: true` to inline caption text.

## Configuration

| Environment variable | Required | Purpose                                                                                     |
| -------------------- | -------- | ------------------------------------------------------------------------------------------- |
| `APIFY_TOKEN`        | yes      | Apify API token used to start runs and read their output                                    |
| `SYLLABUS_ACTOR_ID`  | no       | Override the Actor being called (default `syncedge_solutions~syllabus-resource-aggregator`) |

The server speaks MCP over **stdio** — logs go to stderr, stdout carries only protocol messages. It
never writes to your filesystem and stores nothing; every result lives in the Apify run it created.

## How it works

1. `build_study_syllabus` starts the Actor through the Apify REST API
   (`POST /v2/acts/{actorId}/runs?maxTotalChargeUsd=…`) with your input.
2. It blocks on `GET /v2/actor-runs/{runId}?waitForFinish=50` until the run succeeds, fails, or
   `maxWaitMinutes` elapses. If the wait budget runs out, you get the `runId` back and can call
   `get_syllabus_run` to pick the result up later.
3. It reads the `OUTPUT` record from the run's key-value store, then formats the compact report.
   Nothing from the dataset is fetched, so the response stays small.

## Cost

Pricing comes from the Apify Actor (pay-per-event):

| Event                        | Price                                            |
| ---------------------------- | ------------------------------------------------ |
| Syllabus generated           | $0.04 per run that returns at least one resource |
| YouTube transcript extracted | $0.01 per video                                  |
| Actor start                  | $0.00005                                         |

`maxChargeUsd` (default `0.1`) is passed to Apify as `maxTotalChargeUsd`, so a tool call can never
cost more than that. A run that finds no resources is free. The price list always lives on the
[Actor page](https://apify.com/syncedge_solutions/syllabus-resource-aggregator).

## Examples

Ready-to-run integrations that call the same Actor outside an MCP client.

| Example                                                                                | What it shows                                                                                                                                         |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`examples/rag_syllabus_builder.py`](examples/rag_syllabus_builder.py)                 | Turns a syllabus run into a RAG index: one JSONL document per resource plus one for the study plan, offline `--search`, and an `--ask` LangChain path |
| [`examples/n8n/weekly-syllabus-digest.json`](examples/n8n/weekly-syllabus-digest.json) | An n8n schedule that builds a syllabus every Monday and posts one digest message to Slack or Discord                                                  |
| [`examples/n8n/syllabus-plan-api.json`](examples/n8n/syllabus-plan-api.json)           | An n8n webhook that answers with a compact JSON study plan for any `skill`                                                                            |
| [`examples/n8n/README.md`](examples/n8n/README.md)                                     | Import steps, the `Apify token` Header Auth credential, every Config field, cost and limits                                                           |
| [`examples/make/README.md`](examples/make/README.md)                                   | The same two scenarios, built module by module in Make.com                                                                                            |
| [`examples/README.md`](examples/README.md)                                             | Flags, the document shape, the cost and the offline check                                                                                             |

```bash
# live run -> documents you can load into any vector store
python3 examples/rag_syllabus_builder.py --skill "Rust programming" --weeks 6 --hours-per-week 5 --out rust.jsonl

# no token, no network: score the bundled fixture
python3 examples/rag_syllabus_builder.py --dry-run --search "ownership and borrowing"
```

The n8n blueprints and the Make.com recipes read the run's `OUTPUT` record
(`run-sync?outputRecordKey=OUTPUT`), because that is where the week-by-week plan lives — the
dataset is one item per resource.

## Limitations

- YouTube transcripts depend on public captions; unavailable or disabled captions show up as
  warnings and are not charged.
- Coursera and Udemy can serve anti-bot pages to datacenter IPs — set `useApifyProxy: true` if you
  see blocked-request warnings.
- Source sites change their markup; per-platform problems are reported as warnings instead of failing
  the run.
- `maxResultsPerPlatform` is capped at 15, so large runs take longer (roughly 30–120 s in total).

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm run build       # emits dist/
npm test            # unit tests: Apify REST client + report formatter (mocked fetch)
npm run smoke       # spawns dist/index.js over stdio, lists tools, makes one failing-by-design call
```

`npm run smoke` needs `npm run build` first and uses a dummy token, so it validates the MCP wiring
without spending anything. For a live check, run the server with a real `APIFY_TOKEN` from an MCP
client and ask for a small syllabus (`platforms: ["youtube"]`, `maxResultsPerPlatform: 1`).

## License

MIT — see [LICENSE](./LICENSE).


