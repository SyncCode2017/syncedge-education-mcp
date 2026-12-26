#!/usr/bin/env python3
"""Turn a study syllabus into a RAG index you can question.

Runs `syncedge_solutions/syllabus-resource-aggregator` (the Actor behind this MCP
server), reads its `OUTPUT` record — the full syllabus JSON with courses, videos,
transcripts, PDFs, repos and docs — and converts it into retrieval documents:

* one document per resource: title, platform, price, length, description, outline
  and, when the run extracted it, the video transcript;
* one document for the plan itself: the Actor's Markdown syllabus with the weekly
  theme and goals.

The documents are plain JSONL, so nothing here needs an embedding provider. Add
`--ask "…"` to answer a question with LangChain + OpenAI over that index.

Requires Python 3.9+. The live path only needs the standard library plus
`APIFY_TOKEN`; `--ask` additionally needs `pip install langchain-openai` (plus
`langchain-community faiss-cpu` or `langchain-chroma` for `--vector-store`).

Quickstart
----------

    export APIFY_TOKEN=...   # https://console.apify.com/settings/integrations
    python rag_syllabus_builder.py --skill "Rust programming" --weeks 6 --hours-per-week 5 \
        --platforms youtube,github,docs --out rust.jsonl

No token, no network? Score the bundled fixture instead:

    python rag_syllabus_builder.py --dry-run --search "ownership and borrowing"
    python rag_syllabus_builder.py --dry-run --json | head -40

Cost: the Actor charges about **$0.04** per syllabus plus **$0.01** per extracted
YouTube transcript. `--max-charge-usd` (default 0.1) is passed to Apify as
`maxTotalChargeUsd`, so a run can never cost more than that.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Iterable, List, Optional, Sequence

API_BASE = "https://api.apify.com"
CONSOLE_BASE = "https://console.apify.com"

#: Actor behind the MCP server, in the REST path form (`owner~name`).
ACTOR_ID = "syncedge_solutions~syllabus-resource-aggregator"
ACTOR_SLUG = "syncedge_solutions/syllabus-resource-aggregator"
STORE_URL = "https://apify.com/syncedge_solutions/syllabus-resource-aggregator"

#: Pay-per-event prices, used for the cost line of every run summary.
SYLLABUS_PRICE_USD = 0.04
TRANSCRIPT_PRICE_USD = 0.01
DEFAULT_MAX_CHARGE_USD = 0.1

#: Apify blocks a run-status request for at most 60 s and returns after that.
MAX_WAIT_FOR_FINISH_SECS = 60
DEFAULT_WAIT_SECONDS = 480

#: Characters of transcript text kept inside one document.
DEFAULT_TRANSCRIPT_CHARS = 4000

SOURCE = "syllabus-resource-aggregator"
TERMINAL_STATUSES = frozenset({"SUCCEEDED", "FAILED", "ABORTED", "TIMED-OUT"})
DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small"
DEFAULT_CHAT_MODEL = "gpt-4o-mini"


class ApifyError(RuntimeError):
    """Raised when the Apify API answers with a non-2xx status."""

    def __init__(self, message: str, status: Optional[int] = None) -> None:
        super().__init__(message)
        self.status = status


class MissingTokenError(RuntimeError):
    """Raised when `APIFY_TOKEN` is missing and a live run is requested."""


def _token_from_env() -> str:
    token = os.environ.get("APIFY_TOKEN")
    if not token:
        raise MissingTokenError(
            "APIFY_TOKEN is not set. Create a token at "
            "https://console.apify.com/settings/integrations, or run with --dry-run."
        )
    return token


def _request_json(
    url: str,
    *,
    token: str,
    method: str = "GET",
    body: Optional[Dict[str, Any]] = None,
    timeout: int = 120,
) -> Dict[str, Any]:
    """One Apify API call using only the standard library."""
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            payload = response.read().decode("utf-8")
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")[:300]
        raise ApifyError(f"Apify API error {error.code}: {detail}", status=error.code) from error
    except urllib.error.URLError as error:
        raise ApifyError(f"Network error calling the Apify API: {error.reason}") from error
    if not payload:
        return {}
    try:
        parsed = json.loads(payload)
    except json.JSONDecodeError as error:
        raise ApifyError(f"Apify API returned a non-JSON body: {payload[:200]}") from error
    return parsed if isinstance(parsed, dict) else {}


def actor_input(
    skill: str,
    *,
    goals: Optional[Sequence[str]] = None,
    level: Optional[str] = None,
    timeframe_weeks: Optional[int] = None,
    hours_per_week: Optional[float] = None,
    pricing: Optional[str] = None,
    platforms: Optional[Sequence[str]] = None,
    include_transcripts: Optional[bool] = None,
    max_transcript_chars: Optional[int] = None,
    max_results_per_platform: Optional[int] = None,
    seed_urls: Optional[Sequence[str]] = None,
    language: Optional[str] = None,
) -> Dict[str, Any]:
    """Build the Actor input, dropping everything the caller left unset."""
    values: Dict[str, Any] = {
        "skill": skill,
        "goals": list(goals) if goals else None,
        "level": level,
        "timeframeWeeks": timeframe_weeks,
        "hoursPerWeek": hours_per_week,
        "pricing": pricing,
        "platforms": list(platforms) if platforms else None,
        "includeTranscripts": include_transcripts,
        "maxTranscriptChars": max_transcript_chars,
        "maxResultsPerPlatform": max_results_per_platform,
        "seedUrls": list(seed_urls) if seed_urls else None,
        "language": language,
    }
    return {key: value for key, value in values.items() if value is not None}


def start_run(token: str, run_input: Dict[str, Any], *, max_charge_usd: float = DEFAULT_MAX_CHARGE_USD) -> Dict[str, Any]:
    """Start the syllabus Actor, capping what the run may charge."""
    query = urllib.parse.urlencode({"maxTotalChargeUsd": f"{max_charge_usd:g}"})
    url = f"{API_BASE}/v2/acts/{ACTOR_ID}/runs?{query}"
    run = _request_json(url, token=token, method="POST", body=run_input).get("data")
    if not isinstance(run, dict):
        raise ApifyError("Apify API returned no run data when starting the Actor")
    return run


def get_run(token: str, run_id: str, *, wait_for_finish: int = MAX_WAIT_FOR_FINISH_SECS) -> Dict[str, Any]:
    """Read one run, optionally blocking server-side until it finishes."""
    url = f"{API_BASE}/v2/actor-runs/{run_id}"
    if wait_for_finish > 0:
        url = f"{url}?waitForFinish={min(MAX_WAIT_FOR_FINISH_SECS, int(wait_for_finish))}"
    run = _request_json(url, token=token, timeout=180).get("data")
    if not isinstance(run, dict):
        raise ApifyError(f"Apify API returned no run data for run {run_id}")
    return run


def wait_for_run(token: str, run_id: str, *, max_wait_seconds: int = DEFAULT_WAIT_SECONDS) -> Dict[str, Any]:
    """Poll until the run reaches a terminal status or the wait budget runs out."""
    deadline = time.monotonic() + max_wait_seconds
    run = get_run(token, run_id)
    while str(run.get("status", "")).upper() not in TERMINAL_STATUSES and time.monotonic() < deadline:
        run = get_run(token, run_id)
    return run


def get_output_record(token: str, store_id: str) -> Dict[str, Any]:
    """Read the run's `OUTPUT` record — the full syllabus JSON."""
    url = f"{API_BASE}/v2/key-value-stores/{store_id}/records/OUTPUT"
    return _request_json(url, token=token)


