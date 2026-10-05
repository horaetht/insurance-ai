import copy
import io
import json
import shutil
import tempfile
import unittest
from unittest import mock
from pathlib import Path

from scripts.product_ingestion.manulife.manifest import validate_manifest
from scripts.product_ingestion.manulife.write_catalog import (
    APPLY_FUNCTION, PLAN_FUNCTION, GuardError, derive_slug, main, preflight, resolve_target, slug_from_name,
    slug_from_url,
)
from scripts.validate_data import ROOT

FIXTURES = ROOT / "tests/fixtures/catalog"
DEV_REF = json.loads((ROOT / "supabase/development-project.json").read_text(encoding="utf-8"))["project_ref"]
SECRET = "sb_secret_TEST_ONLY_not_a_real_key_0123456789"
GOOD_ENV = {"SUPABASE_PROJECT_REF": DEV_REF, "EXPECTED_SUPABASE_PROJECT_REF": DEV_REF, "SUPABASE_SECRET_KEY": SECRET}
PLAN = {"insurer": {"slug": "manulife-hk", "action": "create"},
        "products": [{"slug": "synthetic-protector", "action": "create"}, {"slug": "synthetic-saver", "action": "create"}],
        "versions": [], "documents": [], "sources": [], "blockers": []}


def load(name):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


class FakeTransport:
    def __init__(self, status=200, body=None):
        self.calls = []
        self.status, self.body = status, PLAN if body is None else body

    def __call__(self, project_ref, secret, function, payload):
        self.calls.append((project_ref, secret, function, payload))
        return self.status, self.body


class SlugTests(unittest.TestCase):
    def test_from_official_product_page(self):
        base = "https://www.manulife.com.hk/zh-hk/individual/products/life/life-protection/"
        for url, slug in {
            base + "manuterm.html": "manuterm",
            base + "manupremier-protector.html": "manupremier-protector",
            base + "universal-life.html": "universal-life",
            base + "Universal-Life.HTML?utm_source=x#top": "universal-life",
            base + "manuterm/": "manuterm",
        }.items():
            self.assertEqual(slug_from_url(url), slug, url)

    def test_rejects_empty_or_unusable(self):
        for url in ("", None, "https://www.manulife.com.hk/", "https://www.manulife.com.hk/.html",
                    "https://www.manulife.com.hk/a/保障.html", "https://www.manulife.com.hk/a/b_c.html"):
            self.assertIsNone(slug_from_url(url), url)

    def test_english_name_is_only_the_fallback(self):
        self.assertEqual(slug_from_name("ManuPremier Protector"), "manupremier-protector")
        self.assertEqual(derive_slug({"product_page_url": None, "product_name_en_hk": "Universal Life",
                                      "product_name_zh_hk": "萬用壽險"}), ("universal-life", "product_name_en_hk"))
        page = "https://www.manulife.com.hk/zh-hk/individual/products/life/life-protection/manuterm.html"
        self.assertEqual(derive_slug({"product_page_url": page, "product_name_en_hk": "Something Else"}),
                         ("manuterm", "product_page_url"))
        self.assertEqual(derive_slug({"product_page_url": None, "product_name_en_hk": None, "product_name_zh_hk": "萬用壽險"}),
                         (None, None))

    def test_committed_manifest_slugs(self):
        manifest = json.loads((ROOT / "data/import/manulife/manifest.json").read_text(encoding="utf-8"))
        slugs = {p["product_name_en_hk"]: derive_slug(p) for p in manifest["products"] if p.get("product_page_url")}
        for name, expected in {"ManuTerm": "manuterm", "ManuPremier Protector": "manupremier-protector",
                               "Universal Life": "universal-life"}.items():
            if name in slugs:
                self.assertEqual(slugs[name], (expected, "product_page_url"))


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.directory)
        self.linked = self.directory / "project-ref"

    def resolve(self, env):
        return resolve_target(env, ROOT / "supabase/development-project.json", self.linked)

    def test_development_target_is_accepted(self):
        self.assertEqual(self.resolve(GOOD_ENV), (DEV_REF, SECRET))
        self.linked.write_text(DEV_REF + "\n", encoding="utf-8")
        self.assertEqual(self.resolve(GOOD_ENV)[0], DEV_REF)

    def test_wrong_or_missing_project_ref_aborts(self):
        other = "abcdefghijklmnopqrst"
        for env, message in (
            ({**GOOD_ENV, "SUPABASE_PROJECT_REF": other}, "does not match"),
            ({**GOOD_ENV, "SUPABASE_PROJECT_REF": other, "EXPECTED_SUPABASE_PROJECT_REF": other}, "is not the Development project"),
            ({k: v for k, v in GOOD_ENV.items() if k != "SUPABASE_PROJECT_REF"}, "set SUPABASE_PROJECT_REF"),
            ({k: v for k, v in GOOD_ENV.items() if k != "EXPECTED_SUPABASE_PROJECT_REF"}, "set SUPABASE_PROJECT_REF"),
        ):
            with self.assertRaisesRegex(GuardError, message):
                self.resolve(env)

    def test_linked_cli_project_must_match(self):
        self.linked.write_text("abcdefghijklmnopqrst", encoding="utf-8")
        with self.assertRaisesRegex(GuardError, "linked to a different project"):
            self.resolve(GOOD_ENV)

    def test_missing_secret_aborts_without_echoing_anything_secret(self):
        with self.assertRaisesRegex(GuardError, "SUPABASE_SECRET_KEY is not set"):
            self.resolve({**GOOD_ENV, "SUPABASE_SECRET_KEY": ""})


