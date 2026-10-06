"""Deductible condition vocabulary (#34.1): two new business condition keys, their value contract and fingerprints.

The database checks only that a condition key is in the vocabulary (not its value type), so the value contract
lives in vocabulary.normalise_conditions, which every writer path uses. Local only: no database, no network.
"""
import hashlib
import json
import unittest

from scripts.product_ingestion.facts import load_vocabulary, vocabulary
from scripts.product_ingestion.facts.vocabulary import ConditionError, build_vocabulary, normalise_conditions
from scripts.product_ingestion.facts.write_facts import _canonical

NEW_KEYS = ("deductible_amount", "deductible_currency")
# The 27 condition keys before #34.1, exactly as committed in #33 (sha256 of their canonical JSON rows, sorted by
# key). Adding the deductible keys must not change any of them: meaning, kind, business flag or active state.
ORIGINAL_27_SHA256 = "72662d828fa0f9c3b72e0dd8f8101a51ebcf86ada5c86d33d15ca732e0050ec7"


def fingerprint(fact_type, category, aspect, value, conditions):
    """The writer's offline identity (write_facts.preflight, detection only); the database's own fingerprint,
    public.product_fact_fingerprint, is tested the same way in web/db/policyProvisions.test.ts."""
    return (fact_type, category, aspect, _canonical(value), _canonical(conditions))


def conditions(amount=22800, currency="HKD", **extra):
    return {"plan_option": "精選", "deductible_amount": amount, "deductible_currency": currency, **extra}


class SeedTests(unittest.TestCase):
    def setUp(self):
        self.keys = build_vocabulary()["condition_keys"]
        self.by_key = {k["condition_key"]: k for k in self.keys}

    def test_count_and_no_duplicates(self):
        self.assertEqual(len(self.keys), 29)
        self.assertEqual(len(self.by_key), 29)
        self.assertEqual(len(build_vocabulary()["fact_types"]), 103)

    def test_new_keys_are_active_business_conditions(self):
        for key in NEW_KEYS:
            with self.subTest(key):
                self.assertTrue(self.by_key[key]["business_condition"])
                self.assertTrue(self.by_key[key]["active"])
                self.assertNotEqual(self.by_key[key]["value_kind"], "internal")
                self.assertIn(key, vocabulary.BUSINESS_KEYS)
        self.assertEqual((self.by_key["deductible_amount"]["value_kind"], self.by_key["deductible_currency"]["value_kind"]),
                         ("integer", "enum"))
        self.assertNotIn("deductible_hkd", self.by_key)

    def test_original_27_unchanged(self):
        original = sorted((k for k in self.keys if k["condition_key"] not in NEW_KEYS), key=lambda k: k["condition_key"])
        canonical = json.dumps(original, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        self.assertEqual(len(original), 27)
        self.assertEqual(hashlib.sha256(canonical.encode()).hexdigest(), ORIGINAL_27_SHA256)

    def test_seed_file_is_current_deterministic_and_passes_the_loader_preflight(self):
        self.assertEqual(vocabulary.render(), vocabulary.render())
        data, problems = load_vocabulary.preflight(vocabulary.SEED_PATH)
        self.assertEqual(problems, [])
        self.assertEqual(len(data["condition_keys"]), 29)


class ValueContractTests(unittest.TestCase):
    def test_amount(self):
        for amount in (0, 22800):
            with self.subTest(amount):
                business, aspect, _ = normalise_conditions(conditions(amount))
                self.assertEqual(business["deductible_amount"], amount)
                self.assertIsNone(aspect)
        for amount in (-1, "22800", "0", True, False, 22800.0, None):
            with self.subTest(amount), self.assertRaises(ConditionError):
                normalise_conditions(conditions(amount))

    def test_currency(self):
        self.assertEqual(normalise_conditions(conditions(currency="HKD"))[0]["deductible_currency"], "HKD")
        self.assertEqual(normalise_conditions(conditions(currency="USD"))[0]["deductible_currency"], "USD")
        for currency in (1, None, "hkd", "HK$", "港元", "HKDD", ["HKD"]):
            with self.subTest(currency), self.assertRaises(ConditionError):
                normalise_conditions(conditions(currency=currency))

    def test_both_keys_or_neither(self):
        with self.assertRaises(ConditionError):
            normalise_conditions({"deductible_amount": 0})  # zero is still written, never omitted
        with self.assertRaises(ConditionError):
            normalise_conditions({"deductible_currency": "HKD"})
        with self.assertRaises(ConditionError):
            normalise_conditions({"plan_option": "精選", "deductible_hkd": 22800})
        self.assertEqual(normalise_conditions({"plan_option": "精選"})[0], {"plan_option": "精選"})  # unchanged without

    def test_conditions_stay_business_conditions(self):
        business, aspect, metadata = normalise_conditions(conditions(0))
        self.assertEqual(business, conditions(0))
        self.assertIsNone(aspect)
        self.assertNotIn("original_conditions", metadata)  # nothing moved to evidence metadata or the aspect


class FingerprintTests(unittest.TestCase):
    value = {"amount": 22800, "currency": "HKD"}

    def fp(self, conds, value=None):
        return fingerprint("deductible_options", "health_benefits", None, value or self.value, conds)

    def test_amount_and_currency_change_the_fingerprint(self):
        self.assertNotEqual(self.fp(conditions(0)), self.fp(conditions(22800)))
        self.assertNotEqual(self.fp(conditions(currency="HKD")), self.fp(conditions(currency="USD")))
        self.assertNotEqual(self.fp(conditions(0)), self.fp({"plan_option": "精選"}))

    def test_key_order_does_not(self):
        reordered = {"deductible_currency": "HKD", "plan_option": "精選", "deductible_amount": 22800}
        self.assertEqual(self.fp(conditions()), self.fp(reordered))
        self.assertEqual(self.fp(conditions(), {"currency": "HKD", "amount": 22800}), self.fp(conditions()))


if __name__ == "__main__":
    unittest.main()