def run_syllabus(
    run_input: Dict[str, Any],
    *,
    token: Optional[str] = None,
    max_charge_usd: float = DEFAULT_MAX_CHARGE_USD,
    wait_seconds: int = DEFAULT_WAIT_SECONDS,
) -> Dict[str, Any]:
    """Run the Actor to completion and return `{"run": …, "output": …}`."""
    token = token or _token_from_env()
    run = start_run(token, run_input, max_charge_usd=max_charge_usd)
    if str(run.get("status", "")).upper() not in TERMINAL_STATUSES:
        run = wait_for_run(token, str(run.get("id")), max_wait_seconds=wait_seconds)
    status = str(run.get("status", "")).upper()
    if status != "SUCCEEDED":
        run_id = run.get("id")
        raise ApifyError(
            f"{ACTOR_SLUG} finished with status {status} (run {run_id}). "
            f"Details: {CONSOLE_BASE}/actors/{ACTOR_ID}?runs={run_id}"
        )
    store_id = str(run.get("defaultKeyValueStoreId") or "")
    output = get_output_record(token, store_id) if store_id else {}
    return {"run": run, "output": output}


def _squash(text: str) -> str:
    """Collapse whitespace so a snippet stays on one line."""
    return re.sub(r"\s+", " ", text or "").strip()


