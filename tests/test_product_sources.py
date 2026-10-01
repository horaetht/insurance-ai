import copy
import json
import unittest
from scripts.validate_products import (MANIFEST_PATH, STAGING_DIR, load_bundles, load_reviewers,
                                       validate_catalog_bundles, validate_manifest, validate_staging,
                                       validate_staging_bundle)

REVIEWERS = frozenset({"manager-01"})


def second_version(bundle, version="MKTPP999C (01/2027)", sha="f" * 64):
    """Add a second, different document version of the same product to a bundle."""
    product = bundle["product"]
    source = copy.deepcopy(bundle["sources"][0])
    source.update(source_id=source["source_id"] + "-v2", document_version=version, sha256=sha)
    bundle["sources"].append(source)
    product["source_ids"].append(source["source_id"])
    return source


class StagingTests(unittest.TestCase):
    def setUp(self):
        self.bundles = load_bundles(STAGING_DIR)
        self.bundle = copy.deepcopy(next(b for b in self.bundles if b["product"]["product_id"] == "manulife-hk-manucentury"))
        self.fact = next(f for f in self.bundle["facts"] if f["field"] == "issue_age")

    def test_committed_staging_data_is_valid(self):
        self.assertEqual(len(self.bundles), 10)
        validate_staging(self.bundles, json.loads(MANIFEST_PATH.read_text(encoding="utf-8")), load_reviewers())

    def test_all_extracted_facts_stay_pending_without_reviewer(self):
        for bundle in self.bundles:
            self.assertEqual(bundle["product"]["sales_status"], "unknown")
            for fact in bundle["facts"]:
                self.assertIn(fact["status"], {"pending", "unknown"})  # nothing verified yet
                self.assertIsNone(fact["reviewed_by"])

    def test_reviewer_on_extracted_fact_rejected(self):
        self.fact["reviewed_by"] = "someone"
        with self.assertRaisesRegex(ValueError, "reviewer"):
            validate_staging_bundle(self.bundle)

    def test_verified_needs_reviewer_and_date(self):
        self.fact["status"] = "verified"
        with self.assertRaisesRegex(ValueError, "reviewer and review date"):
            validate_staging_bundle(self.bundle, REVIEWERS)

    def test_verified_needs_designated_reviewer(self):
        self.bundle["sources"][0]["page_integrity"]["status"] = "confirmed_complete"
        self.fact.update(status="verified", reviewed_by="someone-else", reviewed_at="2026-10-02")
        with self.assertRaisesRegex(ValueError, "designated reviewer"):
            validate_staging_bundle(self.bundle, REVIEWERS)

    def test_verified_blocked_until_page_integrity_confirmed(self):
        self.fact.update(status="verified", reviewed_by="manager-01", reviewed_at="2026-10-02")
        with self.assertRaisesRegex(ValueError, "page integrity"):
            validate_staging_bundle(self.bundle, REVIEWERS)

    def test_fact_verified_by_designated_reviewer_on_complete_source(self):
        self.bundle["sources"][0]["page_integrity"]["status"] = "confirmed_complete"
        self.fact.update(status="verified", reviewed_by="manager-01", reviewed_at="2026-10-02")
        validate_staging_bundle(self.bundle, REVIEWERS)

    def test_committed_reviewer_list_is_empty(self):
        self.assertEqual(load_reviewers(), frozenset())

    def test_invalid_page_integrity_rejected(self):
        self.bundle["sources"][0]["page_integrity"] = {"status": "looks_fine", "evidence": ["x"]}
        with self.assertRaisesRegex(ValueError, "page_integrity"):
            validate_staging_bundle(self.bundle)

    def test_sales_status_cannot_be_inferred_from_document_date(self):
        self.bundle["product"]["sales_status"] = "active"
        with self.assertRaisesRegex(ValueError, "sales_status"):
            validate_staging_bundle(self.bundle)

    def test_pdf_page_must_exist_in_source(self):
        self.fact["pdf_page"] = 99
        with self.assertRaisesRegex(ValueError, "pdf_page"):
            validate_staging_bundle(self.bundle)

    def test_known_fact_needs_section(self):
        self.fact["section"] = ""
        with self.assertRaisesRegex(ValueError, "section"):
            validate_staging_bundle(self.bundle)

    def test_unknown_fact_cannot_hold_a_value(self):
        unknown = next(f for f in self.bundle["facts"] if f["status"] == "unknown")
        unknown["value"] = "0"
        with self.assertRaisesRegex(ValueError, "null value"):
            validate_staging_bundle(self.bundle)

    def test_premium_and_return_fields_rejected(self):
        for field in ["premium_rate", "irr", "underwriting_decision", "suitability_score"]:
            bundle = copy.deepcopy(self.bundle)
            bundle["facts"][0]["field"] = field
            with self.assertRaisesRegex(ValueError, "not an allowed product fact"):
                validate_staging_bundle(bundle)

    def test_official_url_requires_human_match(self):
        source = self.bundle["sources"][0]
        source["official_url"] = "https://www.manulife.com.hk/example.pdf"
        with self.assertRaisesRegex(ValueError, "stays null"):
            validate_staging_bundle(self.bundle)
        source["official_url_status"] = "matched"
        with self.assertRaisesRegex(ValueError, "who verified"):
            validate_staging_bundle(self.bundle)

    def test_candidate_urls_must_be_marked_unverified(self):
        self.bundle["sources"][0]["candidate_official_urls"][0]["verified"] = True
        with self.assertRaisesRegex(ValueError, "verified=false"):
            validate_staging_bundle(self.bundle)

    def test_source_requires_file_hash(self):
        self.bundle["sources"][0]["sha256"] = None
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            validate_staging_bundle(self.bundle)


