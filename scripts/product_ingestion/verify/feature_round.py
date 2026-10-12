"""One brochure-feature data-apply round (#85) as SQL files, from an explicit allowlist. Writes files only.

    python -m scripts.product_ingestion.verify.feature_round \
        [--allowlist scripts/product_ingestion/verify/feature_round_85.json] \
        [--dryrun data/staging/feature-verify/dryrun.json] [--drafts data/staging/feature-verify/drafts.json] \
        [--output data/staging/feature-verify/round]

The allowlist names every fact of the dry run exactly once: the drafts to insert, the verified verdicts to record, and
the exceptions that are not recorded (with their reasons). The run refuses, writing nothing, if the dry run disagrees
with it in any way (a fact missing or extra, another result or reason, another policy or verifier version, a draft that
is not in the drafts file or did not pass the local import preflight). record.py --facts-only would take the whole
verdict file, exceptions included; this does not.

Output (local, git-ignored):
  1-precheck.sql      read only: the round's facts, approvals, machine status, usability, conflicts, versions.
  2-apply.dryrun.sql  begin; the apply block; this round's results only; rollback.
  3-apply.sql         the apply block alone: ONE statement (a DO block), so any failure rolls back the whole round
                      whatever the client does with multi-statement files.
  4-postcheck.sql     read only: the same as 1, to compare.
  5-rollback.dryrun.sql / 6-rollback.sql   per-fact exception records for this round's verified facts only.
  round.json          the exact lists, for the report.

The apply block checks before writing (drafts absent, existing facts present, no human approval or withdrawal on any
fact it verifies) and after (every allowlisted fact is usable on machine_verification; versions' rows and readiness
unchanged; the not-recorded facts' machine status unchanged), raising on any difference. Running a file still needs
its own authorisation; nothing here connects to a database.
"""
import argparse
import json
import sys
from pathlib import Path

from scripts.product_ingestion.facts import vocabulary
from scripts.product_ingestion.facts.write_facts import build_payload, preflight
from scripts.product_ingestion.verify import record, rules

TAG = "$round$"
DRAFT_NOTE = "brochure feature dependency (#85); deterministic extraction; needs_review"


class RoundError(Exception):
    pass


def _reason_matches(expected, reasons):
    return any(r == expected or (expected.endswith(":") and r.startswith(expected)) for r in reasons)


def check(allowlist, dryrun, drafts):
    """Returns the dry-run facts of the round by id; raises RoundError on any disagreement."""
    problems = []
    if (allowlist["policy_version"], allowlist["verifier_version"]) != (rules.POLICY_VERSION, rules.VERIFIER_VERSION):
        problems.append("allowlist policy/verifier version is not the current one")
    if (dryrun.get("policy_version"), dryrun.get("verifier_version")) != (rules.POLICY_VERSION, rules.VERIFIER_VERSION):
        problems.append("dry run was produced by another policy or verifier version")
    if sorted(dryrun["products"]) != sorted(allowlist["products"]):
        problems.append(f"dry run products {sorted(dryrun['products'])} are not the allowlist's")
    facts = {}
    for slug, product in dryrun["products"].items():
        if product.get("checks"):
            problems.append(f"{slug}: product-level checks present; a feature round records none")
        for fact in product["facts"]:
            if fact["fact_id"] in facts:
                problems.append(f"{fact['fact_id']}: twice in the dry run")
            facts[fact["fact_id"]] = {**fact, "product": slug}
    for fact_id, fact in facts.items():
        shas = {sha for _filename, sha in fact.get("documents", [])}
        if shas != {allowlist["documents"][fact["product"]]}:
            problems.append(f"{fact_id}: evidence documents {sorted(shas)} are not the allowlisted brochure")
    verified = [e["fact_id"] for e in allowlist["record_verified"]]
    skipped = [e["fact_id"] for e in allowlist["not_recorded"]]
    listed = verified + skipped
    if len(set(listed)) != len(listed):
        problems.append("a fact is listed more than once in the allowlist")
    for missing in sorted(set(facts) - set(listed)):
        problems.append(f"{missing}: in the dry run but not in the allowlist")
    for extra in sorted(set(listed) - set(facts)):
        problems.append(f"{extra}: in the allowlist but not in the dry run")
    for entry in allowlist["record_verified"]:
        fact = facts.get(entry["fact_id"])
        if fact and (fact["result"] != "verified" or fact["product"] != entry["product"]):
            problems.append(f"{entry['fact_id']}: allowlisted as verified for {entry['product']}, dry run says {fact['result']} for {fact['product']}")
    for entry in allowlist["not_recorded"]:
        fact = facts.get(entry["fact_id"])
        if fact and (fact["result"] != "exception" or fact["product"] != entry["product"] or not _reason_matches(entry["reason"], fact["reasons"])):
            problems.append(f"{entry['fact_id']}: allowlisted as exception {entry['reason']}, dry run says {fact['result']} {fact['reasons']}")
    draft_ids = [d["id"] for d in drafts]
    if sorted(draft_ids) != sorted(allowlist["insert_drafts"]):
        problems.append(f"drafts file {sorted(draft_ids)} is not the allowlist's insert_drafts")
    for fact_id in allowlist["insert_drafts"]:
        if fact_id not in verified:
            problems.append(f"{fact_id}: a draft is inserted only if its verified verdict is recorded in the same round")
        elif not facts[fact_id].get("draft"):
            problems.append(f"{fact_id}: not marked as a draft in the dry run")
    for fact_id in verified:
        if fact_id in facts and facts[fact_id].get("draft") and fact_id not in allowlist["insert_drafts"]:
            problems.append(f"{fact_id}: a draft verdict without inserting the draft")
    if problems:
        raise RoundError("\n".join(problems))
    return facts