def resource_text(resource: Dict[str, Any], *, transcript_chars: int = DEFAULT_TRANSCRIPT_CHARS) -> str:
    """Everything a retriever may want to match about one resource, as one block."""
    parts: List[str] = [str(resource.get("title") or "")]
    parts.append(
        "Platform: {platform} · kind: {kind} · pricing: {pricing}".format(
            platform=resource.get("platform") or "unknown",
            kind=resource.get("kind") or "resource",
            pricing=resource.get("pricing") or "unknown",
        )
    )
    if resource.get("authorOrChannel"):
        parts.append(f"By: {resource['authorOrChannel']}")
    if isinstance(resource.get("durationMinutes"), (int, float)):
        parts.append(f"Length: {resource['durationMinutes']:g} minutes")
    if resource.get("description"):
        parts.append(str(resource["description"]))

    outline = [item for item in resource.get("outline") or [] if isinstance(item, dict)]
    if outline:
        lines = []
        for item in outline:
            stamp = f"{item['timestamp']} " if item.get("timestamp") else ""
            lines.append(f"- {stamp}{item.get('title') or ''}".rstrip())
        parts.append("Outline:\n" + "\n".join(lines))

    transcript = (resource.get("transcript") or {}).get("fullText")
    if isinstance(transcript, str) and transcript.strip():
        parts.append("Transcript:\n" + _squash(transcript)[:transcript_chars])

    tags = [str(tag) for tag in resource.get("tags") or []]
    if tags:
        parts.append("Tags: " + ", ".join(tags))
    goals = [str(goal) for goal in resource.get("matchedGoals") or []]
    if goals:
        parts.append("Matches goals: " + "; ".join(goals))
    if resource.get("url"):
        parts.append(f"URL: {resource['url']}")
    return "\n\n".join(part for part in parts if part)


def documents_from_output(
    output: Dict[str, Any],
    *,
    transcript_chars: int = DEFAULT_TRANSCRIPT_CHARS,
) -> List[Dict[str, Any]]:
    """Syllabus `OUTPUT` record → retrieval documents.

    Pure: no I/O, no network. The shape is LangChain's `Document` as a plain dict
    (`page_content` + `metadata`), so the same list can be written to JSONL, turned
    into `langchain_core.documents.Document` objects, or scored lexically offline.
    """
    documents: List[Dict[str, Any]] = []
    syllabus = output.get("syllabus") or {}
    query = output.get("query") or {}
    markdown = output.get("markdownSyllabus") or ""

    goals = [str(goal) for goal in syllabus.get("goals") or []]
    plan_parts = [
        f"Study plan: {syllabus.get('title') or query.get('skill') or 'syllabus'}",
        "Level: {level} · {weeks} weeks · {hours} hours per week".format(
            level=syllabus.get("level") or "unspecified",
            weeks=syllabus.get("timeframeWeeks") or "?",
            hours=syllabus.get("hoursPerWeek") or "?",
        ),
    ]
    if goals:
        plan_parts.append("Goals: " + "; ".join(goals))
    if markdown:
        plan_parts.append(str(markdown))

    documents.append(
        {
            "page_content": "\n\n".join(part for part in plan_parts if part),
            "metadata": {
                "docType": "syllabus",
                "title": syllabus.get("title") or query.get("skill") or "Study syllabus",
                "url": STORE_URL,
                "platform": "syllabus",
                "kind": "study-plan",
                "level": syllabus.get("level"),
                "timeframeWeeks": syllabus.get("timeframeWeeks"),
                "hoursPerWeek": syllabus.get("hoursPerWeek"),
                "generatedAt": output.get("generatedAt"),
                "source": SOURCE,
            },
        }
    )

    for resource in output.get("resources") or []:
        if not isinstance(resource, dict):
            continue
        text = resource_text(resource, transcript_chars=transcript_chars)
        if not text.strip():
            continue
        transcript = resource.get("transcript") or {}
        documents.append(
            {
                "page_content": text,
                "metadata": {
                    "docType": "resource",
                    "resourceId": resource.get("id"),
                    "title": resource.get("title"),
                    "url": resource.get("url"),
                    "platform": resource.get("platform"),
                    "kind": resource.get("kind"),
                    "pricing": resource.get("pricing"),
                    "durationMinutes": resource.get("durationMinutes"),
                    "relevanceScore": resource.get("relevanceScore"),
                    "hasTranscript": bool(transcript.get("fullText")),
                    "tags": ", ".join(str(tag) for tag in resource.get("tags") or []),
                    "matchedGoals": ", ".join(str(goal) for goal in resource.get("matchedGoals") or []),
                    "source": SOURCE,
                },
            }
        )
    return documents


