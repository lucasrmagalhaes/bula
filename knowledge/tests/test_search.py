from __future__ import annotations

import re
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path

import pytest
from conftest import FIXTURES, KITEQ
from fakes import HashEmbedder
from psycopg.conninfo import make_conninfo

from bula_knowledge.db import Database, IndexMismatchError
from bula_knowledge.ingest.chunk import slugify
from bula_knowledge.ingest.fetch import RawDocument, load_local
from bula_knowledge.ingest.pipeline import ingest_source
from bula_knowledge.ingest.sources import SOURCES, Source
from bula_knowledge.search import Searcher

pytestmark = pytest.mark.db


def test_hybrid_search_finds_the_section_that_answers(searcher: Searcher) -> None:
    chunks, _ = searcher.search("is a failed job retried automatically", k=3)
    assert chunks[0].heading.startswith("Retries")
    assert chunks[0].url.endswith("retries.md#retries") or "retries.md#" in chunks[0].url


def test_exact_identifier_is_found_by_the_lexical_leg(searcher: Searcher) -> None:
    chunks, _ = searcher.search("KQ1042", k=3, mode="lexical")
    assert chunks, "o código de erro tem que casar por termo exato"
    assert chunks[0].heading == "Error codes › KQ1042"
    assert chunks[0].lexical_rank == 1
    assert chunks[0].vector_rank is None


def test_modes_report_which_leg_ranked_each_chunk(searcher: Searcher) -> None:
    vector, _ = searcher.search("exponential backoff delay", k=3, mode="vector")
    assert all(c.vector_rank is not None and c.lexical_rank is None for c in vector)
    hybrid, _ = searcher.search("exponential backoff delay", k=3, mode="hybrid")
    assert hybrid[0].heading == "Retries › Backoff"
    assert hybrid[0].vector_rank is not None and hybrid[0].lexical_rank is not None


def test_query_with_no_lexical_match_still_returns_vector_results(searcher: Searcher) -> None:
    # Só stopwords: a perna textual fica vazia e a consulta não pode quebrar.
    chunks, _ = searcher.search("the of and", k=2)
    assert len(chunks) == 2


def test_source_filter_limits_the_results(searcher: Searcher) -> None:
    assert searcher.search("retry", k=5, sources=["kiteq"])[0]
    assert searcher.search("retry", k=5, sources=["outra-fonte"])[0] == []


def test_citation_url_carries_the_section_anchor(searcher: Searcher) -> None:
    chunks, _ = searcher.search("dead letter queue", k=1)
    assert chunks[0].url == "retries.md#dead-letter-queue"


def test_reingest_is_idempotent_and_tracks_changes(db: Database, embedder: HashEmbedder) -> None:
    documents = load_local(FIXTURES)
    first = ingest_source(db, embedder, KITEQ, documents, None)
    assert (first.updated, first.unchanged) == (3, 0)

    second = ingest_source(db, embedder, KITEQ, documents, None)
    assert (second.updated, second.unchanged, second.chunks_embedded) == (0, 3, 0)

    edited = [
        RawDocument(d.path, d.text + "\n\n## New\n\nAdded section.") if "retries" in d.path else d
        for d in documents
        if "errors" not in d.path
    ]
    third = ingest_source(db, embedder, KITEQ, edited, None)
    assert (third.updated, third.unchanged, third.removed) == (1, 1, 1)

    searcher = Searcher(db, embedder, candidates=30, rrf_k=60)
    assert searcher.search("KQ1042", k=3, mode="lexical")[0] == []
    assert searcher.search("added section", k=1)[0][0].heading == "Retries › New"


def test_index_built_with_another_embedding_model_is_refused(database: Database) -> None:
    with pytest.raises(IndexMismatchError, match="--rebuild"):
        database.migrate(embedding_model="outro-modelo", embedding_dim=384)


def test_rare_term_outranks_a_term_that_is_everywhere(searcher: Searcher) -> None:
    # "kiteq" aparece em quase todo trecho; "backoff", em um só. O IDF decide.
    chunks, _ = searcher.search("kiteq backoff", k=1, mode="lexical")
    assert chunks[0].heading == "Retries › Backoff"


def test_lexical_leg_stays_silent_without_enough_evidence(searcher: Searcher) -> None:
    # Pergunta em português num corpus em inglês: só "kiteq" casa, e isso é uma fração
    # pequena do peso da pergunta. Melhor não devolver nada do que devolver ruído.
    question = "como configurar a quantidade de tentativas no kiteq"
    assert searcher.search(question, k=3, mode="lexical")[0] == []
    assert len(searcher.search(question, k=3, mode="hybrid")[0]) == 3


