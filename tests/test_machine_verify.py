import hashlib
import importlib.util
import shutil
import tempfile
import unittest
from pathlib import Path

from scripts.product_ingestion.facts.machine_verify import normalise, numbers_in, verify
from tests.pdf_builder import build_pdf

needs_pypdf = unittest.skipUnless(importlib.util.find_spec("pypdf"), "pypdf not installed: pip install -r requirements.txt")

# Synthetic brochure: invented product and wording, never a real insurer document.
URL = "https://www.manulife.com.hk/content/dam/synthetic/synthetic.pdf"
PAGES = [["計劃概覽"], ["投保年齡 18 – 65歲", "保單貨幣 美元", "最低名義金額 20,000美元"]]


def fact(value, text, page=2, **extra):
    base = {
        "fact_id": "f1", "product_slug": "synthetic", "fact_type": "entry_age", "value": value, "conditions": {},
        "confidence": "high", "review_status": "needs_review", "source_authority": "product_summary",
        "requires_policy_confirmation": False, "conflicts_with": [],
        "evidence": [{"page_number": page, "evidence_text": text, "source_url": URL, "sha256": SHA, "document_type": "product_brochure", "active": True}],
    }
    base.update(extra)
    return base


SHA = None


@needs_pypdf
class MachineVerifyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        global SHA
        cls.directory = Path(tempfile.mkdtemp())
        data = build_pdf(PAGES)
        (cls.directory / "synthetic.pdf").write_bytes(data)
        SHA = hashlib.sha256(data).hexdigest()
        cls.manifest = {"products": [{"documents": [{"filename": "synthetic.pdf"}]}]}

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.directory)

    def run_one(self, item):
        return verify({"facts": [item]}, self.manifest, self.directory)["facts"][0]

    def test_consistent_fact(self):
        result = self.run_one(fact({"min": {"value": 18, "unit": "years"}, "max": {"value": 65, "unit": "years"}}, "投保年齡 18 – 65歲"))
        self.assertEqual(result["verdict"], "machine_consistent", result)
        self.assertEqual(result["reasons"], [])

    def test_text_on_wrong_page_or_missing(self):
        self.assertIn("evidence_text_not_on_page", self.run_one(fact({"min": {"value": 18}}, "投保年齡 18 – 65歲", page=1))["reasons"])
        self.assertIn("page_not_found", self.run_one(fact({"min": {"value": 18}}, "投保年齡 18 – 65歲", page=9))["reasons"])

    def test_value_numbers_must_appear_in_evidence(self):
        result = self.run_one(fact({"min": {"value": 18}, "max": {"value": 70}}, "投保年齡 18 – 65歲"))
        self.assertEqual(result["verdict"], "needs_attention")
        self.assertEqual(result["missing_numbers"], ["70"])
        thousands = self.run_one(fact({"amount": 20000, "currency": "USD"}, "最低名義金額 20,000美元", fact_type="minimum_nominal_amount"))
        self.assertEqual(thousands["verdict"], "machine_consistent", thousands)

    def test_document_checks(self):
        bad_sha = fact({"min": {"value": 18}}, "投保年齡 18 – 65歲")
        bad_sha["evidence"][0]["sha256"] = "0" * 64
        self.assertIn("sha256_mismatch", self.run_one(bad_sha)["reasons"])
        mirror = fact({"min": {"value": 18}}, "投保年齡 18 – 65歲")
        mirror["evidence"][0]["source_url"] = "https://mirror.example.test/synthetic.pdf"
        self.assertEqual(self.run_one(mirror)["reasons"], ["source_not_official"])
        self.assertIn("no_evidence", self.run_one(fact({"min": {"value": 18}}, "x", evidence=[]))["reasons"])

    def test_gate_conflict_and_conditions(self):
        pending = self.run_one(fact({"min": {"value": 18}}, "投保年齡 18 – 65歲", requires_policy_confirmation=True))
        self.assertIn("policy_confirmation_pending", pending["reasons"])
        self.assertIn("unresolved_conflict", self.run_one(fact({"min": {"value": 18}}, "投保年齡 18 – 65歲", conflicts_with=["f2"]))["reasons"])
        conditional = self.run_one(fact({"min": {"value": 18}}, "投保年齡 18 – 65歲", conditions={"plan": "x"}))
        self.assertEqual(conditional["reasons"], ["conditional"])
        self.assertEqual(conditional["verdict"], "machine_consistent")  # a condition is the reviewer's to read, not a defect

    def test_unreadable_cid_page_needs_visual_check(self):
        directory = Path(tempfile.mkdtemp())
        try:
            data = build_pdf(PAGES, cns1_without_unicode=True)
            (directory / "synthetic.pdf").write_bytes(data)
            item = fact({"min": {"value": 18}}, "投保年齡 18 – 65歲")
            item["evidence"][0]["sha256"] = hashlib.sha256(data).hexdigest()
            result = verify({"facts": [item]}, self.manifest, directory)["facts"][0]
            self.assertIn("needs_visual_check", result["reasons"])
            self.assertEqual(result["verdict"], "needs_attention")
        finally:
            shutil.rmtree(directory)

    def test_summary_never_claims_approval(self):
        report = verify({"facts": [fact({"min": {"value": 18}}, "投保年齡 18 – 65歲")]}, self.manifest, self.directory)
        self.assertIn("Not a review decision", report["notice"])
        self.assertEqual(report["totals"], {"machine_consistent": 1})
        self.assertNotIn("approved", {f["verdict"] for f in report["facts"]})


class HelpersTest(unittest.TestCase):
    def test_numbers_and_normalise(self):
        self.assertEqual(numbers_in({"a": 1.0, "b": [2.5, True, None], "c": "10_years"}), ["1", "2.5", "10"])
        self.assertEqual(normalise("１８ – 65 歲，"), "18-65歲,")


if __name__ == "__main__":
    unittest.main()
