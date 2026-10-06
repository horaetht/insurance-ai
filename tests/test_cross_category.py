import hashlib
import shutil
import tempfile
import unittest
from pathlib import Path

from scripts.product_ingestion.fetch import HttpFetcher, TransportError
from scripts.product_ingestion.manulife.manifest import validate_manifest
from scripts.product_ingestion.manulife.parser import (
    classify_document, is_promotional_url, parse_product_page, product_path_info,
)
from tests.test_manulife_manifest import manifest

BASE = "https://www.manulife.com.hk/zh-hk/individual/products/"
DOCS = "https://www.manulife.com.hk/content/dam/insurance/hk/zh-hk/documents/"
ROBOTS = "https://www.manulife.com.hk/robots.txt"


class ProductPageUrlTests(unittest.TestCase):
    def page_errors(self, url):
        return [e for e in validate_manifest(manifest(product_page_url=url)).errors if "product_page_url" in e]

    def test_variable_depth_product_pages_are_valid(self):
        for url, expected in {
            BASE + "health/vhis/voluntary-health-insurance-scheme/synthetic-vhis-flexi-plan.html":
                ("health", "vhis", "synthetic-vhis-flexi-plan"),
            BASE + "life/life-protection/synthetic-term.html": ("life", "life-protection", "synthetic-term"),
            BASE + "save/savings/synthetic-saver.html": ("save", "savings", "synthetic-saver"),
            BASE + "health/synthetic-care.html": ("health", None, "synthetic-care"),
        }.items():
            info = product_path_info(url.replace("https://www.manulife.com.hk", ""))
            self.assertEqual((info["category"], info["subcategory"], info["slug"]), expected, url)
            self.assertEqual(self.page_errors(url), [], url)

    def test_invalid_product_pages(self):
        for url in (
            "https://www.example.com/zh-hk/individual/products/life/life-protection/x.html",  # not Manulife
            "https://www.manulife.com.hk.evil.example/zh-hk/individual/products/life/x/y.html",
            "http://www.manulife.com.hk/zh-hk/individual/products/life/life-protection/x.html",  # not https
            "https://www.manulife.com.hk/zh-hk/individual/claims/life/x.html",  # outside the product tree
            "https://www.manulife.com.hk/zh-hk/individual/products.html",  # the index itself
            "https://www.manulife.com.hk/zh-hk/individual/products/health.html",  # category landing page
            "https://www.manulife.com.hk/zh-hk/individual/products/health/.html",  # empty terminal component
            "https://www.manulife.com.hk/zh-hk/individual/products/health/vhis/",  # no .html terminal
            "https://www.manulife.com.hk/zh-hk/individual/products/health/vhis/x.pdf",
            "https://www.manulife.com.hk/zh-hk/individual/products/health/vhis/-bad-.html",
            "https://www.manulife.com.hk/zh-hk/individual/products/a/b/c/d/e/f/x.html",  # deeper than the site uses
        ):
            self.assertTrue(self.page_errors(url), url)