def to_jsonl(documents: Iterable[Dict[str, Any]]) -> str:
    """One document per line — the format every vector store and `--from-jsonl` reads."""
    return "".join(json.dumps(document, ensure_ascii=False) + "\n" for document in documents)


def write_jsonl(documents: Sequence[Dict[str, Any]], path: str) -> int:
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(to_jsonl(documents))
    return len(documents)


def load_jsonl(path: str) -> List[Dict[str, Any]]:
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


_TOKEN_RE = re.compile(r"[a-z0-9]{3,}")


def _terms(text: str) -> List[str]:
    return _TOKEN_RE.findall(text.lower())


def snippet(text: str, limit: int = 220) -> str:
    squashed = _squash(text)
    return squashed if len(squashed) <= limit else f"{squashed[: limit - 1]}…"


def search_documents(
    documents: Sequence[Dict[str, Any]],
    query: str,
    *,
    limit: int = 5,
) -> List[Dict[str, Any]]:
    """Lexical search, weighting every term by how rare it is in the corpus.

    Deterministic and dependency-free, so `--search` answers offline without an
    embedding provider. Returns scored hits, best first.
    """
    wanted = sorted(set(_terms(query)))
    if not wanted or not documents:
        return []

    lowered = [str(document.get("page_content") or "").lower() for document in documents]
    document_frequency = {term: sum(1 for text in lowered if term in text) for term in wanted}

    scored: List[Any] = []
    for index, text in enumerate(lowered):
        score = 0.0
        for term in wanted:
            hits = text.count(term)
            if hits == 0:
                continue
            # Rarer terms weigh more; repeated hits help, but with a ceiling.
            score += (1.0 + math.log((len(lowered) + 1) / (document_frequency[term] + 1))) * min(hits, 5)
        if score > 0:
            scored.append((score, index))

    scored.sort(key=lambda pair: (-pair[0], pair[1]))
    hits: List[Dict[str, Any]] = []
    for score, index in scored[:limit]:
        document = documents[index]
        metadata = document.get("metadata") or {}
        hits.append(
            {
                "score": round(score, 3),
                "docType": metadata.get("docType"),
                "title": metadata.get("title"),
                "url": metadata.get("url"),
                "platform": metadata.get("platform"),
                "snippet": snippet(str(document.get("page_content") or "")),
            }
        )
    return hits


class MissingDependencyError(RuntimeError):
    """Raised when an optional LangChain package is not installed."""


def build_langchain_documents(documents: Sequence[Dict[str, Any]]) -> List[Any]:
    """The plain dicts → `langchain_core.documents.Document` objects."""
    try:
        from langchain_core.documents import Document
    except ImportError as error:  # pragma: no cover - depends on the environment
        raise MissingDependencyError("pip install langchain-core langchain-openai to index the documents") from error

    return [
        Document(page_content=str(document.get("page_content") or ""), metadata=dict(document.get("metadata") or {}))
        for document in documents
    ]


def build_retriever(
    documents: Sequence[Dict[str, Any]],
    *,
    store: str = "memory",
    persist_directory: Optional[str] = None,
    embedding_model: Optional[str] = None,
    k: int = 4,
) -> Any:
    """Build a LangChain retriever over the syllabus documents.

    `store` picks the vector store: `memory` (in-process, nothing to install beyond
    `langchain-openai`), `faiss` or `chroma` (both from `langchain-community`, with
    `faiss-cpu` / `chromadb` installed). Embeddings come from OpenAI, so
    `OPENAI_API_KEY` must be set.
    """
    docs = build_langchain_documents(documents)
    if not docs:
        raise ValueError("there are no documents to index")
    try:
        from langchain_openai import OpenAIEmbeddings
    except ImportError as error:  # pragma: no cover - depends on the environment
        raise MissingDependencyError("pip install langchain-openai to embed the documents") from error

    embeddings = OpenAIEmbeddings(
        model=embedding_model or os.environ.get("EMBEDDING_MODEL", DEFAULT_EMBEDDING_MODEL)
    )

    if store == "memory":
        from langchain_core.vectorstores import InMemoryVectorStore

        vector_store = InMemoryVectorStore.from_documents(docs, embeddings)
    elif store == "faiss":
        from langchain_community.vectorstores import FAISS

        vector_store = FAISS.from_documents(docs, embeddings)
        if persist_directory:
            vector_store.save_local(persist_directory)
    elif store == "chroma":
        from langchain_community.vectorstores import Chroma

        vector_store = Chroma.from_documents(docs, embeddings, persist_directory=persist_directory)
    else:
        raise ValueError(f"unknown vector store: {store}")

    return vector_store.as_retriever(search_kwargs={"k": k})


