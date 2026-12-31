"""Confere, contra o GitHub, para onde cada citação do índice leva. Não usa LLM.

Para cada trecho indexado: o arquivo citado existe naquele commit, contém o texto do trecho,
e a âncora existe no HTML que o GitHub gera (Markdown) ou a linha é a do título (MDX).

    uv run --all-extras python eval/citations.py --report eval/reports/citations.json

Baixa um HTML por arquivo Markdown pela API do GitHub: cabe no limite de 60 por hora sem
token. Com GITHUB_TOKEN no .env, o limite é maior. Sai com erro se alguma citação falhar.
"""

from __future__ import annotations

import argparse
import html
import json
import re
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import quote, unquote

import httpx

from bula_knowledge.config import get_settings
from bula_knowledge.db import Database
from bula_knowledge.ingest.chunk import full_heading
from bula_knowledge.ingest.fetch import API, RAW

_QUERY = """
select s.repo, s.commit_sha, d.path, d.url, c.anchor, d.title, c.heading_path, c.content
from chunks c join documents d on d.id = c.document_id join sources s on s.id = d.source_id
where s.repo <> 'local' order by s.id, d.path, c.ordinal
"""
_ID = re.compile(r'\b(?:id|name)="(?:user-content-)?([^"]+)"')


def check(anchor: str | None, url: str, content: str, raw: str, ids: set[str]) -> str | None:
    """O defeito da citação, ou None se ela leva ao lugar certo."""
    if any(line not in raw for line in content.splitlines()):
        return "o arquivo não contém o trecho"
    if anchor is None:
        return None  # texto antes do primeiro título: o link abre no topo do arquivo
    if url.endswith("?plain=1"):
        number = re.fullmatch(r"L(\d+)", anchor)
        lines = raw.splitlines()
        if number and lines[int(number[1]) - 1 : int(number[1])][0].lstrip().startswith("#"):
            return None
        return "a linha citada não é um título"
    return None if anchor in ids else "a âncora não existe na página"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    settings = get_settings()
    db = Database(settings.database_url, settings.data_dir)
    try:
        with db.pool.connection() as conn:
            rows = conn.execute(_QUERY).fetchall()
    finally:
        db.close()
    if not rows:
        raise SystemExit("índice vazio: rode `bula-knowledge ingest` antes")

    headers = {"User-Agent": "bula-knowledge", "Accept": "application/vnd.github.html+json"}
    if settings.github_token:
        headers["Authorization"] = f"Bearer {settings.github_token.get_secret_value()}"
    pages: dict[tuple[str, str], tuple[str, set[str]]] = {}
    problems: list[dict[str, str]] = []
    kinds: Counter[str] = Counter()
    with httpx.Client(timeout=30) as client:

        def get(url: str, sent: dict[str, str]) -> str:
            response = client.get(url, headers=sent)
            response.raise_for_status()
            return response.text

        for repo, sha, path, url, anchor, title, heading, content in rows:
            if (repo, path) not in pages:
                # O arquivo sai do endereço citado, e não do caminho gravado ao lado.
                cited = unquote(url.partition(f"/blob/{sha}/")[2].partition("?")[0])
                raw = get(f"{RAW}/{repo}/{sha}/{quote(cited)}", {})
                page = ""
                if not url.endswith("?plain=1"):
                    page = get(f"{API}/repos/{repo}/contents/{quote(cited)}?ref={sha}", headers)
                pages[repo, path] = (raw, {html.unescape(item) for item in _ID.findall(page)})
            raw, ids = pages[repo, path]
            by_line = url.endswith("?plain=1")
            kinds["topo do arquivo" if anchor is None else "linha" if by_line else "âncora"] += 1
            problem = check(anchor, url, content, raw, ids)
            if problem:
                link = f"{url}#{anchor}" if anchor else url
                problems.append(
                    {"url": link, "secao": full_heading(title, heading), "problema": problem}
                )

    report = {
        "at": datetime.now(UTC).isoformat(timespec="seconds"),
        "commits": {repo: sha for repo, sha, *_ in rows},
        "documents": len(pages),
        "chunks": len(rows),
        "by_kind": dict(kinds),
        "problems": problems,
    }
    text = json.dumps(report, ensure_ascii=False, indent=2)
    print(text)
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(f"{text}\n", "utf-8")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
