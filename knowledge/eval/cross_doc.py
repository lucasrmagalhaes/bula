"""Experimento: a busca cobre perguntas que precisam de dois documentos?

Mede, sem LLM, em quantas perguntas de `cross_doc.jsonl` todos os documentos esperados
aparecem entre os k primeiros. É o teste que decide se vale montar um grafo: se a busca
híbrida já cobre, o grafo não tem onde ganhar.

    uv run --all-extras python eval/cross_doc.py -k 5 -k 10
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from bula_knowledge.api import build_deps
from bula_knowledge.config import get_settings

HERE = Path(__file__).parent


def load(path: Path) -> list[dict]:
    lines = path.read_text("utf-8").splitlines()
    kept = [line for line in lines if line.strip() and not line.lstrip().startswith("//")]
    return [json.loads(line) for line in kept]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("-k", type=int, action="append")
    parser.add_argument("--modes", default="hybrid,vector,lexical")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()
    ks = sorted(args.k or [5, 10])
    cases = load(HERE / "cross_doc.jsonl")

    deps = build_deps(get_settings())
    try:
        deps.searcher.search("warm up", k=1)
        for mode in args.modes.split(","):
            chunks_by_case = {
                case["id"]: deps.searcher.search(case["question"], k=max(ks), mode=mode)[0]
                for case in cases
            }
            for k in ks:
                full = partial = 0
                misses = []
                for case in cases:
                    urls = [chunk.url for chunk in chunks_by_case[case["id"]][:k]]
                    hit = [
                        any(fragment in url for url in urls for fragment in group)
                        for group in case["expect_all"]
                    ]
                    full += all(hit)
                    partial += any(hit)
                    if not all(hit):
                        misses.append({"id": case["id"], "grupos": hit, "top": urls[:5]})
                print(
                    json.dumps(
                        {
                            "mode": mode,
                            "k": k,
                            "cases": len(cases),
                            "todos_os_documentos": full,
                            "ao_menos_um": partial,
                        }
                    )
                )
                if args.verbose:
                    for miss in misses:
                        print("   ", json.dumps(miss, ensure_ascii=False))
    finally:
        deps.db.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