def draft_batch(drafts, catalog_batch, seed):
    """The import batch of the drafts alone (notes say what they are), after the writer's own offline preflight."""
    facts = [{**d, "notes": DRAFT_NOTE} for d in drafts]
    records = {"catalog_batch": catalog_batch, "facts": facts, "report": {"unrepresentable": [], "conflict_groups": []}}
    _summary, problems = preflight(records, seed)
    if problems:
        raise RoundError("draft preflight: " + "; ".join(problems))
    return build_payload(records)


def _ids(ids):
    return "array[" + ", ".join(f"'{i}'" for i in ids) + "]::uuid[]"


def _versions_snapshot(products):
    pairs = " or ".join(f"(p.slug = '{slug}' and v.version_label = '{label}')" for slug, label in sorted(products.items()))
    return ("(select jsonb_object_agg(p.slug, jsonb_build_object('product', to_jsonb(p), 'version', to_jsonb(v), "
            "'readiness', public.product_version_readiness(v.id))) from public.products p join public.product_versions v "
            f"on v.product_id = p.id where {pairs})")


def _machine_snapshot(ids_sql):
    return ("(select coalesce(jsonb_object_agg(s.product_fact_id, jsonb_build_object('seq', s.seq, 'result', s.result, 'valid', s.valid)), '{}') "
            f"from public.product_fact_machine_status s where s.product_fact_id = any({ids_sql}))")


def _block(name, body):
    text = f"do {TAG}\n{body}\nend {TAG};\n"
    if text.count(TAG) != 2:
        raise RoundError(f"{name}: the dollar-quote tag {TAG} appears inside the block")
    return text


