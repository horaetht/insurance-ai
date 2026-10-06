"""AI semantic normalisation interface (#28). No live provider: calling a paid model needs explicit approval.

An AI step may only restate what a page says, in the fact vocabulary of model.py. Its output is untrusted:
every proposed fact goes through the same validator as rule output, so a fact whose evidence is not verbatim
on the cited page is rejected, and confidence is capped at "medium" with extraction_method "ai".

Providers:
  DisabledNormalizer   default; proposes nothing.
  FixtureNormalizer    replays recorded proposals from a JSON file (tests, offline review of a prompt).
A live provider (e.g. Azure OpenAI, as used by the web app's needs analysis) would implement `propose` and
send only PAGE TEXT of a public brochure, never customer data.
"""
import json
from pathlib import Path

from scripts.product_ingestion.facts.model import FIELD_CATEGORY, REVIEW_STATUS

PROMPT = """You normalise facts from ONE page of an official Hong Kong insurance product brochure.
Rules:
- Use only the page text below. Do not use outside insurance knowledge, other products, or assumptions.
- Every fact must quote its evidence verbatim from the page (<= 160 characters). No quote, no fact.
- Use only these fields: {fields}.
- Keep numbers numeric, keep currencies with amounts, and put conditions (premium term, region, option, age)
  in "conditions" instead of merging them into one value.
- If the page is ambiguous, out of order, or silent on a field, output nothing for it.
Return JSON: {{"facts": [{{"field", "value", "conditions", "page", "evidence"}}]}}

Page {page} of {filename}:
<<<PAGE
{text}
PAGE>>>"""


def build_prompt(filename, page, text):
    return PROMPT.format(fields=", ".join(sorted(FIELD_CATEGORY)), page=page, filename=filename, text=text)


class DisabledNormalizer:
    name = "disabled"

    def propose(self, filename, pages):
        return []


class FixtureNormalizer:
    name = "fixture"

    def __init__(self, path):
        self.proposals = json.loads(Path(path).read_text(encoding="utf-8"))

    def propose(self, filename, pages):
        return [item for item in self.proposals.get("facts", []) if item.get("filename", filename) == filename]


def to_facts(proposals, filename):
    """Untrusted proposals → fact dicts for validation (never trusted as-is)."""
    facts = []
    for item in proposals:
        facts.append({
            "field": item.get("field"),
            "category": FIELD_CATEGORY.get(item.get("field")),
            "value": item.get("value"),
            "conditions": item.get("conditions") or {},
            "source": {"filename": filename, "page": item.get("page"), "section": item.get("section")},
            "evidence": item.get("evidence"),
            "extraction_method": "ai",
            "confidence": "low" if item.get("confidence") == "low" else "medium",
            "review_status": REVIEW_STATUS,
            "notes": "AI normalisation; verify against the evidence",
        })
    return facts
