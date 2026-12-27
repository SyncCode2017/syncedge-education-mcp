# Examples

Integrations that use the Actor behind this MCP server
([`syncedge_solutions/syllabus-resource-aggregator`](https://apify.com/syncedge_solutions/syllabus-resource-aggregator))
outside an MCP client.

| Example | What it shows | Needs |
| --- | --- | --- |
| [`rag_syllabus_builder.py`](rag_syllabus_builder.py) | Turn a syllabus run into retrieval documents (JSONL), search them, and answer questions over them with LangChain | Python 3.9+ and `APIFY_TOKEN`; `langchain-openai` only for `--ask` |
| [`n8n/weekly-syllabus-digest.json`](n8n/weekly-syllabus-digest.json) | n8n: a Monday schedule that builds a syllabus and posts one digest message to Slack or Discord | n8n + the `Apify token` Header Auth credential |
| [`n8n/syllabus-plan-api.json`](n8n/syllabus-plan-api.json) | n8n: a `POST /webhook/syllabus-plan` endpoint that answers with a compact JSON study plan | n8n + the `Apify token` Header Auth credential |
| [`n8n/README.md`](n8n/README.md) | Import steps, the credential, every Config field, cost and the 300 s `run-sync` limit | — |
| [`make/README.md`](make/README.md) | The same two scenarios, built module by module in Make.com | Make.com account |

## `rag_syllabus_builder.py` — syllabus → RAG index

1. Runs the Actor with your study goal (`--skill "Rust programming" --weeks 6 --hours-per-week 5`)
   and caps the charge with `maxTotalChargeUsd`.
2. Reads the run's `OUTPUT` record — the full syllabus JSON, including every resource and any
   YouTube transcript the run extracted.
3. Converts that record into retrieval documents: one for the study plan (the Actor's Markdown
   syllabus) and one per resource (title, platform, price, length, description, outline,
   transcript, tags, matched goals, URL).

```bash
export APIFY_TOKEN=...   # https://console.apify.com/settings/integrations

# live run -> 20 documents you can load into any vector store
python3 rag_syllabus_builder.py --skill "Rust programming" --weeks 6 --hours-per-week 5 \
    --platforms youtube,github,docs --max-results-per-platform 4 --out rust.jsonl

# no token, no network: score the bundled fixture
python3 rag_syllabus_builder.py --dry-run --search "ownership and borrowing"
python3 rag_syllabus_builder.py --dry-run --json | head -40

# answer a question over the documents (needs pip install langchain-openai + OPENAI_API_KEY)
python3 rag_syllabus_builder.py --from-jsonl rust.jsonl \
    --ask "Which resource covers the borrow checker, and what does it cost?"
```

### Modes

| Flags | What happens | Token needed |
| --- | --- | --- |
| `--skill "…"` (plus `--goals`, `--level`, `--weeks`, `--hours-per-week`, `--pricing`, `--platforms`, `--max-results-per-platform`, `--include-transcripts`, `--max-transcript-chars`, `--language`) | Starts an Actor run, waits for it, reads `OUTPUT`, builds the documents | yes |
| `--from-json <file>` | Indexes a saved `OUTPUT` record (grab it from the run's key-value store) | no |
| `--from-jsonl <file>` | Reuses documents written by an earlier `--out` | no |
| `--dry-run` | Indexes the bundled fixture in the script | no |
| `--search "…"` | Lexical search with an inverse-document-frequency weight per term — works offline, no embeddings | no |
| `--ask "…"` (`--vector-store memory\|faiss\|chroma`, `--persist-directory`) | LangChain retriever + chat model answer, with the sources it used | no, but needs `OPENAI_API_KEY` |

### What a document looks like

`--out` writes JSONL, one document per line, in LangChain's `Document` shape:

```json
{
  "page_content": "Rust Ownership and Borrowing Explained\n\nPlatform: youtube · kind: video · pricing: free\n\nBy: Rust Academy\n\nLength: 42 minutes\n\n…\n\nTranscript:\nWelcome. Every value in Rust has an owner…",
  "metadata": {
    "docType": "resource",
    "resourceId": "yt:rust-ownership",
    "title": "Rust Ownership and Borrowing Explained",
    "url": "https://www.youtube.com/watch?v=rust-ownership",
    "platform": "youtube",
    "kind": "video",
    "pricing": "free",
    "durationMinutes": 42,
    "relevanceScore": 0.94,
    "hasTranscript": true,
    "tags": "rust, ownership, borrowing, lifetimes",
    "matchedGoals": "Understand ownership and borrowing",
    "source": "syllabus-resource-aggregator"
  }
}
```

Only scalar metadata is emitted (tags and goals are comma-joined strings), so the same line
loads into FAISS, Chroma, pgvector or a plain dict index without a schema change. Loading the
JSONL into another stack is a one-liner, e.g. LlamaIndex:

```python
from llama_index.core import SimpleDirectoryReader, VectorStoreIndex

documents = SimpleDirectoryReader(input_files=["rust.jsonl"]).load_data()  # JSONL, one document per line
index = VectorStoreIndex.from_documents(documents)
print(index.as_query_engine().query("Which resource covers the borrow checker?"))
```

## n8n blueprints and Make.com recipes

Two importable n8n workflows and the matching Make.com recipes call the same Actor over the
plain Apify REST API — no MCP client, no Python.

| File | Trigger | What it does |
| --- | --- | --- |
| [`n8n/weekly-syllabus-digest.json`](n8n/weekly-syllabus-digest.json) | Schedule (Mondays 07:00) | Builds a syllabus from the **Config** node and posts one digest message to a Slack- or Discord-style webhook |
| [`n8n/syllabus-plan-api.json`](n8n/syllabus-plan-api.json) | Webhook (`POST /webhook/syllabus-plan`) | Answers with a compact JSON study plan for any `skill` a caller sends; no `skill` → HTTP 400 |

```bash
curl -s -X POST https://<your-n8n-host>/webhook/syllabus-plan \
  -H 'Content-Type: application/json' \
  -d '{"skill": "Rust programming", "timeframeWeeks": 6, "hoursPerWeek": 5}'
```

Both read the run's `OUTPUT` key-value record
(`POST /v2/acts/syncedge_solutions~syllabus-resource-aggregator/run-sync?outputRecordKey=OUTPUT`),
because that is where the week-by-week plan lives — the dataset is one item per resource.
Both cap the run with `maxTotalChargeUsd` and keep the token in a Header Auth credential named
`Apify token`, so nothing secret lives in the workflow JSON.

[`n8n/README.md`](n8n/README.md) covers import, the credential, every Config field and the
300-second `run-sync` limit; [`make/README.md`](make/README.md) rebuilds both scenarios module
by module in Make.com.

## Cost

Everything in this folder is billed through the Actor's pay-per-event pricing on your own
Apify account:

| Event | Price |
| --- | --- |
| Syllabus generated (a run that returns at least one resource) | **$0.04** |
| YouTube transcript extracted | **$0.01** per video |

`--max-charge-usd` (default `0.1`) is sent as `maxTotalChargeUsd`, so one run cannot cost
more than that. A run that finds no resources is free. `--from-json`, `--from-jsonl` and
`--search` never spend anything.

## Requirements

- Python 3.9+. The live path and every offline mode use the standard library only — no
  `apify-client`, no `requests`.
- `--ask` needs `pip install langchain-openai` (which pulls in `langchain-core`). Add
  `langchain-community faiss-cpu` for `--vector-store faiss` or `langchain-chroma` for
  `chroma`, and set `OPENAI_API_KEY`. Override the models with `EMBEDDING_MODEL` and
  `CHAT_MODEL`.

## Good to know

- **Transcripts are opt-in and billed.** `--no-include-transcripts` keeps the run at the flat
  $0.04; with transcripts the documents get much richer (the transcript becomes searchable
  text) at $0.01 per video.
- **`--search` is lexical, not semantic.** It weights every query term by how rare it is in
  the corpus, which makes it a good smoke test and a zero-dependency fallback. Use `--ask`
  when you want embeddings.
- **Nothing is stored for you.** Documents exist only where you point `--out`, and the run
  itself lives in your Apify account — the URL is printed so you can reopen it.
- **Titles, URLs and prices come from the sources the Actor scraped.** Re-check a price or a
  link before you rely on it, and treat course descriptions as the provider's words, not ours.

MIT © SyncEdge — see the repository [LICENSE](../LICENSE).