def test_citation_url_by_kind_of_source() -> None:
    fastify = SOURCES["fastify"]
    assert fastify.url_for("docs/Reference/Hooks.md", "abc123") == (
        "https://github.com/fastify/fastify/blob/abc123/docs/Reference/Hooks.md"
    )
    published = Source(
        id="x",
        title="X",
        repo="local",
        ref="local",
        license="-",
        prefix="",
        base_url="https://docs.example.test/",
    )
    assert published.url_for("guia/inicio.md", None) == "https://docs.example.test/guia/inicio.md"
    # Nome de arquivo com `#`, `?` ou espaço não pode virar âncora nem consulta na URL.
    assert published.url_for("guia/C# e F#?.md", None) == (
        "https://docs.example.test/guia/C%23%20e%20F%23%3F.md"
    )


def test_mdx_on_github_is_cited_by_line(db: Database, embedder: HashEmbedder) -> None:
    """O GitHub trata MDX como Markdown e, no meio do JSX, perde títulos e âncoras."""
    text = "# API\n\n<Tabs>\n```ts\na\n```\n</Tabs>\n\n## Nullables\n\nAceita null."
    document = RawDocument("packages/docs/content/api.mdx", text)
    ingest_source(db, embedder, SOURCES["zod"], [document], "abc123")
    chunks, _ = Searcher(db, embedder, candidates=30, rrf_k=60).search("nullables", k=1)
    assert chunks[0].url == (
        "https://github.com/colinhacks/zod/blob/abc123/packages/docs/content/api.mdx?plain=1#L9"
    )
    assert text.splitlines()[9 - 1] == "## Nullables"


def test_every_citation_points_to_a_section_that_has_the_passage(searcher: Searcher) -> None:
    documents = {document.path: document.text for document in load_local(FIXTURES)}
    chunks, _ = searcher.search("retry job queue error install", k=20)
    assert len({chunk.url.partition("#")[0] for chunk in chunks}) == len(documents)
    for chunk in chunks:
        path, _, anchor = chunk.url.partition("#")
        sections = {
            slugify(section.partition("\n")[0].lstrip("# ")): section
            for section in re.split(r"(?m)^(?=#)", documents[path])
        }
        assert all(line in sections[anchor] for line in chunk.content.splitlines())


def test_new_published_address_reaches_documents_that_did_not_change(
    db: Database, embedder: HashEmbedder
) -> None:
    documents = load_local(FIXTURES)
    ingest_source(db, embedder, KITEQ, documents, None)
    moved = replace(KITEQ, base_url="https://docs.example.test")
    report = ingest_source(db, embedder, moved, documents, None)
    assert (report.unchanged, report.chunks_embedded) == (3, 0)
    chunks, _ = Searcher(db, embedder, candidates=30, rrf_k=60).search("dead letter queue", k=1)
    assert chunks[0].url == "https://docs.example.test/retries.md#dead-letter-queue"


@pytest.fixture
def by_index(indexed: Database, embedder: HashEmbedder, tmp_path: Path) -> Iterator[Database]:
    """O mesmo banco, com o planejador levado a usar o índice HNSW, como num corpus grande."""
    many = Source(id="muitos", title="Muitos", repo="local", ref="local", license="-", prefix="")
    text = "".join(f"## Fila {i}\n\nretry job queue {i}\n\n" for i in range(150))
    ingest_source(indexed, embedder, many, [RawDocument("muitos.md", text)], None)
    uri = make_conninfo(
        indexed.pool.conninfo, options="-c enable_seqscan=off -c enable_sort=off -c jit=off"
    )
    db = Database(uri, tmp_path)
    yield db
    db.close()


def test_vector_index_returns_every_candidate_asked_for(
    by_index: Database, embedder: HashEmbedder
) -> None:
    searcher = Searcher(by_index, embedder, candidates=100, rrf_k=60)
    assert len(searcher.search("retry job queue", k=100, mode="vector")[0]) == 100


def test_source_filter_is_not_starved_by_a_bigger_source(
    by_index: Database, embedder: HashEmbedder
) -> None:
    # Os 150 vizinhos mais próximos são da outra fonte: o índice sozinho devolveria nada.
    searcher = Searcher(by_index, embedder, candidates=30, rrf_k=60)
    chunks, _ = searcher.search("retry job queue", k=5, mode="vector", sources=["kiteq"])
    assert len(chunks) == 5
    assert {chunk.source for chunk in chunks} == {"kiteq"}


def test_tie_does_not_depend_on_which_document_was_ingested_last(
    db: Database, embedder: HashEmbedder
) -> None:
    text = "# Filas\n\nO worker drena a fila."
    twins = [RawDocument("a.md", text), RawDocument("b.md", text)]
    ingest_source(db, embedder, KITEQ, twins, None)
    # `a.md` muda e volta: o trecho dele ganha um id maior que o de `b.md`.
    ingest_source(db, embedder, KITEQ, [RawDocument("a.md", "# Outro\n\nx"), twins[1]], None)
    ingest_source(db, embedder, KITEQ, twins, None)
    chunks, _ = Searcher(db, embedder, candidates=30, rrf_k=60).search("drena", k=2, mode="lexical")
    assert [chunk.url for chunk in chunks] == ["a.md#filas", "b.md#filas"]
