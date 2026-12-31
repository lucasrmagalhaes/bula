"""Prazo de um pedido inteiro e o cancelamento do que ainda roda quando ele acaba.

O workflow é síncrono e roda numa thread, que não se mata de fora. O que demora nele são as
chamadas ao modelo, então elas rodam num laço assíncrono à parte: cancelar a tarefa fecha a
conexão com o provedor. Entre um passo e outro, `check` impede que o próximo comece. A
consulta ao Postgres leva o tempo restante em `statement_timeout`.

O orçamento vai por contexto (`use_budget`) e não por parâmetro. Sem ele, na linha de comando
e na avaliação, não há prazo.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import threading
import time
from collections.abc import Coroutine, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from functools import lru_cache
from typing import Any


class RunStoppedError(RuntimeError):
    """O pedido parou antes do fim. Não é falha de um passo: nenhum passo deve contorná-la."""


class RunTimeoutError(RunStoppedError):
    pass


class RunCancelledError(RunStoppedError):
    pass


class Budget:
    def __init__(self, seconds: float) -> None:
        self._seconds = seconds
        self._deadline = time.monotonic() + seconds
        self._cancelled = False
        self._running: concurrent.futures.Future[Any] | None = None
        self._lock = threading.Lock()

    def check(self) -> float:
        """Os segundos que restam. Levanta erro se o prazo acabou ou o pedido foi cancelado."""
        if self._cancelled:
            raise RunCancelledError("o pedido foi cancelado")
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise RunTimeoutError(f"a busca passou do limite de {self._seconds:g} s")
        return remaining

    def cancel(self) -> None:
        with self._lock:
            self._cancelled = True
            if self._running is not None:
                self._running.cancel()

    def run[T](self, work: Coroutine[Any, Any, T]) -> T:
        with self._lock:
            try:
                remaining = self.check()
            except RunStoppedError:
                work.close()
                raise
            future = asyncio.run_coroutine_threadsafe(work, _loop())
            self._running = future
        try:
            # `wait`, e não `result(timeout)`: um TimeoutError do próprio provedor não é o prazo.
            concurrent.futures.wait([future], timeout=remaining)
            if not future.done():
                future.cancel()
                self.check()
                raise RunTimeoutError(f"a busca passou do limite de {self._seconds:g} s")
            return future.result()
        except concurrent.futures.CancelledError:
            self.check()
            raise RunCancelledError("o pedido foi cancelado") from None
        finally:
            self._running = None


_current: ContextVar[Budget | None] = ContextVar("budget", default=None)


def current_budget() -> Budget | None:
    return _current.get()


@contextmanager
def use_budget(budget: Budget) -> Iterator[Budget]:
    token = _current.set(budget)
    try:
        yield budget
    finally:
        _current.reset(token)


def check_budget() -> float | None:
    budget = current_budget()
    return budget.check() if budget else None


def run_async[T](work: Coroutine[Any, Any, T]) -> T:
    """Roda a chamada no laço à parte e espera por ela, dentro do prazo se houver um."""
    budget = current_budget()
    if budget is not None:
        return budget.run(work)
    return asyncio.run_coroutine_threadsafe(work, _loop()).result()


@lru_cache(maxsize=1)
def _loop() -> asyncio.AbstractEventLoop:
    """Um laço só para o processo: os clientes HTTP dos provedores ficam presos ao laço deles."""
    loop = asyncio.new_event_loop()
    threading.Thread(target=loop.run_forever, name="bula-llm", daemon=True).start()
    return loop
