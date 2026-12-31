"""Prazo do pedido e cancelamento, com um provedor lento de verdade: um servidor HTTP local.

O que se prova é o corte de uma chamada em curso, então ela precisa ter chegado ao provedor. Com
a máquina ocupada, um prazo curto acaba antes disso, e o certo passa a ser não haver chamada
nenhuma. Por isso os testes de prazo passam por `LIMITS_MS` até a chamada chegar, e o de quem
desiste espera a chegada para desistir.
"""

from __future__ import annotations

import socket
import threading
import time
from collections.abc import Callable, Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import httpx
import pytest
import uvicorn
from fakes import HashEmbedder
from psycopg.errors import QueryCanceled
from pydantic import SecretStr

from bula_knowledge.api import Deps, create_app
from bula_knowledge.budget import Budget, RunTimeoutError, use_budget
from bula_knowledge.config import Settings
from bula_knowledge.db import Database
from bula_knowledge.llm import build_structured_llm
from bula_knowledge.rag.workflow import RagWorkflow, SearchPlan
from bula_knowledge.search import Searcher

pytestmark = pytest.mark.db

# O primeiro basta na máquina livre. Os outros só rodam se o anterior acabou cedo demais.
LIMITS_MS = (300, 1_500, 7_500)
# Teto da espera por algo que tem de acontecer: não atrasa o teste que passa.
WAIT_S = 15
# Bem menos do que o provedor segura a conexão, e do que o limite padrão da chamada ao modelo.
SLACK_S = 10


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
                self.connection.settimeout(60)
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

    def assert_hung_up_without_retry(self) -> None:
        assert self.hung_up.wait(WAIT_S)
        # O SDK espera até 0,5 s antes da primeira nova tentativa.
        time.sleep(0.8)
        assert self.requests == 1


@pytest.fixture
def new_provider() -> Iterator[Callable[[], _SlowProvider]]:
    opened: list[_SlowProvider] = []

    def start() -> _SlowProvider:
        opened.append(_SlowProvider())
        return opened[-1]

    yield start
    for slow in opened:
        slow.server.shutdown()
        slow.server.server_close()


@pytest.fixture
def provider(new_provider: Callable[[], _SlowProvider]) -> _SlowProvider:
    return new_provider()


def _settings(provider: _SlowProvider, **overrides: Any) -> Settings:
    return Settings(
        _env_file=None,
        llm_provider="anthropic",
        anthropic_api_key=SecretStr("chave-de-teste"),
        anthropic_api_url=provider.url,
        **overrides,
    )


@pytest.fixture
def serve(indexed: Database, embedder: HashEmbedder) -> Iterator[Any]:
    """Sobe a API com o uvicorn: a desconexão do cliente só existe num socket de verdade."""
    servers: list[tuple[uvicorn.Server, threading.Thread]] = []

    def start(provider: _SlowProvider, timeout_ms: int) -> str:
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
    new_provider: Callable[[], _SlowProvider], serve: Any
) -> None:
    for limit_ms in LIMITS_MS:
        # Um provedor por tentativa: a contagem é só dela.
        provider = new_provider()
        url = serve(provider, limit_ms)
        started = time.monotonic()
        response = httpx.post(f"{url}/v1/context", json={"question": "retry"}, timeout=60)
        # Isto vale com ou sem chamada em curso.
        assert response.status_code == 504
        assert response.json()["detail"] == f"a busca passou do limite de {limit_ms / 1000:g} s"
        assert time.monotonic() - started < limit_ms / 1000 + SLACK_S
        if provider.started.is_set():
            break
    else:
        pytest.fail("a chamada não chegou ao provedor em nenhum dos prazos")
    # Nem nova tentativa, nem a etapa seguinte.
    provider.assert_hung_up_without_retry()


def test_client_that_leaves_cancels_the_call_in_progress(
    provider: _SlowProvider, serve: Any
) -> None:
    url = httpx.URL(serve(provider, 60_000))
    body = b'{"question": "retry"}'
    head = (
        "POST /v1/context HTTP/1.1\r\nhost: teste\r\ncontent-type: application/json\r\n"
        f"content-length: {len(body)}\r\n\r\n"
    )
    with socket.create_connection((url.host, url.port or 80)) as client:
        client.sendall(head.encode() + body)
        assert provider.started.wait(WAIT_S)
        assert not provider.hung_up.is_set()
    provider.assert_hung_up_without_retry()
    # O serviço segue de pé.
    assert httpx.get(f"{url}/health", timeout=WAIT_S).status_code == 200


def test_slow_query_stops_at_the_deadline(indexed: Database, embedder: HashEmbedder) -> None:
    searcher = Searcher(indexed, embedder, candidates=30, rrf_k=60)
    with indexed.pool.connection() as blocker:
        blocker.execute("lock table lexeme_stats in access exclusive mode")
        for limit_ms in LIMITS_MS:
            started = time.monotonic()
            with use_budget(Budget(limit_ms / 1000)), pytest.raises(RunTimeoutError) as stopped:
                searcher.search("retry", k=3)
            assert time.monotonic() - started < limit_ms / 1000 + 5
            # Foi o banco que interrompeu a consulta, e não o prazo que acabou antes dela.
            if isinstance(stopped.value.__context__, QueryCanceled):
                break
        else:
            pytest.fail("a consulta não chegou ao banco em nenhum dos prazos")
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
    new_provider: Callable[[], _SlowProvider], monkeypatch: pytest.MonkeyPatch
) -> None:
    for limit_ms in LIMITS_MS:
        provider = new_provider()
        monkeypatch.setenv("GOOGLE_GEMINI_BASE_URL", provider.url)
        settings = Settings(
            _env_file=None,
            llm_provider="google",
            llm_model="gemini-teste",
            google_api_key=SecretStr("chave-de-teste"),
            llm_timeout_ms=limit_ms,
            llm_max_retries=0,
        )
        llm = build_structured_llm(settings)
        assert llm is not None
        with pytest.raises(Exception) as failure:
            llm.structured(SearchPlan, system="s", user="u")
        assert "timeout" in type(failure.value).__name__.lower()
        if provider.started.is_set():
            break
    else:
        pytest.fail("a chamada não chegou ao provedor em nenhum dos prazos")
    provider.assert_hung_up_without_retry()