class PromotionalDocumentTests(unittest.TestCase):
    def test_promotional_path_is_never_a_product_brochure(self):
        promo = DOCS + "promotions/synthetic-2pay-offer-leaflet.pdf"
        self.assertTrue(is_promotional_url(promo))
        for anchor in ("下載合成計劃（2年保費繳付期）單張", "Product Leaflet", "產品小冊子", None):
            self.assertEqual(classify_document(anchor, promo), ("other", "promotional_path"), anchor)

    def test_non_promotional_documents_are_unaffected(self):
        brochure = DOCS + "products/save/synthetic-saver.pdf"
        self.assertFalse(is_promotional_url(brochure))
        self.assertEqual(classify_document("下載產品小冊子", brochure)[0], "product_brochure")
        self.assertFalse(is_promotional_url(DOCS + "products/save/promotions-history.pdf"))  # segment, not substring

    def test_product_page_marks_promotional_links(self):
        html = (f'<h1>合成儲蓄計劃</h1><a href="{DOCS}products/save/synthetic-saver.pdf">下載產品小冊子</a>'
                f'<a href="{DOCS}promotions/synthetic-offer.pdf">下載優惠單張</a>')
        product = parse_product_page(html, BASE + "save/savings/synthetic-saver.html")
        self.assertEqual([(d["document_type"], d["promotional"]) for d in product["documents"]],
                         [("product_brochure", False), ("other", True)])

    def test_reference_to_this_policys_provisions_is_not_a_self_reference(self):
        from scripts.product_ingestion.manulife.parser import self_reference_types
        brochure = "本產品單張只提供該產品之一般資料。本公司已根據本保單條款給予嚴重危疾賠償。"
        self.assertEqual(self_reference_types(brochure), {"product_brochure": "本產品單張"})
        self.assertEqual(self_reference_types("方會按照本保單條款批核"), {})

    def test_manifest_refuses_a_promotional_product_brochure(self):
        promo = DOCS + "promotions/synthetic-offer.pdf"
        errors = validate_manifest(manifest(documents=[
            {"filename": "offer.pdf", "document_type": "product_brochure", "source_url": promo}])).errors
        self.assertIn("a promotional document cannot be the product_brochure", errors[0])
        for document_type in ("other", "supplementary_leaflet"):
            self.assertEqual(validate_manifest(manifest(documents=[
                {"filename": "offer.pdf", "document_type": document_type, "source_url": promo}])).errors, [])


class FakeTransport:
    def __init__(self, responses):
        self.responses, self.calls = responses, []

    def __call__(self, url, headers, timeout, max_bytes):
        self.calls.append((url, headers["Accept"], max_bytes))
        item = self.responses.get(url, (404, {}, b""))
        if isinstance(item, Exception):
            raise item
        return item


class DownloadTests(unittest.TestCase):
    PDF = DOCS + "products/save/synthetic.pdf"
    BODY = b"%PDF-1.7\nsynthetic\n%%EOF\n"

    def setUp(self):
        self.directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.directory)

    def download(self, responses, url=None, existing=None):
        target = self.directory / "synthetic.pdf"
        if existing is not None:
            target.write_bytes(existing)
        transport = FakeTransport({ROBOTS: (404, {}, b""), **responses})
        fetcher = HttpFetcher(transport=transport, sleep=lambda s: None, monotonic=lambda: 0.0)
        return fetcher.download_pdf(url or self.PDF, target), target, transport

    def test_success_writes_the_file_and_hash(self):
        result, target, transport = self.download({self.PDF: (200, {"Content-Type": "application/pdf"}, self.BODY)})
        self.assertTrue(result.ok)
        self.assertEqual((result.sha256, result.size), (hashlib.sha256(self.BODY).hexdigest(), len(self.BODY)))
        self.assertEqual(target.read_bytes(), self.BODY)
        self.assertEqual(transport.calls[-1][1], "application/pdf")
        self.assertFalse(target.with_suffix(".pdf.part").exists())

    def test_refusals(self):
        cases = {
            "not_pdf": {self.PDF: (200, {"Content-Type": "text/html"}, b"<html>Access Denied</html>")},
            "empty": {self.PDF: (200, {"Content-Type": "application/pdf"}, b"")},
            "http_403": {self.PDF: (403, {}, b"")},
            "network_error": {self.PDF: TransportError("timeout")},
        }
        for expected, responses in cases.items():
            result, target, _ = self.download(responses)
            self.assertTrue(result.error.startswith(expected), (expected, result.error))
            self.assertFalse(target.exists(), expected)

    def test_off_domain_and_http_are_never_requested(self):
        for url in ("https://www.example.com/x.pdf", self.PDF.replace("https://", "http://")):
            result, _, transport = self.download({}, url=url)
            self.assertEqual((result.error, transport.calls), ("off_domain", []))

    def test_never_overwrites_a_different_existing_file(self):
        result, target, _ = self.download({self.PDF: (200, {}, self.BODY)}, existing=b"%PDF-1.7 older copy")
        self.assertTrue(result.error.startswith("exists_with_different_content"))
        self.assertEqual(target.read_bytes(), b"%PDF-1.7 older copy")
        result, target, _ = self.download({self.PDF: (200, {}, self.BODY)}, existing=self.BODY)
        self.assertTrue(result.ok)


if __name__ == "__main__":
    unittest.main()
