"""Prazo do pedido e cancelamento, com um provedor lento de verdade: um servidor HTTP local."""

from __future__ import annotations

import socket
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import httpx
import pytest
import uvicorn
from fakes import HashEmbedder
from pydantic import SecretStr

from bula_knowledge.api import Deps, create_app
from bula_knowledge.budget import Budget, RunTimeoutError, use_budget
from bula_knowledge.config import Settings
from bula_knowledge.db import Database
from bula_knowledge.llm import build_structured_llm
from bula_knowledge.rag.workflow import RagWorkflow, SearchPlan
from bula_knowledge.search import Searcher

pytestmark = pytest.mark.db


class _SlowProvider:
    """Recebe o pedido e não responde. Anota quando o outro lado fecha a conexão."""

    def __init__(self) -> None:
        self.requests = 0
        self.started = threading.Event()
        self.hung_up = threading.Event()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                self.rfile.read(int(self.headers["content-length"]))
                outer.requests += 1
                outer.started.set()
                self.connection.settimeout(10)
                try:
                    if self.connection.recv(1) == b"":
                        outer.hung_up.set()
                except (ConnectionError, TimeoutError):
                    pass

            def log_message(self, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()


@pytest.fixture
def provider() -> Iterator[_SlowProvider]:
    slow = _SlowProvider()
    yield slow
    slow.server.shutdown()
    slow.server.server_close()


def _settings(provider: _SlowProvider, **overrides: Any) -> Settings:
    return Settings(
        _env_file=None,
        llm_provider="anthropic",
        anthropic_api_key=SecretStr("chave-de-teste"),
        anthropic_api_url=provider.url,
        **overrides,
    )


@pytest.fixture
def serve(provider: _SlowProvider, indexed: Database, embedder: HashEmbedder) -> Iterator[Any]:
    """Sobe a API com o uvicorn: a desconexão do cliente só existe num socket de verdade."""
    servers: list[tuple[uvicorn.Server, threading.Thread]] = []

    def start(timeout_ms: int) -> str:
        settings = _settings(provider, knowledge_request_timeout_ms=timeout_ms)
        searcher = Searcher(indexed, embedder, candidates=30, rrf_k=60)
        workflow = RagWorkflow(searcher, build_structured_llm(settings), settings)
        app = create_app(Deps(settings, indexed, embedder, searcher, workflow))
        listener = socket.create_server(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, log_config=None))
        thread = threading.Thread(target=server.run, args=([listener],), daemon=True)
        thread.start()
        servers.append((server, thread))
        return f"http://127.0.0.1:{listener.getsockname()[1]}"

    yield start
    for server, thread in servers:
        server.should_exit = True
        thread.join(10)


def test_deadline_answers_in_portuguese_and_hangs_up_on_the_provider(
    provider: _SlowProvider, serve: Any
) -> None:
    url = serve(300)
    started = time.monotonic()
    response = httpx.post(f"{url}/v1/context", json={"question": "retry"}, timeout=10)
    assert response.status_code == 504
    assert response.json()["detail"] == "a busca passou do limite de 0.3 s"
    assert time.monotonic() - started < 3
    assert provider.hung_up.wait(3)
    # Nem nova tentativa, nem a etapa seguinte.
    assert provider.requests == 1


def test_client_that_leaves_cancels_the_call_in_progress(
    provider: _SlowProvider, serve: Any
) -> None:
    url = serve(30_000)
    with pytest.raises(httpx.ReadTimeout):
        httpx.post(f"{url}/v1/context", json={"question": "retry"}, timeout=0.5)
    assert provider.started.is_set()
    assert provider.hung_up.wait(3)
    time.sleep(0.3)
    assert provider.requests == 1
    # O serviço segue de pé.
    assert httpx.get(f"{url}/health").status_code == 200


def test_slow_query_stops_at_the_deadline(indexed: Database, embedder: HashEmbedder) -> None:
    searcher = Searcher(indexed, embedder, candidates=30, rrf_k=60)
    with indexed.pool.connection() as blocker:
        blocker.execute("lock table lexeme_stats in access exclusive mode")
        started = time.monotonic()
        with use_budget(Budget(0.3)), pytest.raises(RunTimeoutError):
            searcher.search("retry", k=3)
        assert time.monotonic() - started < 3
    # O prazo valeu só para aquela transação.
    assert searcher.search("retry", k=3)[0]


def test_provider_timeout_is_a_failed_step_and_not_the_deadline(
    provider: _SlowProvider, searcher: Searcher
) -> None:
    settings = _settings(provider, llm_timeout_ms=200, llm_max_retries=0)
    workflow = RagWorkflow(searcher, build_structured_llm(settings), settings)
    with use_budget(Budget(20)):
        result = workflow.run("retry")
    assert result.degraded
    assert result.chunks


def test_llm_timeout_reaches_google(
    provider: _SlowProvider, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GOOGLE_GEMINI_BASE_URL", provider.url)
    settings = Settings(
        _env_file=None,
        llm_provider="google",
        llm_model="gemini-teste",
        google_api_key=SecretStr("chave-de-teste"),
        llm_timeout_ms=300,
        llm_max_retries=0,
    )
    llm = build_structured_llm(settings)
    assert llm is not None
    with pytest.raises(Exception) as failure:
        llm.structured(SearchPlan, system="s", user="u")
    assert "timeout" in type(failure.value).__name__.lower()
    assert provider.requests == 1
    assert provider.hung_up.wait(3)
