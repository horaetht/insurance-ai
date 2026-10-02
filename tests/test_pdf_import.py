import hashlib
import json
import re
import shutil
import subprocess
import tempfile
import unittest
import zlib
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from scripts.product_ingestion.manulife.import_pdfs import (
    detect_document_code, detect_language, detect_product_name, main, run_import, sha256_file,
)
from scripts.product_ingestion.pdf import PdfDocument, PdfError
from scripts.validate_data import ROOT
from tests.pdf_builder import build_pdf

NOW = datetime(2026, 10, 2, tzinfo=timezone.utc)
NAME = "「合成測試」儲蓄保障計劃"
# Synthetic body text: enough Traditional Chinese for language detection, no real product facts.
BODY = "這份合成文件只用於自動測試，並非任何真實產品的說明。內容由測試程式產生，請勿當作產品資料或保障條件。"
SIMPLIFIED_BODY = "这份合成文件只用于自动测试，并非任何真实产品的说明。内容由测试程序产生，请勿当作产品资料或保障条件。"
ENGLISH_BODY = ("This synthetic document exists only for automated tests and does not describe any real product, "
                "benefit or condition offered by an insurer.")


def brochure(**kwargs):
    pages = kwargs.pop("pages", [[NAME, "產品冊子", BODY], [BODY, "MKTPP999C (03/2026)"]])
    kwargs.setdefault("title", NAME)
    return build_pdf(pages, **kwargs)


class ImportCase(unittest.TestCase):
    def setUp(self):
        self.directory = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.directory)

    def add(self, name, data):
        path = self.directory / name
        path.write_bytes(data)
        return path

    def run_import(self, **kwargs):
        return run_import(self.directory, now=NOW, **kwargs)

    def only_record(self, **kwargs):
        results, _ = self.run_import(**kwargs)
        self.assertEqual(len(results["records"]), 1)
        return results["records"][0]


class HashAndDuplicateTests(ImportCase):
    def test_sha256_and_size(self):
        data = brochure()
        path = self.add("synthetic-brochure.pdf", data)
        self.assertEqual(sha256_file(path), (hashlib.sha256(data).hexdigest(), len(data)))
        record = self.only_record()
        self.assertEqual((record["sha256"], record["file_size_bytes"]), (hashlib.sha256(data).hexdigest(), len(data)))

    def test_duplicates_become_one_record(self):
        data = brochure()
        for name in ("a.pdf", "copy-of-a.pdf", "a (1).PDF"):
            self.add(name, data)
        self.add("other.pdf", brochure(title="Policy Provisions"))
        results, summary = self.run_import()
        self.assertEqual((summary["total_files"], summary["unique_documents"], summary["duplicates"]), (4, 2, 2))
        self.assertEqual(summary["duplicate_files"],
                         [{"sha256": hashlib.sha256(data).hexdigest(), "files": ["a.pdf", "a (1).PDF", "copy-of-a.pdf"]}])
        record = next(r for r in results["records"] if r["sha256"] == hashlib.sha256(data).hexdigest())
        self.assertEqual(record["filename"], "a.pdf")
        self.assertEqual(record["duplicate_filenames"], ["a (1).PDF", "copy-of-a.pdf"])

    def test_empty_and_missing_directory(self):
        self.add("README.md", b"not a pdf")
        results, summary = self.run_import()
        self.assertEqual(results["records"], [])
        self.assertEqual({k: summary[k] for k in ("total_files", "unique_documents", "duplicates", "errors")},
                         {"total_files": 0, "unique_documents": 0, "duplicates": 0, "errors": 0})
        with self.assertRaises(FileNotFoundError):
            run_import(self.directory / "missing")


