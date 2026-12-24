"""Peças de apoio sem teste próprio até aqui: log em JSON, download do GitHub, cache de
embeddings e o tracing que não pode derrubar o serviço. Nada sai da máquina."""

from __future__ import annotations

import json
import logging
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

from bula_knowledge import tracking
from bula_knowledge.config import Settings
from bula_knowledge.embeddings import FastEmbedEmbedder
from bula_knowledge.ingest import fetch
from bula_knowledge.ingest.fetch import FetchError, fetch_github, load_local
from bula_knowledge.ingest.sources import SOURCES, Source
from bula_knowledge.logs import JsonFormatter

# --- log em JSON ----------------------------------------------------------------------------


def _record(**extra: Any) -> logging.LogRecord:
    record = logging.makeLogRecord(
        {"name": "bula.teste", "levelname": "INFO", "msg": "olá %s", "args": ("mundo",)}
    )
    record.__dict__.update(extra)
    return record


def test_json_formatter_writes_one_object_with_the_extras() -> None:
    line = JsonFormatter().format(_record(source="fastify", took_ms=12.5))
    entry = json.loads(line)
    assert entry["level"] == "info"
    assert entry["logger"] == "bula.teste"
    assert entry["msg"] == "olá mundo"
    assert entry["source"] == "fastify"
    assert entry["took_ms"] == 12.5
    assert entry["time"].endswith("+00:00")
    # Campos internos do LogRecord não poluem a linha.
    assert "args" not in entry and "levelno" not in entry
    assert "\n" not in line


def test_json_formatter_keeps_accents_and_serializes_the_rest_as_text() -> None:
    entry = json.loads(JsonFormatter().format(_record(path=Path("/dados/índice"))))
    assert entry["path"] == "/dados/índice"
    assert "\\u" not in JsonFormatter().format(_record())


def test_json_formatter_includes_the_exception() -> None:
    try:
        raise ValueError("quebrou")
    except ValueError:
        record = _record(exc_info=sys.exc_info())
    entry = json.loads(JsonFormatter().format(record))
    assert "ValueError: quebrou" in entry["exc"]


# --- download do GitHub ---------------------------------------------------------------------

ZOD = SOURCES["zod"]
SHA = "a" * 40


def _tree(*entries: tuple[str, int], truncated: bool = False) -> dict[str, Any]:
    return {
        "truncated": truncated,
        "tree": [{"path": path, "type": "blob", "size": size} for path, size in entries]
        + [{"path": "packages/docs/content", "type": "tree"}],
    }


@pytest.fixture
def github(monkeypatch: pytest.MonkeyPatch) -> Iterator[Callable[..., list[httpx.Request]]]:
    """Troca a rede do módulo por um transporte em memória e devolve os pedidos feitos."""
    seen: list[httpx.Request] = []
    # `fetch.httpx` é o próprio módulo httpx: guarda o original antes de trocar.
    real = httpx.Client

    def install(handler: Callable[[httpx.Request], httpx.Response]) -> list[httpx.Request]:
        def record(request: httpx.Request) -> httpx.Response:
            seen.append(request)
            return handler(request)

        def client(**kwargs: Any) -> httpx.Client:
            return real(transport=httpx.MockTransport(record), **kwargs)

        monkeypatch.setattr(fetch.httpx, "Client", client)
        return seen

    yield install


def _api(tree: dict[str, Any]) -> Callable[[httpx.Request], httpx.Response]:
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith(f"/commits/{ZOD.ref}"):
            return httpx.Response(200, json={"sha": SHA})
        if "/git/trees/" in url:
            return httpx.Response(200, json=tree)
        if url.startswith(fetch.RAW):
            return httpx.Response(200, text=f"# {url.rsplit('/', 1)[-1]}")
        return httpx.Response(500)

    return handler


def test_fetch_github_pins_the_commit_and_filters_the_tree(
    github: Callable[..., list[httpx.Request]],
) -> None:
    tree = _tree(
        ("packages/docs/content/b.mdx", 10),
        ("packages/docs/content/a.mdx", 10),
        ("packages/docs/content/blog/post.mdx", 10),
        ("packages/docs/content/readme.md", 10),
        ("packages/docs/content/grande.mdx", fetch.MAX_FILE_BYTES + 1),
        ("src/index.ts", 10),
    )
    seen = github(_api(tree))
    sha, documents = fetch_github(ZOD, token="t0ken-de-teste")
    assert sha == SHA
    # Em ordem, sem o blog, sem o .md (o Zod só aceita .mdx) e sem o arquivo grande demais.
    assert [doc.path for doc in documents] == [
        "packages/docs/content/a.mdx",
        "packages/docs/content/b.mdx",
    ]
    assert documents[0].text == "# a.mdx"
    # O conteúdo vem do commit fixado, não da tag, que pode ser movida.
    raw = [str(r.url) for r in seen if str(r.url).startswith(fetch.RAW)]
    assert all(f"/{SHA}/" in url for url in raw)
    assert {r.headers["authorization"] for r in seen} == {"Bearer t0ken-de-teste"}


