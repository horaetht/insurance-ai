import copy
import json
import shutil
import tempfile
import unittest
from unittest import mock
from pathlib import Path

from scripts.product_ingestion.manulife import taxonomy
from scripts.product_ingestion.manulife.manifest import load_manifest, main, validate_manifest
from scripts.validate_data import ROOT

PAGE = "https://www.manulife.com.hk/zh-hk/individual/products/life/life-protection/synthetic-protector.html"
PDF_URL = "https://www.manulife.com.hk/content/dam/insurance/hk/zh-hk/documents/products/synthetic.pdf"


def manifest(**product_overrides):
    product = {
        "product_name_zh_hk": "合成測試終身保",
        "product_name_en_hk": "Synthetic Protector",
        "category": "life",
        "subcategory": "life_protection",
        "product_page_url": PAGE,
        "documents": [{"filename": "synthetic.pdf", "document_type": "product_brochure", "source_url": PDF_URL}],
    }
    product.update(product_overrides)
    return {"schema_version": 1,
            "insurer": {"slug": "manulife-hk", "name_en": "Manulife Hong Kong", "name_zh_hk": "宏利香港"},
            "products": [product]}


class ManifestTests(unittest.TestCase):
    def errors(self, value, import_dir=None):
        return validate_manifest(value, import_dir).errors

    def test_valid(self):
        result = validate_manifest(manifest())
        self.assertEqual((result.errors, result.warnings), ([], []))
        self.assertEqual(list(result.documents()), ["synthetic.pdf"])

    def test_committed_manifest_is_valid(self):
        result = load_manifest(ROOT / "data/import/manulife/manifest.json")
        self.assertEqual(result.errors, [])
        self.assertEqual(sorted(result.documents()), [
            "advance-0-ded-policy-provision-current.pdf", "advance-22800-ded-policy-provision-current.pdf",
            "deluxe-0-ded-policy-provision-current.pdf",
            "genesis-centurion.pdf", "goldenstart.pdf", "manu-term.pdf", "manulife-bright-care-pro.pdf",
            "manupremier-protector.pdf", "smart-0-ded-policy-provision-current.pdf", "universal-life.pdf",
            "vhis-supreme-leaflet.pdf"])  # pilot 3 + #29 cross-category 4 brochures + #34 VHIS policy provisions 4
        self.assertEqual(result.warnings, [])

    def test_schema_and_insurer(self):
        bad = manifest()
        bad["schema_version"] = 2
        self.assertIn("schema_version must be 1", self.errors(bad))
        bad = manifest()
        bad["insurer"]["slug"] = "other-insurer"
        self.assertIn("insurer.slug must be 'manulife-hk'", self.errors(bad))

    def test_invalid_category_and_subcategory(self):
        self.assertIn("unknown category 'savings'", self.errors(manifest(category="savings"))[0])
        self.assertIn("unknown subcategory '人壽保障'", self.errors(manifest(subcategory="人壽保障"))[0])
        self.assertIn("belongs to 'health'", self.errors(manifest(subcategory="vhis"))[0])

    def test_unclassified_is_allowed_with_warning(self):
        result = validate_manifest(manifest(category="other", subcategory=None))
        self.assertEqual(result.errors, [])
        self.assertIn("category/subcategory not classified", result.warnings[0])

    def test_names(self):
        self.assertIn("needs product_name_zh_hk or product_name_en_hk",
                      self.errors(manifest(product_name_zh_hk=None, product_name_en_hk=" "))[0])
        self.assertEqual(self.errors(manifest(product_name_en_hk=None)), [])

    def test_duplicate_filenames(self):
        documents = [{"filename": "a.pdf", "document_type": "product_brochure", "source_url": None},
                     {"filename": "A.PDF", "document_type": "policy_provisions", "source_url": None}]
        self.assertIn("already listed in the same product", self.errors(manifest(documents=documents))[0])
        two = manifest()
        two["products"].append(copy.deepcopy(two["products"][0]))
        self.assertIn("already listed in products[0]", self.errors(two)[0])

    def test_document_type_and_filename(self):
        self.assertIn("document_type must be one of", self.errors(manifest(
            documents=[{"filename": "a.pdf", "document_type": "marketing", "source_url": None}]))[0])
        for filename in ("../a.pdf", "dir/a.pdf", "a.txt", None):
            self.assertIn("plain *.pdf name", self.errors(manifest(
                documents=[{"filename": filename, "document_type": "other", "source_url": None}]))[0], filename)

    def test_non_manulife_urls_are_rejected(self):
        for url in ("https://www.example.com/a.pdf", "https://www.manulife.com.hk.evil.example/a.pdf",
                    "http://www.manulife.com.hk/a.pdf", "javascript:alert(1)"):
            errors = self.errors(manifest(documents=[{"filename": "a.pdf", "document_type": "other", "source_url": url}]))
            self.assertIn("source_url: must be an https URL on www.manulife.com.hk", errors[0], url)
        self.assertIn("product_page_url: must be", self.errors(manifest(product_page_url="https://example.com/p.html"))[0])
        self.assertIn("not a product page URL",
                      self.errors(manifest(product_page_url="https://www.manulife.com.hk/zh-hk/individual/products.html"))[0])

    def test_missing_urls_are_warnings_needing_manual_entry(self):
        result = validate_manifest(manifest(product_page_url=None, documents=[
            {"filename": "a.pdf", "document_type": "product_brochure", "source_url": None}]))
        self.assertEqual(result.errors, [])
        self.assertEqual(len(result.warnings), 2)
        self.assertTrue(all("needs manual entry" in warning for warning in result.warnings))

    def test_category_cross_checked_with_url(self):
        url = "https://www.manulife.com.hk/zh-hk/individual/products/health/critical-illness/x.html"
        result = validate_manifest(manifest(product_page_url=url))
        self.assertIn("category differs from the product page URL (health/critical_illness)", result.warnings[0])

    def test_unknown_keys(self):
        self.assertIn("unknown keys ['premium']", self.errors(manifest(premium=100))[0])

    def test_missing_and_unlisted_files(self):
        directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, directory)
        (directory / "unlisted.pdf").write_bytes(b"%PDF-1.7")
        result = validate_manifest(manifest(), directory)
        self.assertEqual((result.missing_files, result.unlisted_files), (["synthetic.pdf"], ["unlisted.pdf"]))
        path = directory / "manifest.json"
        path.write_text(json.dumps(manifest()), encoding="utf-8")
        with mock.patch("builtins.print"):
            self.assertEqual(main([str(path), "--import-dir", str(directory)]), 1)
            (directory / "synthetic.pdf").write_bytes(b"%PDF-1.7")
            self.assertEqual(main([str(path), "--import-dir", str(directory)]), 0)

    def test_unreadable_manifest(self):
        directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, directory)
        (directory / "manifest.json").write_text("{not json", encoding="utf-8")
        self.assertIn("cannot read manifest", load_manifest(directory / "manifest.json").errors[0])


class TaxonomyTests(unittest.TestCase):
    def test_codes_are_machine_readable(self):
        for code in [*taxonomy.CATEGORIES, *taxonomy.SUBCATEGORY_CODES]:
            self.assertRegex(code, r"^[a-z][a-z_]*$")
        self.assertEqual(taxonomy.SUBCATEGORIES["vhis"], ("health", "自願醫保計劃"))
        self.assertEqual(taxonomy.from_url_segment("life-protection"), "life_protection")
        self.assertIsNone(taxonomy.from_url_segment("guaranteed-returns"))


if __name__ == "__main__":
    unittest.main()
