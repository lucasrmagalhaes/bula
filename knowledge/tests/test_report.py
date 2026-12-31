"""Os números do README saem do relatório versionado, e o relatório é do conjunto ouro atual."""

from __future__ import annotations

import hashlib
import json

import pytest

from bula_knowledge.config import REPO_ROOT
from bula_knowledge.evaluation.retrieval import CaseResult, _metrics, load_golden

EVAL = REPO_ROOT / "knowledge" / "eval"
REPORT = json.loads((EVAL / "reports" / "retrieval.json").read_text("utf-8"))
MODES = {"hybrid": "híbrida", "vector": "só vetorial", "lexical": "só textual"}


def test_report_belongs_to_the_current_golden_set() -> None:
    golden = EVAL / "golden.jsonl"
    assert REPORT["golden_sha256"] == hashlib.sha256(golden.read_bytes()).hexdigest()
    ids = [case.id for case in load_golden(golden)]
    assert [[case["id"] for case in result["cases"]] for result in REPORT["results"]] == [ids] * 3


@pytest.mark.parametrize("result", REPORT["results"], ids=lambda result: result["mode"])
def test_readme_table_matches_the_report(result: dict) -> None:
    cases = [CaseResult(**case) for case in result["cases"]]
    assert _metrics(cases, result["k"]) == result["metrics"]
    hit, mrr = (result["metrics"][name] for name in ("hit_rate_at_5", "mrr_at_5"))
    row = f"| {MODES[result['mode']]} | {hit:.0%} | {mrr:.3f} |".replace(".", ",")
    assert row in (REPO_ROOT / "README.md").read_text("utf-8")


def test_every_citation_in_the_saved_check_leads_to_its_section() -> None:
    saved = json.loads((EVAL / "reports" / "citations.json").read_text("utf-8"))
    assert saved["problems"] == []
    assert saved["chunks"] == sum(source["chunks"] for source in REPORT["sources"])