class MalformedTests(ImportCase):
    def test_bad_files_do_not_stop_the_batch(self):
        good = brochure()
        self.add("good.pdf", good)
        self.add("random.pdf", bytes(range(256)) * 10)
        self.add("html.pdf", b"<html><body>not a pdf</body></html>")
        self.add("truncated.pdf", good[:300])
        self.add("empty.pdf", b"")
        results, summary = self.run_import()
        by_name = {r["filename"]: r for r in results["records"]}
        self.assertEqual(by_name["good.pdf"]["status"], "needs_review")
        for name in ("random.pdf", "html.pdf", "empty.pdf"):
            self.assertEqual(by_name[name]["status"], "error", name)
            self.assertTrue(by_name[name]["error"].startswith("unreadable_pdf"), name)
            self.assertRegex(by_name[name]["sha256"], r"^[0-9a-f]{64}$")
        self.assertIn(by_name["truncated.pdf"]["status"], ("error", "needs_review"))
        self.assertEqual(summary["total_files"], 5)

    def test_file_size_limit(self):
        self.add("big.pdf", brochure())
        record = self.only_record(max_file_bytes=100)
        self.assertEqual(record["status"], "error")
        self.assertTrue(record["error"].startswith("file_too_large"))
        self.assertIsNotNone(record["sha256"])

    def test_decompression_limit(self):
        bomb = zlib.compress(b"0" * 200_000)
        data = (b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n"
                b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n"
                b"3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n"
                b"4 0 obj\n<< /Length " + str(len(bomb)).encode() + b" /Filter /FlateDecode >>\nstream\n" + bomb +
                b"\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n")
        with self.assertRaises(PdfError):
            PdfDocument(data, max_stream_bytes=10_000).page_text(0)
        self.add("bomb.pdf", data)
        with mock.patch("scripts.product_ingestion.pdf.MAX_STREAM_BYTES", 10_000):
            record = self.only_record()
        self.assertTrue(any(w.startswith("text_extraction_failed") for w in record["warnings"]))

    def test_pathological_structure(self):
        deep = b"%PDF-1.4\n1 0 obj\n" + b"[" * 5000 + b"\nendobj\ntrailer\n<< /Root 1 0 R >>\n"
        self.add("deep.pdf", deep)
        self.assertIn(self.only_record()["status"], ("error", "needs_review"))


class ProductNameTests(ImportCase):
    def test_agreeing_sources_give_high_confidence(self):
        self.add("synthetic-brochure.pdf", brochure())
        name = self.only_record()["product_name"]
        self.assertEqual((name["zh_hk"], name["en_hk"], name["confidence"]), (NAME, None, "high"))
        self.assertEqual(name["basis"]["zh_hk"], ["first_page", "metadata_title"])

    def test_single_source_is_medium(self):
        name, _ = detect_product_name([("metadata_title", f"{NAME} | 宏利香港")], None, "download.pdf")
        self.assertEqual((name["zh_hk"], name["confidence"]), (NAME, "medium"))

    def test_unknown_product_needs_review(self):
        self.add("Safari (8).pdf", build_pdf([[BODY], [BODY]], title="Safari"))
        record = self.only_record()
        self.assertEqual(record["status"], "needs_review")
        self.assertEqual(record["product_name"], {"zh_hk": None, "en_hk": None, "confidence": "unknown",
                                                  "basis": {"zh_hk": [], "en_hk": []}, "candidates": []})
        self.assertIn("product_name_not_recognised", record["warnings"])
        _, summary = self.run_import()
        self.assertEqual((summary["recognized_products"], summary["unrecognized_products"], summary["needs_review"]), (0, 1, 1))

    def test_conflicting_candidates_are_not_chosen(self):
        name, _ = detect_product_name([], "合成測試甲型保障計劃\n合成測試乙型年金計劃\n" + BODY, "x.pdf")
        self.assertEqual((name["zh_hk"], name["confidence"]), (None, "unknown"))
        self.assertEqual(len(name["candidates"]), 2)

    def test_filename_alone_is_only_a_candidate(self):
        name, _ = detect_product_name([], None, "合成測試儲蓄保障計劃 (1).pdf")
        self.assertEqual((name["zh_hk"], name["confidence"]), (None, "unknown"))
        self.assertEqual(name["candidates"], [{"value": "合成測試儲蓄保障計劃", "language": "zh", "source": "filename"}])

    def test_slug_filenames_are_not_english_names(self):
        for filename in ("copy-of-synthetic-brochure.pdf", "synthetic_saver_plan.pdf", "SYN-001.pdf"):
            self.assertEqual(detect_product_name([], None, filename)[0]["candidates"], [], filename)

    def test_sentences_and_section_headings_are_not_names(self):
        text = "本計劃為您提供全面保障\n計劃概覽\n危疾保障\n" + BODY
        name, _ = detect_product_name([], text, "x.pdf")
        self.assertEqual(name["candidates"], [])

    def test_english_name(self):
        name, _ = detect_product_name([("metadata_title", "Synthetic Saver Plan")], "Synthetic Saver Plan\n" + ENGLISH_BODY, "x.pdf")
        self.assertEqual((name["en_hk"], name["zh_hk"], name["confidence"]), ("Synthetic Saver Plan", None, "high"))

    def test_simplified_name_is_not_zh_hk(self):
        name, warnings = detect_product_name([("metadata_title", "合成测试储蓄保险计划")], None, "x.pdf")
        self.assertIsNone(name["zh_hk"])
        self.assertTrue(warnings[0].startswith("product_name_simplified_chinese"))

    def test_generic_and_undecodable_titles_are_ignored(self):
        for title in ("Microsoft Word - draft.docx", "產品冊子", "MKTPP999C", "宏利香港", "untitled"):
            name, _ = detect_product_name([("metadata_title", title)], None, "x.pdf")
            self.assertEqual(name["candidates"], [], title)
        self.add("big5-title.pdf", brochure(info_title_bytes="合成".encode("big5"), pages=[[BODY]]))
        self.assertIsNone(self.only_record()["document"]["metadata_title"])


