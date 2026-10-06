import json
import re
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request

from scripts.product_ingestion import fetch
from scripts.product_ingestion.fetch import FetchResult, HttpFetcher, OfflineFetcher, TransportError
from scripts.product_ingestion.manulife import discover as discover_module
from scripts.product_ingestion.manulife.discover import check_output, discover, main
from scripts.product_ingestion.manulife.parser import (
    DOCUMENT_TYPES, INDEX_URL, classify_document, parse_index, parse_product_page,
)
from scripts.product_ingestion.urls import canonicalize, is_allowed
from scripts.validate_data import ROOT

FIXTURES = ROOT / "tests/fixtures/manulife"
BASE = "https://www.manulife.com.hk"
SAVINGS = f"{BASE}/zh-hk/individual/products/save/savings/synthetic-savings-plan.html"
CI = f"{BASE}/zh-hk/individual/products/protect/critical-illness/synthetic-ci-plan.html"
MALFORMED = f"{BASE}/zh-hk/individual/products/protect/medical/synthetic-malformed-plan.html"
UNSAVED = f"{BASE}/zh-hk/individual/products/protect/accident/synthetic-unsaved-plan.html"
DOCS = f"{BASE}/content/dam/insurance/hk/zh-hk/documents/products"
NOW = datetime(2026, 10, 2, tzinfo=timezone.utc)


def fixture(name):
    return (FIXTURES / name).read_text(encoding="utf-8")


def run_offline():
    return discover(OfflineFetcher(FIXTURES), mode="offline", now=NOW)


class UrlTests(unittest.TestCase):
    def test_variants_canonicalize_to_one_url(self):
        variants = [
            SAVINGS,
            SAVINGS + "#overview",
            SAVINGS + "?utm_source=a&utm_medium=b",
            SAVINGS.replace("https://www.", "http://WWW."),
            SAVINGS.replace(".hk/", ".hk:443/"),
            "/zh-hk/individual/products/save/savings/./synthetic-savings-plan.html",
        ]
        self.assertEqual({canonicalize(url, BASE + "/") for url in variants}, {SAVINGS})

    def test_percent_encoding_and_query_order_are_normalised(self):
        self.assertEqual(canonicalize(f"{BASE}/a b.pdf"), canonicalize(f"{BASE}/a%20b.pdf"))
        self.assertEqual(canonicalize(f"{BASE}/x.pdf?b=2&a=1&gclid=z"), f"{BASE}/x.pdf?a=1&b=2")
        self.assertEqual(canonicalize(f"{BASE}/保單.pdf"), f"{BASE}/%E4%BF%9D%E5%96%AE.pdf")

    def test_non_web_links_are_dropped(self):
        for url in ("mailto:a@example.com", "javascript:void(0)", "tel:123", "", None, "https://[bad"):
            self.assertIsNone(canonicalize(url, BASE))

    def test_only_official_hosts_are_allowed(self):
        self.assertTrue(is_allowed(SAVINGS))
        self.assertTrue(is_allowed("https://manulife.com.hk/x"))
        for url in ("https://www.example.com/x", "https://www.manulife.com.hk.evil.example/x",
                    "https://eservice.manulife.com.hk/x", "http://www.manulife.com.hk/x",
                    canonicalize("https://www.manulife.com.hk@evil.example/x")):
            self.assertFalse(is_allowed(url), url)


class ClassificationTests(unittest.TestCase):
    def test_labels(self):
        cases = {
            ("產品單張", "x.pdf"): "product_brochure",
            ("Product Brochure", "x.pdf"): "product_brochure",
            ("保單條款", "x.pdf"): "policy_provisions",
            ("保費表", "x.pdf"): "premium_table",
            ("補充單張", "x.pdf"): "supplementary_leaflet",
            ("醫院名單", "x.pdf"): "hospital_list",
            ("服務條款", "x.pdf"): "service_terms",
            ("重要事實說明書", "x.pdf"): "regulatory_document",
            ("下載", "hospital-list.pdf"): "hospital_list",
            ("Download", "premium-table_2026.pdf"): "premium_table",
        }
        for (text, filename), expected in cases.items():
            self.assertEqual(classify_document(text, f"{DOCS}/{filename}")[0], expected, text)

    def test_unknown_or_ambiguous_is_other(self):
        for text in ("下載", "Download", "推廣活動條款及細則", "條款", None):
            self.assertEqual(classify_document(text, f"{DOCS}/SYN-001.pdf"), ("other", None), text)

    def test_basis_records_the_matching_signal(self):
        self.assertEqual(classify_document("下載", f"{DOCS}/a.pdf", "保單條款："),
                         ("policy_provisions", "surrounding_text:保單條款"))
        # The anchor text wins over a conflicting filename.
        self.assertEqual(classify_document("保費表", f"{DOCS}/brochure.pdf")[0], "premium_table")

    def test_document_types_match_the_migration(self):
        migrations = "".join(path.read_text(encoding="utf-8")
                             for path in sorted((ROOT / "supabase/migrations").glob("*.sql")))
        block = re.search(r"check \(document_type in \((.*?)\)\)", migrations, re.S).group(1)
        self.assertEqual(tuple(re.findall(r"'([a-z_]+)'", block)), DOCUMENT_TYPES)