def answer_question(retriever: Any, question: str, *, model: Optional[str] = None) -> Dict[str, Any]:
    """Answer a question from the retrieved passages, with the sources it used."""
    try:
        from langchain_core.output_parsers import StrOutputParser
        from langchain_core.prompts import ChatPromptTemplate
        from langchain_openai import ChatOpenAI
    except ImportError as error:  # pragma: no cover - depends on the environment
        raise MissingDependencyError("pip install langchain-core langchain-openai to use --ask") from error

    prompt = ChatPromptTemplate.from_messages(
        [
            (
                "system",
                "You answer questions about a study syllabus. Use only the context passages. "
                "Name the resources you relied on and keep their URLs intact. If the context does "
                "not answer the question, say so — never invent courses, URLs or prices.",
            ),
            ("human", "Context:\n{context}\n\nQuestion: {question}"),
        ]
    )
    llm = ChatOpenAI(model=model or os.environ.get("CHAT_MODEL", DEFAULT_CHAT_MODEL), temperature=0)
    chain = prompt | llm | StrOutputParser()

    passages = retriever.invoke(question)
    context = "\n\n".join(
        f"[{index + 1}] {passage.page_content}"
        + (f"\nURL: {passage.metadata.get('url')}" if passage.metadata.get("url") else "")
        for index, passage in enumerate(passages)
    )
    answer = chain.invoke({"context": context, "question": question})
    sources = [
        {
            "title": passage.metadata.get("title"),
            "url": passage.metadata.get("url"),
            "platform": passage.metadata.get("platform"),
        }
        for passage in passages
    ]
    return {"answer": answer, "sources": sources}