class MultiFileTests(unittest.TestCase):
    def setUp(self):
        self.bundles = copy.deepcopy(load_bundles(STAGING_DIR))

    def test_identical_file_imported_twice_rejected(self):
        self.bundles[1]["sources"][0]["sha256"] = self.bundles[0]["sources"][0]["sha256"]
        with self.assertRaisesRegex(ValueError, "Duplicate file"):
            validate_staging(self.bundles)

    def test_same_product_under_two_ids_rejected(self):
        copy_bundle = copy.deepcopy(self.bundles[0])
        old_id = copy_bundle["product"]["product_id"]
        new_id = old_id + "-copy"
        copy_bundle["product"]["product_id"] = new_id
        for item in copy_bundle["sources"] + copy_bundle["facts"]:
            item["product_id"] = new_id
        for source in copy_bundle["sources"]:
            source["source_id"] += "-copy"
            source["sha256"] = "e" * 64
        copy_bundle["product"]["source_ids"] = [s["source_id"] for s in copy_bundle["sources"]]
        for fact in copy_bundle["facts"]:
            fact["fact_id"] += "-copy"
            fact["source_id"] += "-copy"
        with self.assertRaisesRegex(ValueError, "Possible duplicate product"):
            validate_staging(self.bundles + [copy_bundle])

    def test_duplicate_ids_across_files_rejected(self):
        self.bundles[1]["facts"][0]["fact_id"] = self.bundles[0]["facts"][0]["fact_id"]
        with self.assertRaisesRegex(ValueError, "Duplicate identifier"):
            validate_staging(self.bundles)


class ManifestTests(unittest.TestCase):
    def setUp(self):
        self.bundles = load_bundles(STAGING_DIR)
        self.sources = [s for b in self.bundles for s in b["sources"]]
        self.manifest = copy.deepcopy(json.loads(MANIFEST_PATH.read_text(encoding="utf-8")))

    def test_eleven_uploads_are_ten_unique_files(self):
        validate_manifest(self.manifest, self.sources)
        self.assertEqual((self.manifest["uploads_reported"], self.manifest["unique_files"]), (11, 10))
        s03 = next(d for d in self.manifest["documents"] if d["inventory_id"] == "S03")
        self.assertEqual({u["upload_name"] for u in s03["reported_uploads"]}, {"Safari (8).pdf", "Safari (9).pdf"})
        self.assertEqual(s03["sha256"], "c4a94269bbed2aee937379e4e794549541b0878ce7d90999149d64a659755c9b")

    def test_inventory_ids_match_sources(self):
        ids = sorted(s["inventory_id"] for s in self.sources)
        self.assertEqual(ids, [f"S{i:02d}" for i in range(1, 11)])

    def test_manifest_hash_must_match_source(self):
        self.manifest["documents"][0]["sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "sha256 does not match"):
            validate_manifest(self.manifest, self.sources)

    def test_repeat_upload_with_other_hash_rejected(self):
        self.manifest["documents"][2]["reported_uploads"][1]["sha256"] = "1" * 64
        with self.assertRaisesRegex(ValueError, "different hash"):
            validate_manifest(self.manifest, self.sources)

    def test_upload_count_must_add_up(self):
        self.manifest["uploads_reported"] = 12
        with self.assertRaisesRegex(ValueError, "uploads_reported"):
            validate_manifest(self.manifest, self.sources)

    def test_duplicate_listed_as_separate_document_rejected(self):
        duplicate = copy.deepcopy(self.manifest["documents"][2])
        duplicate["inventory_id"] = "S11"
        self.manifest["documents"].append(duplicate)
        self.manifest["unique_files"] = 11
        with self.assertRaisesRegex(ValueError, "match staged sources"):
            validate_manifest(self.manifest, self.sources)


class VersionConflictTests(unittest.TestCase):
    def setUp(self):
        bundles = load_bundles(STAGING_DIR)
        self.bundle = copy.deepcopy(next(b for b in bundles if b["product"]["product_id"] == "manulife-hk-la-vie-2"))
        self.new_source = second_version(self.bundle)
        old = next(f for f in self.bundle["facts"] if f["field"] == "issue_age")
        self.new_fact = copy.deepcopy(old)
        self.new_fact.update(fact_id="la-vie-2-issue-age-v2", source_id=self.new_source["source_id"])
        self.bundle["facts"].append(self.new_fact)

    def test_matching_values_across_versions_pass(self):
        validate_staging_bundle(self.bundle)

    def test_differing_values_across_versions_must_be_declared(self):
        self.new_fact["value"] = "5年繳：15日至65歲"
        with self.assertRaisesRegex(ValueError, "undeclared version conflict on issue_age"):
            validate_staging_bundle(self.bundle)
        self.bundle["product"]["version_conflicts"].append({
            "field": "issue_age",
            "source_ids": [self.bundle["sources"][0]["source_id"], self.new_source["source_id"]],
            "status": "needs_review",
        })
        validate_staging_bundle(self.bundle)

    def test_conflict_cannot_be_marked_resolved_here(self):
        self.new_fact["value"] = "5年繳：15日至65歲"
        self.bundle["product"]["version_conflicts"].append({
            "field": "issue_age",
            "source_ids": [s["source_id"] for s in self.bundle["sources"]],
            "status": "resolved",
        })
        with self.assertRaisesRegex(ValueError, "invalid version conflict"):
            validate_staging_bundle(self.bundle)


class CatalogBoundaryTests(unittest.TestCase):
    def test_staging_bundle_cannot_pass_as_catalog(self):
        bundle = copy.deepcopy(load_bundles(STAGING_DIR)[0])
        with self.assertRaisesRegex(ValueError, "official_url"):
            validate_catalog_bundles([bundle])


if __name__ == "__main__":
    unittest.main()