def apply_block(allowlist, verdict_calls, batch):
    verified = [e["fact_id"] for e in allowlist["record_verified"]]
    drafts = allowlist["insert_drafts"]
    existing = [i for i in verified if i not in drafts]
    skipped = [e["fact_id"] for e in allowlist["not_recorded"]]
    body = f"""declare
  v_verified uuid[] := {_ids(verified)};
  v_drafts uuid[] := {_ids(drafts)};
  v_existing uuid[] := {_ids(existing)};
  v_skipped uuid[] := {_ids(skipped)};
  v_versions_before jsonb;
  v_skipped_before jsonb;
  v_import jsonb;
  v_n int;
begin
  -- Before: the round starts from the state the dry run assumed, or nothing is written.
  if exists (select 1 from public.product_facts where id = any(v_drafts)) then
    raise exception 'round {allowlist['round']}: a draft fact id already exists';
  end if;
  select count(*) into v_n from public.product_facts where id = any(v_existing) and review_status = 'needs_review';
  if v_n <> {len(existing)} then
    raise exception 'round {allowlist['round']}: expected {len(existing)} existing needs_review facts, found %', v_n;
  end if;
  -- A human approval (or its withdrawal) would make the machine verdict redundant and a later rollback ineffective.
  if exists (select 1 from public.product_fact_approval_withdrawals where product_fact_id = any(v_verified)) then
    raise exception 'round {allowlist['round']}: an allowlisted fact has a withdrawn human approval';
  end if;
  v_versions_before := {_versions_snapshot(allowlist['products'])};
  if (select count(*) from jsonb_object_keys(v_versions_before)) <> {len(allowlist['products'])} then
    raise exception 'round {allowlist['round']}: product versions not found';
  end if;
  v_skipped_before := {_machine_snapshot('v_skipped')};

  -- 1. The drafts: created as needs_review through the facts importer (refuses on any blocker).
  v_import := public.product_facts_apply_import({record._literal(batch)});
  if (v_import -> 'facts' ->> 'create')::int <> {len(drafts)} or (v_import -> 'facts' ->> 'exists')::int <> 0
     or (v_import -> 'evidence' ->> 'create')::int <> {sum(len(f['evidence']) for f in batch['facts'])} then
    raise exception 'round {allowlist['round']}: draft import was not exactly the planned creates: %', v_import;
  end if;

  -- 2. The verified verdicts, and only these (each call refuses other content, policy or documents).
{chr(10).join('  perform ' + call.removeprefix('select ').removesuffix(' as r;') + ';' for call in verdict_calls)}

  -- After: every allowlisted fact usable on its machine verification, nothing else changed.
  select count(*) into v_n from public.product_fact_usability u join public.product_fact_machine_status s on s.product_fact_id = u.product_fact_id
   where u.product_fact_id = any(v_verified) and u.usable and u.basis = 'machine_verification' and u.review_status = 'needs_review'
     and s.valid and s.result = 'verified' and s.verifier_version = '{allowlist['verifier_version']}' and s.policy_version = '{allowlist['policy_version']}';
  if v_n <> {len(verified)} then
    raise exception 'round {allowlist['round']}: expected {len(verified)} usable machine-verified facts, found %', v_n;
  end if;
  if {_versions_snapshot(allowlist['products'])} is distinct from v_versions_before then
    raise exception 'round {allowlist['round']}: a product, version or readiness changed';
  end if;
  if {_machine_snapshot('v_skipped')} is distinct from v_skipped_before then
    raise exception 'round {allowlist['round']}: a not-recorded fact changed';
  end if;
  raise notice 'round {allowlist['round']} applied: % drafts, % verified', {len(drafts)}, {len(verified)};"""
    return _block("apply", body)


def rollback_block(allowlist, rollback_calls):
    verified = [e["fact_id"] for e in allowlist["record_verified"]]
    body = f"""declare
  v_verified uuid[] := {_ids(verified)};
  v_versions_before jsonb;
  v_n int;
begin
  -- Only this round's facts, and only while their latest record is still a valid verified one.
  select count(*) into v_n from public.product_fact_machine_status s
   where s.product_fact_id = any(v_verified) and s.valid and s.result = 'verified' and s.verifier_version = '{allowlist['verifier_version']}';
  if v_n <> {len(verified)} then
    raise exception 'round {allowlist['round']} rollback: expected {len(verified)} facts whose latest record is verified, found %', v_n;
  end if;
  v_versions_before := {_versions_snapshot(allowlist['products'])};

{chr(10).join('  perform ' + call.removeprefix('select ').removesuffix(' as r;') + ';' for call in rollback_calls)}

  -- The exception must really take each fact out of use: a human approval would keep it usable.
  select count(*) into v_n from public.product_fact_usability u
   where u.product_fact_id = any(v_verified) and u.human_approved;
  if v_n > 0 then
    raise exception 'round {allowlist['round']} rollback: % facts are human-approved; an exception does not remove them (withdraw the approval through product_fact_approval_withdraw, which needs an admin)', v_n;
  end if;
  select count(*) into v_n from public.product_fact_usability u join public.product_fact_machine_status s on s.product_fact_id = u.product_fact_id
   where u.product_fact_id = any(v_verified) and not u.usable and u.basis is null and s.valid and s.result = 'exception';
  if v_n <> {len(verified)} then
    raise exception 'round {allowlist['round']} rollback: expected {len(verified)} unusable facts, found %', v_n;
  end if;
  if {_versions_snapshot(allowlist['products'])} is distinct from v_versions_before then
    raise exception 'round {allowlist['round']} rollback: a product, version or readiness changed';
  end if;
  raise notice 'round {allowlist['round']} rolled back: % facts recorded as exception', {len(verified)};"""
    return _block("rollback", body)