def test_fetch_github_without_token_sends_no_authorization(
    github: Callable[..., list[httpx.Request]],
) -> None:
    seen = github(_api(_tree(("packages/docs/content/a.mdx", 1))))
    fetch_github(ZOD)
    assert all("authorization" not in r.headers for r in seen)
    assert seen[0].headers["user-agent"] == "bula-knowledge"


@pytest.mark.parametrize(
    ("tree", "message"),
    [
        (_tree(("packages/docs/content/a.mdx", 1), truncated=True), "truncada"),
        (_tree(("src/index.ts", 1)), "nenhum arquivo"),
    ],
)
def test_fetch_github_refuses_a_partial_or_empty_tree(
    github: Callable[..., list[httpx.Request]], tree: dict[str, Any], message: str
) -> None:
    github(_api(tree))
    with pytest.raises(FetchError, match=message):
        fetch_github(ZOD)


def test_fetch_github_explains_rate_limit_and_missing_tag(
    github: Callable[..., list[httpx.Request]],
) -> None:
    github(lambda _r: httpx.Response(403, headers={"x-ratelimit-remaining": "0"}))
    with pytest.raises(FetchError, match="GITHUB_TOKEN"):
        fetch_github(ZOD)
    github(lambda _r: httpx.Response(404))
    with pytest.raises(FetchError, match="Não encontrado"):
        fetch_github(ZOD)


def test_load_local_reads_only_markdown_with_posix_paths(tmp_path: Path) -> None:
    (tmp_path / "guia").mkdir()
    (tmp_path / "guia" / "início.md").write_text("# Início", "utf-8")
    (tmp_path / "b.mdx").write_text("# B", "utf-8")
    (tmp_path / "nota.txt").write_text("fora", "utf-8")
    assert [doc.path for doc in load_local(tmp_path)] == ["b.mdx", "guia/início.md"]
    with pytest.raises(FetchError, match="não é uma pasta"):
        load_local(tmp_path / "b.mdx")


def test_source_matches_prefix_suffix_and_exclusions() -> None:
    assert ZOD.matches("packages/docs/content/api.mdx")
    assert not ZOD.matches("packages/docs/content/blog/x.mdx")
    assert not ZOD.matches("packages/docs/content/api.md")
    assert not ZOD.matches("docs/api.mdx")
    local = Source(id="x", title="X", repo="local", ref="local", license="MIT", prefix="")
    assert local.url_for("a/b.md", "ignorado") == "a/b.md"


# --- embeddings -----------------------------------------------------------------------------


class _Vector(list[float]):
    def tolist(self) -> list[float]:
        return list(self)


class _FakeModel:
    def __init__(self, dim: int) -> None:
        self.dim = dim
        self.calls: list[list[str]] = []

    def embed(self, texts: list[str], batch_size: int = 256) -> Iterator[_Vector]:
        self.calls.append(texts)
        for text in texts:
            yield _Vector([float(len(text))] * self.dim)


def _embedder(tmp_path: Path, dim: int = 3, model_dim: int = 3) -> tuple[FastEmbedEmbedder, Any]:
    embedder = FastEmbedEmbedder("modelo-de-teste", dim, tmp_path)
    model = _FakeModel(model_dim)
    embedder._model = model  # o dublê entra no lugar do download do ONNX
    return embedder, model


def test_embedder_caches_repeated_queries(tmp_path: Path) -> None:
    embedder, model = _embedder(tmp_path)
    assert embedder.embed_query("abc") == [3.0, 3.0, 3.0]
    assert embedder.embed_query("abc") == [3.0, 3.0, 3.0]
    assert model.calls == [["abc"]]
    embedder.clear_cache()
    embedder.embed_query("abc")
    assert len(model.calls) == 2


def test_embedder_documents_skip_the_model_when_empty(tmp_path: Path) -> None:
    embedder, model = _embedder(tmp_path)
    assert embedder.embed_documents([]) == []
    assert model.calls == []
    assert embedder.embed_documents(["a", "bb"]) == [[1.0] * 3, [2.0] * 3]


def test_embedder_warm_up_rejects_a_dimension_mismatch(tmp_path: Path) -> None:
    embedder, _ = _embedder(tmp_path, dim=384, model_dim=3)
    with pytest.raises(RuntimeError, match="EMBEDDINGS_DIM é 384"):
        embedder.warm_up()


# --- tracing --------------------------------------------------------------------------------


def test_tracing_off_by_setting(settings: Settings) -> None:
    off = settings.model_copy(update={"mlflow_tracing": False})
    assert tracking.setup_tracing(off) is False


def test_tracing_failure_does_not_stop_the_service(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    def broken(_settings: Settings) -> None:
        raise ConnectionError("servidor do MLflow fora do ar")

    monkeypatch.setattr(tracking, "configure_mlflow", broken)
    on = settings.model_copy(update={"mlflow_tracing": True})
    with caplog.at_level(logging.WARNING, logger="bula.knowledge.tracking"):
        assert tracking.setup_tracing(on) is False
    assert "seguindo sem ele" in caplog.text