#: The Actor's `OUTPUT` record, trimmed, for `--dry-run` — no token, no network.
FIXTURE_OUTPUT: Dict[str, Any] = {
    "schemaVersion": "1.0.0",
    "generatedAt": "2026-01-14T09:12:44.512Z",
    "executionMs": 48210,
    "query": {
        "skill": "Rust programming",
        "level": "beginner",
        "timeframeWeeks": 6,
        "hoursPerWeek": 5,
        "pricing": "free",
    },
    "summary": {
        "totalResources": 3,
        "filteredOutByPricing": 2,
        "withTranscripts": 1,
        "byPlatform": {"youtube": 1, "github": 1, "pdf": 1},
        "byPricing": {"free": 3},
        "totalEstimatedMinutes": 640,
        "totalWeeks": 6,
        "warningCount": 0,
    },
    "syllabus": {
        "title": "Rust programming for beginners",
        "level": "beginner",
        "timeframeWeeks": 6,
        "hoursPerWeek": 5,
        "goals": ["Understand ownership and borrowing", "Build a command-line tool in Rust"],
        "weeks": [
            {
                "weekNumber": 1,
                "title": "Ownership and borrowing",
                "goalFocus": "Understand ownership and borrowing",
                "targetMinutes": 300,
                "estimatedMinutes": 312,
                "resources": [
                    {
                        "id": "yt:rust-ownership",
                        "title": "Rust Ownership and Borrowing Explained",
                        "url": "https://www.youtube.com/watch?v=rust-ownership",
                        "platform": "youtube",
                        "kind": "video",
                        "pricing": "free",
                        "durationMinutes": 42,
                        "hasTranscript": True,
                    }
                ],
                "days": [
                    {
                        "dayNumber": 1,
                        "weekdayLabel": "Monday",
                        "title": "Moves, borrows and lifetimes",
                        "totalMinutes": 90,
                        "tasks": [
                            {
                                "title": "Watch: Rust Ownership and Borrowing Explained",
                                "kind": "watch",
                                "estMinutes": 42,
                                "resourceId": "yt:rust-ownership",
                                "url": "https://www.youtube.com/watch?v=rust-ownership",
                                "platform": "youtube",
                                "pricing": "free",
                            }
                        ],
                    }
                ],
            },
            {
                "weekNumber": 6,
                "title": "Ship a command-line tool",
                "goalFocus": "Build a command-line tool in Rust",
                "targetMinutes": 300,
                "estimatedMinutes": 300,
                "resources": [
                    {
                        "id": "gh:rust-lang/rustlings",
                        "title": "rust-lang/rustlings",
                        "url": "https://github.com/rust-lang/rustlings",
                        "platform": "github",
                        "kind": "repository",
                        "pricing": "free",
                        "durationMinutes": None,
                        "hasTranscript": False,
                    }
                ],
                "days": [],
            },
        ],
    },
    "resources": [
        {
            "id": "yt:rust-ownership",
            "title": "Rust Ownership and Borrowing Explained",
            "url": "https://www.youtube.com/watch?v=rust-ownership",
            "canonicalUrl": "https://www.youtube.com/watch?v=rust-ownership",
            "platform": "youtube",
            "kind": "video",
            "pricing": "free",
            "authorOrChannel": "Rust Academy",
            "description": (
                "A walkthrough of ownership, moves, borrowing and lifetimes with small "
                "compilable examples, ending with the borrow checker's rules of thumb."
            ),
            "durationMinutes": 42,
            "rating": 4.8,
            "reviewCount": 1200,
            "language": "en",
            "outline": [
                {"title": "Stack, heap and moves", "timestamp": "00:00"},
                {"title": "Shared and mutable borrows", "timestamp": "12:30"},
                {"title": "Lifetimes in practice", "timestamp": "27:05"},
            ],
            "transcript": {
                "status": "ok",
                "language": "en",
                "isAutoGenerated": True,
                "segmentCount": 42,
                "fullText": (
                    "Welcome. Every value in Rust has an owner, and there is only one owner at a "
                    "time. When the owner goes out of scope the value is dropped. Passing a String "
                    "to a function moves it, so the caller can no longer use it. Borrowing avoids "
                    "the move: you can have many shared references or one mutable reference, but "
                    "never both at once. Lifetimes describe how long those references stay valid, "
                    "and the borrow checker verifies them at compile time."
                ),
            },
            "tags": ["rust", "ownership", "borrowing", "lifetimes"],
            "matchedGoals": ["Understand ownership and borrowing"],
            "relevanceScore": 0.94,
            "source": "search",
            "extractedAt": "2026-01-14T09:11:02.000Z",
        },
        {
            "id": "gh:rust-lang/rustlings",
            "title": "rust-lang/rustlings",
            "url": "https://github.com/rust-lang/rustlings",
            "canonicalUrl": "https://github.com/rust-lang/rustlings",
            "platform": "github",
            "kind": "repository",
            "pricing": "free",
            "authorOrChannel": "rust-lang",
            "description": (
                "Small exercises to get you used to reading and writing Rust code, covering "
                "variables, ownership, structs, enums, error handling and generics."
            ),
            "durationMinutes": None,
            "stars": 54000,
            "outline": [],
            "tags": ["rust", "exercises", "practice"],
            "matchedGoals": ["Build a command-line tool in Rust"],
            "relevanceScore": 0.88,
            "source": "search",
            "extractedAt": "2026-01-14T09:11:10.000Z",
        },
        {
            "id": "pdf:the-rust-programming-language",
            "title": "The Rust Programming Language",
            "url": "https://doc.rust-lang.org/book/",
            "canonicalUrl": "https://doc.rust-lang.org/book/",
            "platform": "pdf",
            "kind": "pdf",
            "pricing": "free",
            "authorOrChannel": "Steve Klabnik and Carol Nichols",
            "description": (
                "The official book: ownership, structs, enums, error handling, generics, traits, "
                "lifetimes and a closing project that builds a command line program."
            ),
            "durationMinutes": 420,
            "outline": [
                {"title": "Chapter 4 - Understanding Ownership"},
                {"title": "Chapter 12 - An I/O Project: Building a Command Line Program"},
            ],
            "excerpt": (
                "Ownership is Rust's most unique feature and enables memory safety guarantees "
                "without a garbage collector."
            ),
            "tags": ["rust", "book", "ownership"],
            "matchedGoals": [
                "Understand ownership and borrowing",
                "Build a command-line tool in Rust",
            ],
            "relevanceScore": 0.91,
            "source": "search",
            "extractedAt": "2026-01-14T09:11:20.000Z",
        },
    ],
    "warnings": [],
    "markdownSyllabus": (
        "# Rust programming for beginners\n\n"
        "## Week 1 - Ownership and borrowing\n\n"
        "- Day 1 (Monday): watch Rust Ownership and Borrowing Explained (42 min)\n"
        "- Day 2 (Tuesday): rustlings exercises 01-04 (60 min)\n\n"
        "## Week 6 - Ship a command-line tool\n\n"
        "- Read chapter 12 of The Rust Programming Language (90 min)\n"
        "- Finish rustlings and build the CLI project (210 min)\n"
    ),
}


