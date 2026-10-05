"""Policy facts vs brochure facts (#34): local classification for human review. Changes nothing.

Each policy fact is classified against the same product's brochure facts:
  CONFIRMS             same fact, same scope, same value
  REFINES              same fact and scope; the policy value contains the brochure value and adds detail
                       (or a deductible the brochure lists among the plan's options)
  CONFLICTS            same fact and scope, materially different value
  NEW_CONTRACTUAL_ONLY no brochure fact of that kind (fact type, aspect and identifying conditions)
  UNMATCHED            brochure facts of that kind exist, but their scope (plan, region) cannot be aligned
                       mechanically; a person must decide

A fact's identity is its type, aspect and identifying conditions (what it is about: benefit item, condition type,
treatment…). Scope conditions say where it applies: plan option and region (both printed labels), and the
deductible, which a brochure never states per fact and which is therefore ignored when matching. Printed labels
are compared after NFKC and whitespace removal (benefit items also without footnote marks and 之).

Proposals describe what a reviewer could do; none is applied. CONFIRMS proposes adding the policy evidence to the
existing brochure fact (same meaning, so the same fact: a second fact would duplicate its semantic fingerprint);
anything else proposes a separate needs_review fact with its own evidence. Nothing is approved and no fact is
superseded: review_status is always needs_review and supersedes_fact_id always null.
"""
import json
import unicodedata

from scripts.product_ingestion.facts.db_records import fact_id
from scripts.product_ingestion.facts.model import compact
from scripts.product_ingestion.facts.policy_rules import label_key
from scripts.product_ingestion.facts.vocabulary import normalise_conditions

CLASSES = ("CONFIRMS", "REFINES", "CONFLICTS", "NEW_CONTRACTUAL_ONLY", "UNMATCHED")
SCOPE_KEYS = ("plan_option", "region_zh")
IGNORED_KEYS = ("deductible_amount", "deductible_currency")
LABEL_KEYS = ("benefit_item", "condition_zh")


def _text(value):
    return unicodedata.normalize("NFKC", compact(value))


