"""Catálogo das fontes do corpus.

Nenhuma documentação de terceiros é versionada neste repositório. A ingestão
baixa cada fonte do GitHub numa tag fixa e grava a tag, o commit e a licença
junto do índice, para que toda citação aponte para uma versão conferível.
"""

from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import quote

LOCAL = "local"


@dataclass(frozen=True)
class Source:
    id: str
    title: str
    repo: str
    ref: str
    license: str
    prefix: str
    suffixes: tuple[str, ...] = (".md", ".mdx")
    exclude: tuple[str, ...] = ()
    # Só para fonte local (`ingest --path`): onde os documentos são publicados, se forem.
    base_url: str | None = None

    def url_for(self, path: str, commit_sha: str | None) -> str:
        if self.repo == LOCAL:
            # Sem endereço público, a citação é o caminho do arquivo dentro da pasta.
            return f"{self.base_url.rstrip('/')}/{quote(path)}" if self.base_url else path
        url = f"https://github.com/{self.repo}/blob/{commit_sha or self.ref}/{quote(path)}"
        return f"{url}?plain=1" if self._by_line(path) else url

    def anchor_for(self, path: str, anchor: str | None, line: int | None) -> str | None:
        return f"L{line}" if line and self._by_line(path) else anchor

    def _by_line(self, path: str) -> bool:
        """O GitHub mostra MDX como Markdown: no meio do JSX um título vira código e a âncora
        dele não existe. A linha do arquivo naquele commit existe sempre."""
        return self.repo != LOCAL and path.endswith(".mdx")

    def matches(self, path: str) -> bool:
        return (
            path.startswith(self.prefix)
            and path.endswith(self.suffixes)
            and not any(part in path for part in self.exclude)
        )


SOURCES: dict[str, Source] = {
    source.id: source
    for source in (
        Source(
            id="fastify",
            title="Fastify",
            repo="fastify/fastify",
            ref="v5.12.8",
            license="MIT",
            prefix="docs/",
        ),
        Source(
            id="zod",
            title="Zod",
            repo="colinhacks/zod",
            ref="v4.6.7",
            license="MIT",
            prefix="packages/docs/content/",
            suffixes=(".mdx",),
            exclude=("/blog/",),
        ),
    )
}