def dry_run_documents(*, transcript_chars: int = DEFAULT_TRANSCRIPT_CHARS) -> List[Dict[str, Any]]:
    """Documents for the bundled fixture — no run, no token, no network."""
    return documents_from_output(FIXTURE_OUTPUT, transcript_chars=transcript_chars)


def _csv(value: Optional[str]) -> Optional[List[str]]:
    """`"youtube,github"` → `["youtube", "github"]`."""
    if not value:
        return None
    items = [item.strip() for item in value.split(",") if item.strip()]
    return items or None


def run_input_from_args(args: argparse.Namespace) -> Dict[str, Any]:
    """The Actor input described by the CLI flags (unset flags stay out of it)."""
    return actor_input(
        args.skill,
        goals=_csv(args.goals),
        level=args.level,
        timeframe_weeks=args.weeks,
        hours_per_week=args.hours_per_week,
        pricing=args.pricing,
        platforms=_csv(args.platforms),
        include_transcripts=args.include_transcripts,
        max_transcript_chars=args.max_transcript_chars,
        max_results_per_platform=args.max_results_per_platform,
        language=args.language,
    )


def collect_documents(args: argparse.Namespace) -> Dict[str, Any]:
    """Documents from a live run, a saved `OUTPUT` record, saved JSONL or the fixture."""
    if args.from_jsonl:
        return {"documents": load_jsonl(args.from_jsonl), "run": None}
    if args.dry_run:
        return {"documents": dry_run_documents(), "run": None}
    if args.from_json:
        with open(args.from_json, encoding="utf-8") as handle:
            output = json.load(handle)
        return {"documents": documents_from_output(output), "run": None}
    if not args.skill:
        raise ValueError('pass --skill "<topic>", or --from-json / --from-jsonl / --dry-run')
    result = run_syllabus(
        run_input_from_args(args),
        max_charge_usd=args.max_charge_usd,
        wait_seconds=int(args.wait_minutes * 60),
    )
    return {"documents": documents_from_output(result["output"]), "run": result["run"]}