def _normal(value):
    """Value with every string NFKC-normalised and whitespace-free, for comparison only."""
    if isinstance(value, dict):
        return {key: _normal(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_normal(item) for item in value]
    return _text(value) if isinstance(value, str) else value


def _key(conditions, keys):
    out = {}
    for key, value in conditions.items():
        if key not in keys:
            continue
        out[key] = label_key(value) if key in LABEL_KEYS and isinstance(value, str) else _normal(value)
    return json.dumps(out, ensure_ascii=False, sort_keys=True)


def identity(item):
    conditions, aspect, _ = normalise_conditions(item["conditions"])
    identifying = [key for key in conditions if key not in SCOPE_KEYS + IGNORED_KEYS]
    return item["field"], aspect, _key(conditions, identifying)


def scope(item):
    conditions, _, _ = normalise_conditions(item["conditions"])
    return json.loads(_key(conditions, SCOPE_KEYS))


def covers(brochure_item, policy_item):
    """The brochure fact applies wherever the policy fact does: each of its scope conditions is also the policy
    fact's (a brochure fact without a plan condition speaks for every plan)."""
    policy_scope = scope(policy_item)
    return all(policy_scope.get(key) == value for key, value in scope(brochure_item).items())


def relation(brochure_value, policy_value):
    """equal | refines (policy ⊇ brochure, with more) | differs."""
    brochure, policy = _normal(brochure_value), _normal(policy_value)
    if brochure == policy:
        return "equal"
    if isinstance(brochure, dict) and isinstance(policy, dict) and all(
            key in policy and policy[key] == item for key, item in brochure.items()):
        return "refines"
    return "differs"


def _deductible_listed(brochure_value, policy_value):
    """A per-document deductible against the plan's brochure options: True listed, False not, None not comparable."""
    options = brochure_value.get("options") if isinstance(brochure_value, dict) else None
    if not isinstance(options, list) or not isinstance(policy_value, dict) or "amount" not in policy_value:
        return None
    return {"amount": policy_value["amount"], "currency": policy_value.get("currency")} in options


def _plan_projection(brochure_value, plan):
    """{'by_plan': [{'plan_option': [...], ...}]} → the entry for one plan (without plan_option), or None."""
    if not isinstance(brochure_value, dict) or not isinstance(brochure_value.get("by_plan"), list) or plan is None:
        return None
    for entry in brochure_value["by_plan"]:
        if plan in (entry.get("plan_option") or []):
            return {key: value for key, value in entry.items() if key != "plan_option"}
    return None


def classify(policy_fact, brochure_facts):
    """Returns (class, matched brochure facts, reason)."""
    kind = [b for b in brochure_facts if identity(b) == identity(policy_fact)]
    if not kind:
        return "NEW_CONTRACTUAL_ONLY", [], "no brochure fact of this type, aspect and identifying conditions"
    plan = policy_fact["conditions"].get("plan_option")
    applicable = []  # (brochure fact, the brochure value that speaks for the policy fact's scope, how)
    for b in kind:
        if not covers(b, policy_fact):
            continue
        if isinstance(b["value"], dict) and "by_plan" in b["value"]:
            projected = _plan_projection(b["value"], plan)
            if projected is not None:
                applicable.append((b, projected, f"the brochure's {plan} entry"))
        else:
            applicable.append((b, b["value"], "brochure value"))
    if not applicable:
        return "UNMATCHED", kind, "brochure facts of this kind exist with a different plan or region scope"
    relations = [(b, relation(value, policy_fact["value"]), how) for b, value, how in applicable]
    for wanted, label, verb in (("equal", "CONFIRMS", "equals"), ("refines", "REFINES", "is contained in")):
        matched = [(b, how) for b, r, how in relations if r == wanted]
        if matched:
            return label, [b for b, _ in matched], f"{matched[0][1]} {verb} the policy value"
    if policy_fact["field"] == "deductible_options":
        listed = [b for b, value, _ in applicable if _deductible_listed(value, policy_fact["value"])]
        if listed:
            return "REFINES", listed, "this document's deductible is one of the plan's brochure options"
        if all(_deductible_listed(value, policy_fact["value"]) is False for _, value, _ in applicable):
            return "CONFLICTS", [b for b, _, _ in applicable],                 "this document's deductible is not among the plan's brochure options"
    if any(how != "brochure value" for _, _, how in applicable):
        # A by_plan entry worded differently (e.g. 亞洲 vs 亞洲，包括澳洲及新西蘭) may be the same region under the
        # policy's definitions: a person decides.
        return "UNMATCHED", [b for b, _, _ in applicable], f"the brochure's {plan} entry is worded differently; check definitions"
    return "CONFLICTS", [b for b, _, _ in applicable], "same fact and scope, materially different value"


def _brochure_ref(item, slug, version_label):
    return {"fact_id": fact_id(slug, version_label, item), "field": item["field"], "conditions": item["conditions"],
            "value": item["value"], "page": item["source"]["page"], "evidence": item["evidence"]}


def _proposal(label, policy_fact, matched_refs, slug, version_label):
    if label == "CONFIRMS":
        return {"action": "add_policy_evidence_to_existing_fact", "target_fact_id": matched_refs[0]["fact_id"],
                "resulting_source_authority": "contractual", "review_status": "needs_review",
                "supersedes_fact_id": None,
                "note": "Same semantic fact: the brochure evidence stays; policy evidence rows are added beside it."}
    if label == "UNMATCHED":
        return {"action": "human_alignment_required", "candidate_fact_ids": [r["fact_id"] for r in matched_refs],
                "review_status": "needs_review", "supersedes_fact_id": None}
    return {"action": "propose_separate_fact",
            "proposed_fact_id": fact_id(slug, version_label, policy_fact),
            "related_brochure_fact_ids": [r["fact_id"] for r in matched_refs],
            "source_authority": policy_fact["source_authority"], "review_status": "needs_review",
            "supersedes_fact_id": None}


def compare(policy_doc, brochure_doc):
    """Never edits either input. Returns the comparison document."""
    slug = brochure_doc["product"]["slug"]
    version_label = brochure_doc["product"]["document_version"]
    brochure = brochure_doc["facts"]
    rows, addressed = [], set()
    for policy_fact in policy_doc["facts"]:
        label, matched, reason = classify(policy_fact, brochure)
        refs = [_brochure_ref(b, slug, version_label) for b in matched]
        addressed |= {ref["fact_id"] for ref in refs}
        rows.append({"class": label, "reason": reason, "field": policy_fact["field"],
                     "conditions": policy_fact["conditions"], "scope": policy_fact["scope"],
                     "policy_value": policy_fact["value"], "source_authority": policy_fact["source_authority"],
                     "policy_evidence": [{"filename": e["filename"], "page": e["page"], "evidence": e["evidence"],
                                          "role": e["role"]} for e in policy_fact["evidence"]],
                     "brochure_facts": refs,
                     "proposal": _proposal(label, policy_fact, refs, slug, version_label)})
    counts = {label: sum(row["class"] == label for row in rows) for label in CLASSES}
    not_addressed = [_brochure_ref(b, slug, version_label) for b in brochure
                     if fact_id(slug, version_label, b) not in addressed]
    return {"schema_version": 1, "product": slug, "brochure_version_label": version_label,
            "notice": "Local comparison for human review. Nothing is approved, superseded or written to a database.",
            "counts": counts, "rows": rows,
            "brochure_facts_not_addressed": {"count": len(not_addressed),
                                             "fields": sorted({ref["field"] for ref in not_addressed})}}