class DocumentTypeTests(ImportCase):
    def classify(self, name, **kwargs):
        self.add(name, build_pdf(kwargs.pop("pages", [[BODY]]), **kwargs))
        document = self.only_record()["document"]
        return document["type"], document["type_basis"]

    def test_metadata_title(self):
        self.assertEqual(self.classify("x.pdf", title="Policy Provisions"), ("policy_provisions", "metadata_title:policy provision"))

    def test_filename(self):
        self.assertEqual(self.classify("synthetic-premium-table.pdf")[0], "premium_table")

    def test_first_page_heading_with_split_characters(self):
        self.assertEqual(self.classify("x.pdf", pages=[["保 單 條 款", BODY]]),
                         ("policy_provisions", "first_page_heading:保單條款"))

    def test_product_overview_heading(self):
        self.assertEqual(self.classify("x.pdf", pages=[["產品概覽", BODY]])[0], "product_brochure")

    def test_body_text_reference_does_not_change_type(self):
        lines = ["產品冊子", BODY, BODY, BODY, BODY, BODY, "詳情請參閱保單條款"]
        self.assertEqual(self.classify("x.pdf", pages=[lines])[0], "product_brochure")
        lines[0] = "合成測試"
        self.directory.joinpath("x.pdf").unlink()
        self.assertEqual(self.classify("x.pdf", pages=[lines]), ("other", None))

    def test_unknown_is_other(self):
        self.assertEqual(self.classify("SYN-001.pdf"), ("other", None))


class DocumentCodeTests(ImportCase):
    def test_code_and_date_from_last_page(self):
        self.add("x.pdf", brochure())
        document = self.only_record()["document"]
        self.assertEqual((document["document_code"], document["document_date"], document["document_version"]),
                         ("MKTPP999C", "2026-03", "MKTPP999C (03/2026)"))
        self.assertEqual(document["document_code_basis"], ["last_page"])

    def test_code_variants(self):
        cases = {
            "MKTPP135C_HK (12/2025)": ("MKTPP135C_HK", "2025-12"),
            "MKTPP204SC_HK（08/2026）": ("MKTPP204SC_HK", "2026-08"),
            "MKTPP170S": ("MKTPP170S", None),
            "MKTPP136C (13/2026)": ("MKTPP136C", None),
        }
        for text, expected in cases.items():
            code, date, *_ = detect_document_code([("last_page", text)])
            self.assertEqual((code, date), expected, text)

    def test_reversed_text(self):
        code, date, _, basis, _ = detect_document_code([("last_page", "MKTPP999C (03/2026)"[::-1])])
        self.assertEqual((code, date, basis), ("MKTPP999C", "2026-03", ["last_page_reversed"]))
        self.add("x.pdf", brochure(reversed_text=True))
        self.assertEqual(self.only_record()["document"]["document_code"], "MKTPP999C")

    def test_absent_or_conflicting_codes_are_null(self):
        self.assertEqual(detect_document_code([("first_page", BODY)])[0], None)
        self.assertEqual(detect_document_code([("first_page", "XMKTPP999C1")])[0], None)
        code, _, _, _, warnings = detect_document_code([("first_page", "MKTPP111C"), ("last_page", "MKTPP222C")])
        self.assertIsNone(code)
        self.assertEqual(warnings, ["multiple_document_codes:MKTPP111C,MKTPP222C"])

    def test_code_from_filename(self):
        self.add("MKTPP999C.pdf", build_pdf([[BODY]]))
        self.assertEqual(self.only_record()["document"]["document_code_basis"], ["filename"])


