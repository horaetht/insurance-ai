"""Product Facts vocabulary loader (#31.5): data/catalog/product-fact-vocabulary.json → Supabase Development.

    python -m scripts.product_ingestion.facts.load_vocabulary --preflight-only   # local checks, no network
    python -m scripts.product_ingestion.facts.load_vocabulary --dry-run          # plan on Development, no writes
    python -m scripts.product_ingestion.facts.load_vocabulary --apply            # write to Development
        [--vocabulary data/catalog/product-fact-vocabulary.json]

One mode is required; nothing is written without --apply. Before any network request the seed file must be
current (identical to what scripts.product_ingestion.facts.vocabulary generates) and the Development guard of
the catalog writer must pass: SUPABASE_PROJECT_REF and EXPECTED_SUPABASE_PROJECT_REF equal the committed
supabase/development-project.json ref (and the CLI linked ref, if any), SUPABASE_SECRET_KEY set. There is no
Production configuration. The database side (public.product_fact_vocabulary_plan / _apply) reports create /
update / unchanged per row, never deletes, never reactivates an inactive row, and writes in one transaction.
"""
import argparse
import json
import os
import sys
from pathlib import Path

from scripts.product_ingestion.facts import vocabulary
from scripts.product_ingestion.manulife.write_catalog import GuardError, http_rpc, resolve_target

PLAN_FUNCTION = "product_fact_vocabulary_plan"
APPLY_FUNCTION = "product_fact_vocabulary_apply"


def preflight(path):
    """Returns (vocabulary, problems). The file must parse and be exactly the generated seed."""
    try:
        text = Path(path).read_text(encoding="utf-8")
        data = json.loads(text)
    except (OSError, ValueError) as error:
        return None, [f"cannot read {path}: {type(error).__name__}"]
    problems = []
    if text.replace("\r\n", "\n") != vocabulary.render():
        problems.append(f"{path} is not the generated seed: run python -m scripts.product_ingestion.facts.vocabulary --write")
    if data.get("schema_version") != vocabulary.SEED_SCHEMA_VERSION:
        problems.append(f"schema_version must be {vocabulary.SEED_SCHEMA_VERSION}")
    for section, key in (("fact_types", "fact_type"), ("condition_keys", "condition_key")):
        names = [item.get(key) for item in data.get(section) or []]
        if not names or len(names) != len(set(names)):
            problems.append(f"{section}: empty or duplicate {key}")
    return data, problems


def payload(data):
    """Only the two tables' rows go to the database (document_authority is documentation)."""
    return {"p_vocabulary": {"schema_version": data["schema_version"], "fact_types": data["fact_types"],
                             "condition_keys": data["condition_keys"]}}


def summarise(plan, out):
    for section, key in (("fact_types", "fact_type"), ("condition_keys", "condition_key")):
        tally = {}
        for item in plan.get(section, []):
            tally[item["action"]] = tally.get(item["action"], 0) + 1
        print(f"  {section}: {dict(sorted(tally.items()))}", file=out)
        for item in plan.get(section, []):
            if item["action"] != "unchanged":
                changes = f" ({', '.join(item['changes'])})" if item.get("changes") else ""
                print(f"    - {item['action']:<9} {item[key]}{changes}", file=out)
        unlisted = (plan.get("unlisted") or {}).get(section) or []
        if unlisted:
            print(f"  {section} not in the file (kept, never deleted): {', '.join(unlisted)}", file=out)
    for blocker in plan.get("blockers", []):
        print(f"  BLOCKER: {json.dumps(blocker, ensure_ascii=False)}", file=out)


def main(argv=None, env=None, transport=http_rpc, out=sys.stdout, err=sys.stderr):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preflight-only", action="store_true", help="local checks only; no credentials, no network")
    mode.add_argument("--dry-run", action="store_true", help="plan against Development; zero writes")
    mode.add_argument("--apply", action="store_true", help="write the vocabulary to Development")
    parser.add_argument("--vocabulary", type=Path, default=vocabulary.SEED_PATH)
    args = parser.parse_args(argv)
    env = os.environ if env is None else env

    data, problems = preflight(args.vocabulary)
    if problems:
        print("Preflight blocked; nothing sent to the database:", file=err)
        for problem in problems:
            print(f"  {problem}", file=err)
        return 1
    print(f"Preflight passed: {len(data['fact_types'])} fact types, {len(data['condition_keys'])} condition keys.",
          file=out)
    if args.preflight_only:
        return 0

    try:
        project_ref, secret = resolve_target(env)
    except GuardError as error:
        print(f"Refused: {error}", file=err)
        return 2
    function = APPLY_FUNCTION if args.apply else PLAN_FUNCTION
    print(f"Target: Supabase Development project {project_ref} ({'APPLY' if args.apply else 'dry-run, no writes'})", file=out)
    status, body = transport(project_ref, secret, function, payload(data))
    if status != 200 or not isinstance(body, dict):
        message = body if isinstance(body, dict) else {}
        print(f"Database call failed ({status}): {message.get('message')} {message.get('details') or ''}".rstrip(),
              file=err)
        return 1
    summarise(body, out)
    if body.get("blockers"):
        print("Blocked by the database plan; nothing written.", file=err)
        return 1
    print("Applied." if args.apply else "Dry run only: nothing was written.", file=out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