class PreflightTests(unittest.TestCase):
    def run_preflight(self, results=None, manifest=None):
        return preflight(results or load("import-results.json"), validate_manifest(manifest or load("manifest.json")))

    def blockers(self, results=None, manifest=None):
        batch, blockers, _ = self.run_preflight(results, manifest)
        self.assertIsNone(batch)  # all-or-nothing: no batch at all when anything is blocked
        return [b["blocker"] for b in blockers]

    def test_golden_batch(self):
        batch, blockers, warnings = self.run_preflight()
        self.assertEqual(blockers, [])
        self.assertEqual(batch, load("batch.json"))  # the same file drives web/db/catalogImport.test.ts
        self.assertEqual(warnings, ["synthetic-saver.pdf: identity partial_match (one name not found in the PDF text)"])

    def test_batch_never_publishes_or_approves(self):
        text = json.dumps(self.run_preflight()[0])
        for forbidden in ("published", "approved_by", "approved_at", '"status"'):
            self.assertNotIn(forbidden, text)

    def test_record_blockers(self):
        cases = {
            "source_url": ("db_import_blockers", ["source_url_missing"], "importer_blocker: source_url_missing"),
            "error": ("error", "unreadable_pdf:x", "importer_error: unreadable_pdf:x"),
            "mismatch": ("identity", "mismatch", "identity_mismatch"),
            "unverified": ("identity", "unverified", "identity_unverified"),
            "sha": ("sha256", None, "sha256_missing"),
            "code": ("document_code", None, "document_code_missing"),
            "conflict": ("type_check", "conflict", "document_type_conflict"),
        }
        for label, (field, value, expected) in cases.items():
            results = load("import-results.json")
            record = results["records"][0]
            if field == "identity":
                record["product"]["identity_check"]["status"] = value
            elif field in ("document_code", "type_check"):
                record["document"][field] = value
            else:
                record[field] = value
            self.assertIn(expected, self.blockers(results), label)

    def test_source_url_required_in_manifest(self):
        manifest, results = load("manifest.json"), load("import-results.json")
        manifest["products"][0]["documents"][0]["source_url"] = None
        results["records"][0]["document"]["source_url"] = None
        self.assertIn("source_url_missing_or_not_official_https", self.blockers(results, manifest))

    def test_stale_results_after_a_manifest_edit(self):
        manifest = load("manifest.json")
        manifest["products"][0]["product_name_en_hk"] = "Synthetic Protector Plus"
        self.assertIn("import_results_stale: name_en_hk differ from the manifest; re-run the importer",
                      self.blockers(manifest=manifest))

    def test_listed_and_unlisted_documents(self):
        results = load("import-results.json")
        results["records"].pop()
        self.assertIn("manifest_document_not_imported: run the importer", self.blockers(results))
        results = load("import-results.json")
        results["records"].append({**copy.deepcopy(results["records"][0]), "filename": "extra.pdf"})
        self.assertIn("not_in_manifest", self.blockers(results))

    def test_duplicate_slug_and_invalid_manifest(self):
        manifest, results = load("manifest.json"), load("import-results.json")
        page = manifest["products"][0]["product_page_url"]
        manifest["products"][1]["product_page_url"] = page.replace("life/life-protection", "wealth/savings")
        results["records"][1]["product"]["product_page_url"] = manifest["products"][1]["product_page_url"]
        self.assertIn("duplicate_slug: synthetic-protector", self.blockers(results, manifest))
        manifest = load("manifest.json")
        manifest["products"][0]["category"] = "savings"
        self.assertTrue(self.blockers(manifest=manifest)[0].startswith("invalid_manifest"))

    def test_importer_v1_results_are_refused(self):
        results = load("import-results.json")
        results["schema_version"] = 1
        self.assertEqual(self.blockers(results), ["schema_version must be 2 (importer v2)"])

    def add_document(self, manifest, results, document_type, *, code, filename="synthetic-protector-provisions.pdf",
                     scope=None, language=None):
        extra = {"filename": filename, "document_type": document_type,
                 "source_url": f"https://www.manulife.com.hk/content/dam/insurance/hk/zh-hk/documents/products/life/{filename}"}
        if scope:
            extra.update(language="zh-HK", scope=scope)
        if language:
            extra["language"] = language
        manifest["products"][0]["documents"].append(extra)
        record = copy.deepcopy(results["records"][0])
        record.update(filename=filename, sha256=str(len(results["records"])) * 64)
        record["document"].update(type=document_type, source_url=extra["source_url"], document_code=code,
                                  document_version=code, manifest_language=extra.get("language"),
                                  scope=extra.get("scope"))
        results["records"].append(record)
        return extra

    def test_policy_provisions_attach_to_the_brochure_version(self):
        # #34: a policy document's own code (or certified plan number) never becomes the version label.
        manifest, results = load("manifest.json"), load("import-results.json")
        brochure_version = results["records"][0]["document"]["document_version"]
        self.add_document(manifest, results, "policy_provisions", code="PP-1")
        self.add_document(manifest, results, "policy_provisions", code=None, filename="plan-a-0-ded.pdf",
                          scope={"plan_option": "a", "deductible": {"amount": 0, "currency": "HKD"},
                                 "certified_plan_number": "F00001-01-000-01"})
        batch, blockers, warnings = self.run_preflight(results, manifest)
        self.assertEqual(blockers, [])  # no marketing code needed on a policy document
        product = batch["products"][0]
        self.assertEqual(product["version_label"], brochure_version)
        self.assertEqual(sorted(d["document_type"] for d in product["documents"]),
                         ["policy_provisions", "policy_provisions", "product_brochure"])
        self.assertFalse(any("version unresolved" in warning for warning in warnings))

    def test_brochure_still_needs_its_code(self):
        manifest, results = load("manifest.json"), load("import-results.json")
        results["records"][0]["document"]["document_code"] = None
        _batch, blockers, _ = self.run_preflight(results, manifest)
        self.assertIn("document_code_missing", [b["blocker"] for b in blockers])

    def test_two_brochure_versions_are_left_unresolved(self):
        # e.g. a zh-HK and an en-HK brochure printed with different codes: which version is current is for review.
        manifest, results = load("manifest.json"), load("import-results.json")
        self.add_document(manifest, results, "product_brochure", code="MKTPP999C (01/2027)", filename="second.pdf",
                          language="en-HK")
        batch, blockers, warnings = self.run_preflight(results, manifest)
        self.assertEqual(blockers, [])
        self.assertIsNone(batch["products"][0]["version_label"])
        self.assertTrue(any("version unresolved" in warning for warning in warnings))

    def test_scope_or_language_edited_after_the_import_is_stale(self):
        manifest, results = load("manifest.json"), load("import-results.json")
        extra = self.add_document(manifest, results, "policy_provisions", code=None, filename="plan-a-0-ded.pdf",
                                  scope={"plan_option": "a", "deductible": {"amount": 0, "currency": "HKD"}})
        extra["scope"] = {"plan_option": "b", "deductible": {"amount": 0, "currency": "HKD"}}
        _batch, blockers, _ = self.run_preflight(results, manifest)
        self.assertTrue(any("import_results_stale: scope" in b["blocker"] for b in blockers))

    def test_scope_conflict_from_the_importer_blocks(self):
        manifest, results = load("manifest.json"), load("import-results.json")
        self.add_document(manifest, results, "policy_provisions", code=None, filename="plan-a-0-ded.pdf",
                          scope={"plan_option": "a", "deductible": {"amount": 0, "currency": "HKD"}})
        results["records"][-1]["db_import_blockers"] = ["scope_conflict"]
        _batch, blockers, _ = self.run_preflight(results, manifest)
        self.assertIn("importer_blocker: scope_conflict", [b["blocker"] for b in blockers])


class CliTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.directory)

    def run_cli(self, *args, env=GOOD_ENV, transport=None, results=None):
        path = self.directory / "import-results.json"
        path.write_text(json.dumps(results or load("import-results.json"), ensure_ascii=False), encoding="utf-8")
        out, err = io.StringIO(), io.StringIO()
        transport = transport or FakeTransport()
        argv = ["--input", str(path), "--manifest", str(FIXTURES / "manifest.json"), *args]
        try:
            code = main(argv, env=env, transport=transport, out=out, err=err)
        except SystemExit as exit_:
            code = exit_.code
        return code, out.getvalue() + err.getvalue(), transport

    def test_a_mode_is_required(self):
        for args in ((), ("--dry-run", "--apply")):
            with mock.patch("sys.stderr", io.StringIO()):
                code, _, transport = self.run_cli(*args)
            self.assertEqual(code, 2, args)
            self.assertEqual(transport.calls, [])

    def test_preflight_only_needs_no_credentials_or_network(self):
        code, output, transport = self.run_cli("--preflight-only", env={})
        self.assertEqual(code, 0)
        self.assertIn("Preflight passed: 2 products, 2 documents.", output)
        self.assertEqual(transport.calls, [])

    def test_dry_run_calls_only_the_read_only_plan(self):
        code, output, transport = self.run_cli("--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual([call[2] for call in transport.calls], [PLAN_FUNCTION])
        self.assertEqual(transport.calls[0][0], DEV_REF)
        self.assertEqual(transport.calls[0][3], {"p_batch": load("batch.json")})
        self.assertIn("Dry run only: nothing was written.", output)

    def test_apply_needs_the_flag_and_calls_apply(self):
        code, output, transport = self.run_cli("--apply")
        self.assertEqual((code, [call[2] for call in transport.calls]), (0, [APPLY_FUNCTION]))
        self.assertIn("Applied.", output)

    def test_guard_failures_make_no_request(self):
        for env in ({**GOOD_ENV, "SUPABASE_PROJECT_REF": "abcdefghijklmnopqrst"}, {**GOOD_ENV, "SUPABASE_SECRET_KEY": ""}, {}):
            code, output, transport = self.run_cli("--apply", env=env)
            self.assertEqual((code, transport.calls), (2, []))
            self.assertIn("Refused:", output)

    def test_preflight_blocker_makes_no_request(self):
        results = load("import-results.json")
        results["records"][0]["db_import_blockers"] = ["source_url_missing"]
        code, output, transport = self.run_cli("--apply", results=results)
        self.assertEqual((code, transport.calls), (1, []))
        self.assertIn("nothing sent to the database", output)

    def test_database_blockers_and_errors_are_reported(self):
        blocked = {**PLAN, "blockers": [{"product": "synthetic-protector", "blocker": "source_url_content_changed"}]}
        code, output, _ = self.run_cli("--dry-run", transport=FakeTransport(body=blocked))
        self.assertEqual(code, 1)
        self.assertIn("source_url_content_changed", output)
        code, output, _ = self.run_cli("--apply", transport=FakeTransport(400, {"message": "product catalog import blocked"}))
        self.assertEqual(code, 1)
        self.assertIn("product catalog import blocked", output)

    def test_secret_is_never_printed(self):
        for args, transport in ((("--dry-run",), FakeTransport()), (("--apply",), FakeTransport(500, {"message": "boom"})),
                                (("--apply",), FakeTransport(401, None))):
            _, output, _ = self.run_cli(*args, transport=transport)
            self.assertNotIn(SECRET, output)
            self.assertNotIn("sb_secret", output)


if __name__ == "__main__":
    unittest.main()