class ParserTests(unittest.TestCase):
    def test_index_dedupes_and_ignores_external_category_and_other_language_links(self):
        result = parse_index(fixture("index.html"), INDEX_URL)
        self.assertEqual(result["product_urls"], [SAVINGS, CI, MALFORMED, UNSAVED])
        self.assertEqual(len(result["skipped_external"]), 3)
        self.assertTrue(all(not is_allowed(url) for url in result["skipped_external"]))

    def test_product_page_documents(self):
        product = parse_product_page(fixture("synthetic-savings-plan.html"), SAVINGS)
        self.assertEqual(product["name_zh_hk"], "合成儲蓄計劃")
        self.assertIsNone(product["name_en"])
        self.assertEqual(product["name_source"], "h1")
        self.assertEqual((product["slug"], product["category"], product["subcategory"]),
                         ("synthetic-savings-plan", "save", "savings"))
        self.assertEqual(product["alternate_urls"],
                         {"en": f"{BASE}/en/individual/products/save/savings/synthetic-savings-plan.html"})
        self.assertEqual(
            [(doc["document_type"], doc["language"]) for doc in product["documents"]],
            [("product_brochure", "zh-HK"), ("policy_provisions", "zh-HK"), ("premium_table", "zh-HK"),
             ("supplementary_leaflet", "zh-HK"), ("other", "en"), ("other", "zh-HK")],
        )
        self.assertEqual(product["documents"][1]["classification_basis"], "surrounding_text:保單條款")
        self.assertEqual(product["skipped_external"], ["https://cdn.example.net/files/synthetic.pdf"])
        self.assertEqual(product["warnings"], [])

    def test_fallbacks_and_neighbour_labels(self):
        product = parse_product_page(fixture("synthetic-ci-plan.html"), CI)
        self.assertEqual((product["name_zh_hk"], product["name_source"]), ("合成危疾計劃", "og:title"))
        self.assertEqual(
            [doc["document_type"] for doc in product["documents"]],
            ["hospital_list", "service_terms", "regulatory_document", "product_brochure", "other", "policy_provisions"],
        )
        # SYN-B sits after SYN-A in the same paragraph; it must not inherit "產品單張".
        self.assertIsNone(product["documents"][4]["classification_basis"])
        self.assertEqual(product["documents"][5]["title"], "Policy Provisions")

    def test_malformed_page_degrades_gracefully(self):
        product = parse_product_page(fixture("synthetic-malformed-plan.html"), MALFORMED)
        self.assertEqual([doc["document_type"] for doc in product["documents"]], ["policy_provisions"])
        for html in ("", "\x00\xff<<<>>>", "<a href='/x.pdf'>", "<html><h1></h1>"):
            result = parse_product_page(html, MALFORMED)
            self.assertIsInstance(result["warnings"], list)

    def test_empty_page_warns_instead_of_guessing(self):
        product = parse_product_page("<html><body></body></html>", SAVINGS)
        self.assertIsNone(product["name_zh_hk"])
        self.assertIn("name_not_found", product["warnings"])
        self.assertIn("no_documents_found", product["warnings"])


