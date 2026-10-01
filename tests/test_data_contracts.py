import copy
import unittest
from scripts.validate_data import load, validate_catalog, validate_client


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.product = load("data/templates/product.template.json")
        self.source = load("data/templates/source.template.json")
        self.fact = load("data/templates/fact.template.json")
        self.client = load("data/examples/client.synthetic.json")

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


if __name__ == "__main__":
    unittest.main()
