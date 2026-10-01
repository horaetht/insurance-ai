import copy
import json
import unittest
from scripts.validate_data import (DRAFT_LABEL, REVIEW_DOCS, ROOT, load, validate_catalog, validate_client,
                                   validate_examples, validate_form_fields, validate_review_doc)


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.product = load("data/templates/product.template.json")
        self.source = load("data/templates/source.template.json")
        self.fact = load("data/templates/fact.template.json")
        self.client = load("data/examples/client.synthetic.json")
        self.examples = [json.loads(path.read_text(encoding="utf-8"))
                         for path in sorted((ROOT / "data/examples").glob("*.json"))]

    def catalog(self):
        validate_catalog([self.product], [self.source], [self.fact])

    def known_fact(self):
        self.source.update(document_type="synthetic-test", official_url="https://example.com/synthetic",
                           document_version="test-v1", retrieved_at="2026-10-01")
        self.fact.update(field="synthetic_limit", value=0, status="pending", page_or_section="test section")

    def test_unknown_is_not_zero(self):
        self.fact["value"] = 0
        with self.assertRaisesRegex(ValueError, "null value"):
            self.catalog()

    def test_known_zero_is_valid_with_provenance(self):
        self.known_fact()
        self.catalog()

    def test_known_fact_requires_location(self):
        self.known_fact()
        self.fact["page_or_section"] = None
        with self.assertRaisesRegex(ValueError, "source location"):
            self.catalog()

    def test_source_cannot_belong_to_another_product(self):
        self.source["product_id"] = "another-product"
        with self.assertRaisesRegex(ValueError, "does not match"):
            self.catalog()

    def test_verification_requires_reviewer(self):
        self.known_fact()
        self.fact["status"] = "verified"
        with self.assertRaisesRegex(ValueError, "reviewer"):
            self.catalog()

    def test_duplicate_source_ids_rejected(self):
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            validate_catalog([self.product], [self.source, copy.deepcopy(self.source)], [self.fact])

    def test_client_unknown_and_confirmed_empty_are_distinct(self):
        validate_client(self.client)
        self.assertIsNone(self.client["existing_coverage"])
        self.client["existing_coverage"] = []
        validate_client(self.client)

    def test_real_client_marker_rejected(self):
        self.client["synthetic"] = False
        with self.assertRaisesRegex(ValueError, "Only synthetic"):
            validate_client(self.client)

    def test_nested_direct_identifier_rejected(self):
        self.client["existing_coverage"] = [{"policy_number": "synthetic-but-disallowed"}]
        with self.assertRaisesRegex(ValueError, "identifier"):
            validate_client(self.client)

    def test_negative_budget_rejected(self):
        self.client["annual_premium_budget"] = -1
        with self.assertRaisesRegex(ValueError, "nonnegative"):
            validate_client(self.client)

    def test_coverage_item_requires_fields(self):
        self.client["existing_coverage"] = [{"coverage_type": "團體住院醫療"}]
        with self.assertRaisesRegex(ValueError, "Missing fields"):
            validate_client(self.client)

    def test_unknown_scenario_rejected(self):
        self.client["scenarios"] = ["high_commission"]
        with self.assertRaisesRegex(ValueError, "scenario"):
            validate_client(self.client)

    def test_draft_requires_pending_review_label(self):
        self.client["draft_analysis"]["label"] = "經理已確認"
        with self.assertRaisesRegex(ValueError, "草稿，待經理覆核"):
            validate_client(self.client)

    def test_draft_cannot_carry_reviewer(self):
        self.client["draft_analysis"]["reviewed_by"] = "synthetic-manager"
        with self.assertRaisesRegex(ValueError, "cannot carry"):
            validate_client(self.client)

    def test_manager_reviewed_requires_reviewer(self):
        self.client["draft_analysis"]["status"] = "manager_reviewed"
        with self.assertRaisesRegex(ValueError, "reviewer"):
            validate_client(self.client)

    def test_analysis_rejects_premium_field(self):
        self.client["draft_analysis"]["premium"] = 12000
        with self.assertRaisesRegex(ValueError, "documented fields"):
            validate_client(self.client)

    def test_analysis_rejects_percentages(self):
        self.client["draft_analysis"]["candidate_directions"] = [
            {"direction": "儲蓄類別", "reason": "預期回報 5%"}]
        with self.assertRaisesRegex(ValueError, "percentages"):
            validate_client(self.client)

    def test_examples_meet_count_and_scenario_coverage(self):
        validate_examples(self.examples)
        with self.assertRaisesRegex(ValueError, "At least 10"):
            validate_examples(self.examples[:9])

    def test_examples_must_cover_every_scenario(self):
        examples = copy.deepcopy(self.examples)
        for client in examples:
            client["scenarios"] = [tag for tag in client["scenarios"] if tag != "retirement"] or ["low_risk"]
        with self.assertRaisesRegex(ValueError, "retirement"):
            validate_examples(examples)

    def test_review_docs_require_draft_label(self):
        for doc in REVIEW_DOCS:
            text = (ROOT / doc).read_text(encoding="utf-8")
            validate_review_doc(text, doc)
            with self.assertRaisesRegex(ValueError, DRAFT_LABEL):
                validate_review_doc(text.replace(DRAFT_LABEL, "經理已確認"), doc)

    def test_review_docs_reject_percentages(self):
        with self.assertRaisesRegex(ValueError, "percentages"):
            validate_review_doc(f"> {DRAFT_LABEL}\n預期回報 5%", "doc")

    def test_form_covers_every_client_field(self):
        template = load("data/templates/client.template.json")
        form = (ROOT / REVIEW_DOCS[0]).read_text(encoding="utf-8")
        validate_form_fields(form, template)
        with self.assertRaisesRegex(ValueError, "loss_capacity"):
            validate_form_fields(form.replace("`loss_capacity`", ""), template)
        with self.assertRaisesRegex(ValueError, "new_field"):
            validate_form_fields(form, {**template, "new_field": None})

    def test_form_offers_unknown_only_for_nullable_fields(self):
        template = load("data/templates/client.template.json")
        form = (ROOT / REVIEW_DOCS[0]).read_text(encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "currency"):
            validate_form_fields(form + "\n金額幣種 `currency`：☐ HKD　☐ 未知", template)
        with self.assertRaisesRegex(ValueError, "goals"):
            validate_form_fields(form + "\n| 保障目標 `goals` | ＿＿＿ | ☐ |", template)


if __name__ == "__main__":
    unittest.main()