class DiscoverTests(unittest.TestCase):
    def test_normalised_output(self):
        output = run_offline()
        check_output(output)
        self.assertEqual(output["insurer"], {"slug": "manulife-hk", "name_en": "Manulife Hong Kong", "name_zh_hk": "宏利香港"})
        self.assertEqual(output["review_status"], "unreviewed")
        self.assertEqual([p["official_product_url"] for p in output["products"]], [SAVINGS, CI, MALFORMED, UNSAVED])
        self.assertEqual([p["fetch_status"] for p in output["products"]], ["ok", "ok", "ok", "error"])
        self.assertEqual(output["diagnostics"]["errors"], [{"url": UNSAVED, "error": "not_saved"}])
        self.assertEqual(len(output["diagnostics"]["skipped_external_links"]), 4)
        self.assertEqual(output["diagnostics"]["requests_made"], 4)
        self.assertEqual(set(output["products"][0]) - {"fetch_status"}, set(output["products"][3]) - {"fetch_status"})

    def test_marketing_copy_is_not_captured(self):
        self.assertNotIn("MARKETING-COPY-SENTINEL", json.dumps(run_offline(), ensure_ascii=False))

    def test_unreachable_index_and_js_rendered_index(self):
        blocked = mock.Mock(get=lambda url: FetchResult(url=url, status=403, error="http_403"), requests_made=1)
        output = discover(blocked, mode="live", now=NOW)
        self.assertEqual(output["products"], [])
        self.assertEqual(output["diagnostics"]["errors"], [{"url": INDEX_URL, "error": "http_403"}])

        empty = mock.Mock(get=lambda url: FetchResult(url=url, status=200, text="<div id='app'></div>"), requests_made=1)
        output = discover(empty, mode="live", now=NOW)
        self.assertTrue(output["diagnostics"]["warnings"][0].startswith("index_has_no_product_links"))

    def test_parse_failure_is_recorded_not_raised(self):
        with mock.patch.object(discover_module, "parse_product_page", side_effect=RuntimeError("boom")):
            output = run_offline()
        self.assertTrue(all(p["fetch_status"] == "error" for p in output["products"]))
        self.assertIn({"url": SAVINGS, "error": "parse_error:RuntimeError"}, output["diagnostics"]["errors"])

    def test_max_products(self):
        output = discover(OfflineFetcher(FIXTURES), mode="offline", max_products=1, now=NOW)
        self.assertEqual(len(output["products"]), 1)
        self.assertIn("truncated: 4 product links, read 1", output["diagnostics"]["warnings"])

    def test_check_output_rejects_bad_records(self):
        for mutate in (
            lambda o: o["products"][0]["documents"][0].update(document_type="marketing"),
            lambda o: o["products"][0]["documents"][0].update(source_url="https://www.example.com/x.pdf"),
            lambda o: o["products"][0]["documents"].append(dict(o["products"][0]["documents"][0])),
            lambda o: o["products"][0]["documents"][0].update(classification_basis=None),
            lambda o: o.update(review_status="verified"),
        ):
            output = run_offline()
            mutate(output)
            with self.assertRaises(ValueError):
                check_output(output)

    def test_cli_writes_json(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "out/discovery.json"
            with mock.patch("builtins.print"):
                self.assertEqual(main(["--offline-dir", str(FIXTURES), "--output", str(target)]), 0)
            check_output(json.loads(target.read_text(encoding="utf-8")))


class FakeTransport:
    """Scripted responses per URL; records every call."""

    def __init__(self, responses):
        self.responses = {url: list(items) for url, items in responses.items()}
        self.calls = []

    def __call__(self, url, headers, timeout, max_bytes):
        self.calls.append((url, headers, timeout))
        queue = self.responses.get(url) or [(404, {}, b"")]
        item = queue.pop(0) if len(queue) > 1 else queue[0]
        if isinstance(item, Exception):
            raise item
        return item


HTML = {"Content-Type": "text/html; charset=utf-8"}
ROBOTS = f"{BASE}/robots.txt"


class FakeClock:
    def __init__(self):
        self.now = 0.0
        self.sleeps = []

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def http_fetcher(responses, **kwargs):
    transport, clock = FakeTransport(responses), FakeClock()
    fetcher = HttpFetcher(transport=transport, sleep=clock.sleep, monotonic=clock.monotonic, **kwargs)
    return fetcher, transport, clock


class HttpFetcherTests(unittest.TestCase):
    def test_user_agent_timeout_and_dedupe(self):
        fetcher, transport, _ = http_fetcher({ROBOTS: [(404, {}, b"")], SAVINGS: [(200, HTML, b"<h1>x</h1>")]})
        first = fetcher.get(SAVINGS + "#a")
        second = fetcher.get(SAVINGS.replace("https", "http") + "?utm_source=x")
        self.assertTrue(first.ok)
        self.assertIs(first, second)
        self.assertEqual([url for url, _, _ in transport.calls], [ROBOTS, SAVINGS])
        _, headers, timeout = transport.calls[1]
        self.assertIn("InsuranceAI-CatalogDiscovery", headers["User-Agent"])
        self.assertNotIn("Mozilla", headers["User-Agent"])
        self.assertEqual(timeout, 20)

    def test_external_domain_is_never_requested(self):
        fetcher, transport, _ = http_fetcher({})
        self.assertEqual(fetcher.get("https://www.example.com/a.html").error, "off_domain")
        self.assertEqual(transport.calls, [])

    def test_robots_rules(self):
        fetcher, transport, _ = http_fetcher({
            ROBOTS: [(200, {"Content-Type": "text/plain"}, b"User-agent: *\nDisallow: /zh-hk/individual/products/protect/\n")],
            SAVINGS: [(200, HTML, b"ok")],
        })
        self.assertEqual(fetcher.get(CI).error, "robots_disallowed")
        self.assertTrue(fetcher.get(SAVINGS).ok)
        self.assertNotIn(CI, [url for url, _, _ in transport.calls])

    def test_blocked_robots_stops_crawling(self):
        fetcher, transport, _ = http_fetcher({ROBOTS: [(403, {}, b"Access Denied")]})
        self.assertEqual(fetcher.get(SAVINGS).error, "robots_unavailable:403")
        self.assertEqual(fetcher.get(CI).error, "robots_unavailable:403")
        self.assertEqual([url for url, _, _ in transport.calls], [ROBOTS])

    def test_retry_with_backoff_then_success(self):
        fetcher, transport, clock = http_fetcher(
            {ROBOTS: [(404, {}, b"")], SAVINGS: [(503, {}, b""), TransportError("timeout"), (200, HTML, b"ok")]})
        self.assertTrue(fetcher.get(SAVINGS).ok)
        self.assertEqual(len(transport.calls), 4)
        self.assertIn(6.0, clock.sleeps)
        self.assertIn(12.0, clock.sleeps)

    def test_no_retry_on_403_and_bounded_retry_on_failure(self):
        fetcher, transport, _ = http_fetcher({ROBOTS: [(404, {}, b"")], SAVINGS: [(403, {}, b"")], CI: [TransportError("URLError")]})
        self.assertEqual(fetcher.get(SAVINGS).error, "http_403")
        self.assertEqual(fetcher.get(CI).error, "network_error:URLError")
        self.assertEqual([url for url, _, _ in transport.calls].count(SAVINGS), 1)
        self.assertEqual([url for url, _, _ in transport.calls].count(CI), 3)

    def test_minimum_interval_between_requests(self):
        fetcher, _, clock = http_fetcher({ROBOTS: [(404, {}, b"")], SAVINGS: [(200, HTML, b"a")], CI: [(200, HTML, b"b")]},
                                         min_interval=3.0)
        fetcher.get(SAVINGS)
        fetcher.get(CI)
        self.assertEqual(clock.sleeps, [3.0, 3.0])

    def test_non_html_and_oversized_responses(self):
        fetcher, _, _ = http_fetcher({ROBOTS: [(404, {}, b"")], SAVINGS: [(200, {"Content-Type": "application/pdf"}, b"%PDF")],
                                      CI: [(200, HTML, b"x" * 11)]}, max_bytes=10)
        self.assertEqual(fetcher.get(SAVINGS).error, "not_html")
        self.assertEqual(fetcher.get(CI).error, "too_large")

    def test_redirect_off_domain_is_refused(self):
        handler = fetch._AllowlistRedirect(fetch.MANULIFE_HK_HOSTS)
        with self.assertRaises(HTTPError):
            handler.redirect_request(Request(SAVINGS), None, 302, "Found", {}, "https://evil.example/x.html")
        followed = handler.redirect_request(Request(SAVINGS), None, 302, "Found", {}, "/zh-hk/new.html")
        self.assertEqual(followed.full_url, f"{BASE}/zh-hk/new.html")


class OfflineFetcherTests(unittest.TestCase):
    def test_unsaved_offdomain_and_traversal(self):
        fetcher = OfflineFetcher(FIXTURES)
        self.assertEqual(fetcher.get(UNSAVED).error, "not_saved")
        self.assertEqual(fetcher.get("https://www.example.com/").error, "off_domain")
        self.assertEqual(fetcher.get(f"{BASE}/zh-hk/individual/products/protect/accident/traversal.html").error, "not_saved")


class SecretBoundaryTests(unittest.TestCase):
    def test_no_supabase_service_key_in_browser_code(self):
        browser_files = [*(ROOT / "web/src").rglob("*"), ROOT / "web/index.html", ROOT / "web/.env.example"]
        for path in browser_files:
            if path.is_file():
                text = path.read_text(encoding="utf-8", errors="replace").lower()
                self.assertNotIn("service_role", text, path)
                self.assertNotRegex(text, r"vite_\w*(service|secret)", str(path))


if __name__ == "__main__":
    unittest.main()