def status_query(allowlist, this_transaction=False):
    """Read-only, this round's facts only (never the whole verification table)."""
    rows = ([(e["fact_id"], e["product"], "record_verified" + (" (draft insert)" if e["fact_id"] in allowlist["insert_drafts"] else ""), e["note"])
             for e in allowlist["record_verified"]]
            + [(e["fact_id"], e["product"], f"not_recorded: {e['category']}", e["note"]) for e in allowlist["not_recorded"]])
    values = ",\n  ".join("('{}', '{}', '{}', '{}')".format(*(str(x).replace("'", "''") for x in row)) for row in rows)
    recorded_now = (", (select count(*) from public.product_fact_machine_verifications m where m.product_fact_id = f.id and m.created_at = now()) as recorded_in_this_transaction"
                    if this_transaction else "")
    return f"""with round(id, product, planned, note) as (values
  {values}
)
select r.product, r.planned, r.note, r.id, f.id is not null as exists_in_db, v.version_label, f.fact_type, f.fact_aspect, f.review_status,
       u.human_approved, u.approval_withdrawn, s.result as latest_machine_result, s.verifier_version, s.policy_version, s.valid as machine_record_valid,
       u.basis, u.gate_use, u.source_usable, u.usable,
       (select count(*) from public.product_fact_relations x where x.relation_type = 'conflicts' and (x.source_fact_id = f.id or x.target_fact_id = f.id)) as conflicts{recorded_now}
from round r
left join public.product_facts f on f.id = r.id::uuid
left join public.product_versions v on v.id = f.product_version_id
left join public.product_fact_usability u on u.product_fact_id = f.id
left join public.product_fact_machine_status s on s.product_fact_id = f.id
order by r.product, r.planned, r.id;
"""


def versions_query(allowlist):
    pairs = " or ".join(f"(p.slug = '{slug}' and v.version_label = '{label}')" for slug, label in sorted(allowlist["products"].items()))
    return ("select p.slug, p.status as product_status, v.version_label, v.status as version_status, v.publish_basis, "
            f"public.product_version_readiness(v.id) as readiness from public.products p join public.product_versions v on v.product_id = p.id where {pairs} order by p.slug;\n")


def documents_query(allowlist):
    expected = " or ".join(f"(p.slug = '{slug}' and d.sha256 = '{sha}')" for slug, sha in sorted(allowlist["documents"].items()))
    slugs = ", ".join(f"'{slug}'" for slug in sorted(allowlist["products"]))
    return ("select p.slug, d.document_type, d.source_url, d.sha256, d.active, "
            f"({expected}) as is_allowlisted_brochure from public.product_documents d join public.products p on p.id = d.product_id "
            f"where p.slug in ({slugs}) order by p.slug, d.source_url;\n")


def check_sql(allowlist, title, command="<this file>"):
    return (f"-- {title} for round {allowlist['round']} ({allowlist['issue']}). Read only: writes nothing.\n"
            f"--   npx supabase@2.117.0 db query --linked -f {command}\n"
            "-- Generated by scripts/product_ingestion/verify/feature_round.py from the allowlist; this round's facts only.\n"
            "-- Stop before applying if: a draft id exists; an existing fact is missing, not needs_review, human-approved or\n"
            "-- withdrawn; a fact to verify has conflicts; a brochure SHA-256 differs; a version is not as expected.\n\n"
            "begin transaction read only;\n\n" + versions_query(allowlist) + "\n" + documents_query(allowlist) + "\n"
            + status_query(allowlist) + "\nrollback;\n")


COMMITTED_CHECK = Path("scripts/product_ingestion/verify/feature_readonly_check.sql")


def committed_check(allowlist):
    """The read-only check kept in Git: this allowlist's precheck (a test keeps the two identical)."""
    return check_sql(allowlist, "Read-only database check", COMMITTED_CHECK.as_posix())