def run_report(run: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The few run fields worth printing, including what the run cost."""
    if not run:
        return None
    run_id = run.get("id")
    usage = run.get("usageTotalUsd")
    return {
        "id": run_id,
        "status": run.get("status"),
        "usageTotalUsd": usage if isinstance(usage, (int, float)) else None,
        "consoleUrl": f"{CONSOLE_BASE}/actors/{ACTOR_ID}?runs={run_id}",
    }


def count_by_doc_type(documents: Sequence[Dict[str, Any]]) -> Dict[str, int]:
    counts: Dict[str, int] = {}
    for document in documents:
        doc_type = str((document.get("metadata") or {}).get("docType") or "unknown")
        counts[doc_type] = counts.get(doc_type, 0) + 1
    return counts


def format_report(report: Dict[str, Any]) -> str:
    """Human summary of a run: counts, cost, search hits and any answer."""
    by_type = report.get("byDocType") or {}
    counts_text = ", ".join(f"{key} {value}" for key, value in sorted(by_type.items())) or "none"
    lines = [f"Documents: {report['documentCount']} ({counts_text})"]

    run = report.get("run")
    if run:
        usage = run.get("usageTotalUsd")
        cost = f"${usage:.4f}" if isinstance(usage, (int, float)) else "see the run page"
        lines.append(f"Run: {run['id']} · {run['status']} · {cost} · {run['consoleUrl']}")
    if report.get("out"):
        lines.append(f"Wrote {report['documentCount']} document(s) to {report['out']}")

    search = report.get("search")
    if search:
        hits = search["hits"]
        lines.append(f'Search "{search["query"]}" -> {len(hits)} hit(s)')
        for index, hit in enumerate(hits, start=1):
            where = f" {hit['url']}" if hit.get("url") else ""
            lines.append(f"  {index}. [{hit['score']}] {hit['title']} ({hit['platform']}){where}")
            lines.append(f"     {hit['snippet']}")

    answer = report.get("answer")
    if answer:
        lines.append("Answer:")
        lines.append(str(answer["answer"]))
        lines.append("Sources:")
        for source in answer["sources"]:
            lines.append(f"  - {source['title']} ({source['platform']}) {source['url'] or ''}".rstrip())
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Build a RAG index from a study syllabus (and optionally ask it questions).",
    )

    source = parser.add_argument_group("syllabus source")
    source.add_argument("--skill", help='topic to learn, e.g. "Rust programming" — starts an Actor run')
    source.add_argument("--goals", help="comma-separated outcomes that rank and label resources")
    source.add_argument("--level", choices=["beginner", "intermediate", "advanced"])
    source.add_argument("--weeks", type=int, help="weeks to spread the plan across (1-52)")
    source.add_argument("--hours-per-week", type=float, help="study hours available per week (1-60)")
    source.add_argument("--pricing", choices=["free", "paid", "both"])
    source.add_argument("--platforms", help="comma-separated: youtube,coursera,udemy,pdf,github,docs,web")
    source.add_argument("--max-results-per-platform", type=int, help="resources kept per platform (1-15)")
    source.add_argument("--max-transcript-chars", type=int, help="characters kept per transcript (500-50000)")
    source.add_argument("--language", help="ISO code, e.g. en")
    source.add_argument(
        "--include-transcripts",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="download YouTube captions ($0.01 per extracted transcript)",
    )
    source.add_argument(
        "--max-charge-usd",
        type=float,
        default=DEFAULT_MAX_CHARGE_USD,
        help=f"sent as maxTotalChargeUsd (default {DEFAULT_MAX_CHARGE_USD:g})",
    )
    source.add_argument(
        "--wait-minutes",
        type=float,
        default=DEFAULT_WAIT_SECONDS / 60,
        help="how long to wait for the run before giving up",
    )

    saved = parser.add_argument_group("saved data (no run, no token)")
    saved.add_argument("--from-json", help="a saved Actor OUTPUT record to index")
    saved.add_argument("--from-jsonl", help="documents written by an earlier --out")
    saved.add_argument("--dry-run", action="store_true", help="index the bundled fixture")

    output = parser.add_argument_group("output")
    output.add_argument("--out", help="write the documents to this JSONL file")
    output.add_argument("--search", help="lexical search over the documents (offline, no embeddings)")
    output.add_argument("--limit", type=int, default=5, help="search hits to show")
    output.add_argument("--ask", help="answer a question with LangChain + OpenAI over the documents")
    output.add_argument("--vector-store", choices=["memory", "faiss", "chroma"], default="memory")
    output.add_argument("--persist-directory", help="where faiss/chroma keeps the index on disk")
    output.add_argument("--json", action="store_true", help="print the report and the documents as JSON")
    return parser


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        payload = collect_documents(args)
    except json.JSONDecodeError as error:
        print(f"error: the saved OUTPUT record is not valid JSON: {error}", file=sys.stderr)
        return 1
    except (MissingTokenError, ApifyError, ValueError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1

    documents: List[Dict[str, Any]] = payload["documents"]
    if args.out:
        write_jsonl(documents, args.out)

    report: Dict[str, Any] = {
        "documentCount": len(documents),
        "byDocType": count_by_doc_type(documents),
        "run": run_report(payload.get("run")),
        "out": args.out,
    }
    if args.search:
        report["search"] = {
            "query": args.search,
            "hits": search_documents(documents, args.search, limit=args.limit),
        }
    if args.ask:
        try:
            retriever = build_retriever(
                documents,
                store=args.vector_store,
                persist_directory=args.persist_directory,
            )
            report["answer"] = answer_question(retriever, args.ask)
        except (MissingDependencyError, ValueError) as error:
            print(f"error: {error}", file=sys.stderr)
            return 1

    if args.json:
        print(json.dumps({**report, "documents": documents}, indent=2, ensure_ascii=False))
    else:
        print(format_report(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

