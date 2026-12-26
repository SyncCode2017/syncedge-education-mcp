# Examples

Integrations that use the Actor behind this MCP server
([`syncedge_solutions/syllabus-resource-aggregator`](https://apify.com/syncedge_solutions/syllabus-resource-aggregator))
outside an MCP client.

| Example | What it shows | Needs |
| --- | --- | --- |
| [`rag_syllabus_builder.py`](rag_syllabus_builder.py) | Turn a syllabus run into retrieval documents (JSONL), search them, and answer questions over them with LangChain | Python 3.9+ and `APIFY_TOKEN`; `langchain-openai` only for `--ask` |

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
loads into FAISS, Chroma, pgvector or a plain dict index without a schema change.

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