class LanguageTests(ImportCase):
    def test_detection(self):
        self.assertEqual(detect_language(NAME + BODY)[0], "zh-HK")
        self.assertEqual(detect_language(ENGLISH_BODY)[0], "en-HK")
        self.assertEqual(detect_language(SIMPLIFIED_BODY), (None, "simplified_chinese"))
        self.assertEqual(detect_language("Short"), (None, "insufficient_text"))
        self.assertIsNone(detect_language(ENGLISH_BODY + "合成測試儲蓄保障計劃的說明" * 3)[0])
        self.assertIsNone(detect_language(None)[0])

    def test_never_zh_hant(self):
        for text in (BODY, ENGLISH_BODY, SIMPLIFIED_BODY, "", BODY + ENGLISH_BODY):
            self.assertIn(detect_language(text)[0], ("zh-HK", "en-HK", None))

    def test_pdf_languages(self):
        self.add("zh.pdf", brochure())
        self.add("en.pdf", build_pdf([["Synthetic Saver Plan", ENGLISH_BODY]]))
        self.add("sc.pdf", build_pdf([[SIMPLIFIED_BODY]]))
        _, summary = self.run_import()
        self.assertEqual(summary["languages"], {"zh-HK": 1, "en-HK": 1, "unknown": 1})


class SafetyTests(ImportCase):
    def test_encrypted_pdf_is_not_read(self):
        self.add("locked.pdf", brochure(encrypted=True))
        record = self.only_record()
        self.assertTrue(record["safety"]["encrypted"])
        self.assertEqual(record["product_name"]["confidence"], "unknown")
        self.assertTrue(any(w.startswith("encrypted_pdf") for w in record["warnings"]))

    def test_active_content_is_reported_not_run(self):
        self.add("js.pdf", brochure(javascript=True))
        record = self.only_record()
        self.assertEqual((record["safety"]["contains_javascript"], record["safety"]["link_count"]), (True, 1))
        self.assertIn("pdf_contains_active_content: not executed; check the file's origin", record["warnings"])

    def test_object_streams(self):
        self.add("x.pdf", brochure(object_stream=True))
        record = self.only_record()
        self.assertEqual((record["document"]["page_count"], record["product_name"]["zh_hk"]), (2, NAME))

    def test_import_code_is_local_only(self):
        for module in ("scripts/product_ingestion/pdf.py", "scripts/product_ingestion/manulife/import_pdfs.py",
                       "scripts/product_ingestion/manulife/__init__.py", "scripts/product_ingestion/manulife/parser.py",
                       "scripts/product_ingestion/urls.py"):
            source = (ROOT / module).read_text(encoding="utf-8")
            imports = " ".join(re.findall(r"^\s*(?:from|import)\s+([\w.]+)", source, re.M))
            for forbidden in ("urllib.request", "socket", "http", "requests", "subprocess", "openai", "anthropic",
                              "fetch", "discover", "supabase"):
                self.assertNotRegex(imports, rf"(^|[\s.]){forbidden}\b", f"{module} imports {forbidden}")
            self.assertNotIn("service_role", source.lower())

    def test_import_folder_is_git_ignored(self):
        def ignored(path):
            return subprocess.run(["git", "check-ignore", "-q", path], cwd=ROOT, check=False).returncode == 0

        self.assertTrue(ignored("data/import/manulife/x.pdf"))
        self.assertTrue(ignored("data/import/manulife/y.PDF"))
        self.assertTrue(ignored("data/import/manulife/notes.zip"))
        self.assertFalse(ignored("data/import/manulife/README.md"))


class CliTests(ImportCase):
    def test_writes_results_and_summary(self):
        self.add("synthetic-brochure.pdf", brochure())
        output = self.directory / "out"
        with mock.patch("builtins.print"):
            self.assertEqual(main(["--input", str(self.directory), "--output", str(output)]), 0)
        results = json.loads((output / "import-results.json").read_text(encoding="utf-8"))
        summary = json.loads((output / "import-summary.json").read_text(encoding="utf-8"))
        self.assertEqual(results["records"][0]["status"], "needs_review")
        self.assertEqual(summary["document_types"], {"product_brochure": 1})
        self.assertEqual(sorted(p.name for p in output.iterdir()), ["import-results.json", "import-summary.json"])

    def test_missing_input(self):
        with mock.patch("sys.stderr"):
            self.assertEqual(main(["--input", str(self.directory / "missing"), "--output", str(self.directory / "o")]), 2)


if __name__ == "__main__":
    unittest.main()