def build(allowlist, dryrun, drafts, catalog_batch, seed, manifest, import_dir):
    facts = check(allowlist, dryrun, drafts)
    by_id = {d["id"]: d for d in drafts}
    batch = draft_batch([by_id[i] for i in allowlist["insert_drafts"]], catalog_batch, seed)
    urls = {d["filename"]: d["source_url"] for p in manifest["products"] for d in p["documents"]}
    verdict_calls, rollback_calls = [], []
    for entry in allowlist["record_verified"]:
        fact = facts[entry["fact_id"]]
        documents = record.documents_for(fact, urls, import_dir)
        verdict_calls.append(record.fact_call(fact, documents))
        rollback_calls.append(record.fact_call({**fact, "result": "exception", "method": f"rollback:{allowlist['issue']}",
                                                "reasons": [f"rolled_back:round {allowlist['round']}"], "locations": []}, documents))
    apply = apply_block(allowlist, verdict_calls, batch)
    rollback = rollback_block(allowlist, rollback_calls)
    summary = status_query(allowlist, this_transaction=True)
    files = {
        "1-precheck.sql": check_sql(allowlist, "Before applying"),
        "2-apply.dryrun.sql": f"-- Dry run of round {allowlist['round']}: everything is rolled back.\nbegin;\n{apply}\n{versions_query(allowlist)}\n{summary}\nrollback;\n",
        "3-apply.sql": f"-- Round {allowlist['round']} ({allowlist['issue']}): one DO block, so any failure rolls back the whole round.\n{apply}",
        "4-postcheck.sql": check_sql(allowlist, "After applying"),
        "5-rollback.dryrun.sql": f"-- Dry run of the rollback of round {allowlist['round']}: everything is rolled back.\nbegin;\n{rollback}\n{versions_query(allowlist)}\n{summary}\nrollback;\n",
        "6-rollback.sql": f"-- Rollback of round {allowlist['round']} ({allowlist['issue']}): this round's facts only; one DO block.\n{rollback}",
    }
    summary_json = {
        "round": allowlist["round"], "policy_version": allowlist["policy_version"], "verifier_version": allowlist["verifier_version"],
        "insert_drafts": allowlist["insert_drafts"],
        "record_verified": [e["fact_id"] for e in allowlist["record_verified"]],
        "not_recorded": {e["fact_id"]: e["category"] for e in allowlist["not_recorded"]},
        "counts": {"dry_run_facts": len(facts), "insert_drafts": len(allowlist["insert_drafts"]),
                   "record_verified": len(allowlist["record_verified"]), "not_recorded": len(allowlist["not_recorded"]),
                   "draft_evidence_rows": sum(len(f["evidence"]) for f in batch["facts"])},
    }
    return files, summary_json


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--allowlist", type=Path, default=Path("scripts/product_ingestion/verify/feature_round_85.json"))
    parser.add_argument("--dryrun", type=Path, default=Path("data/staging/feature-verify/dryrun.json"))
    parser.add_argument("--drafts", type=Path, default=Path("data/staging/feature-verify/drafts.json"))
    parser.add_argument("--records", type=Path, default=Path("data/staging/product-facts/db-records.json"))
    parser.add_argument("--manifest", type=Path, default=Path("data/import/manulife/manifest.json"))
    parser.add_argument("--import-dir", type=Path, default=Path("data/import/manulife"))
    parser.add_argument("--output", type=Path, default=Path("data/staging/feature-verify/round"))
    args = parser.parse_args(argv)
    load = lambda path: json.loads(path.read_text(encoding="utf-8"))  # noqa: E731
    try:
        files, summary = build(load(args.allowlist), load(args.dryrun), load(args.drafts)["facts"], load(args.records)["catalog_batch"],
                               json.loads(vocabulary.SEED_PATH.read_text(encoding="utf-8")), load(args.manifest), args.import_dir)
    except RoundError as error:
        print(f"Refused; nothing written:\n{error}", file=sys.stderr)
        return 1
    args.output.mkdir(parents=True, exist_ok=True)
    for name, text in files.items():
        (args.output / name).write_text(text, encoding="utf-8", newline="\n")
    (args.output / "round.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
    print(json.dumps(summary["counts"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
