-- Product Facts writer (#32): deterministic, idempotent, atomic import of extracted facts, service_role only.
--
-- 1. product_facts.semantic_fingerprint: sha256 of the canonical JSONB text of
--      [fact_type, category, fact_aspect, value_jsonb, conditions_jsonb]
--    computed by a trigger on every insert and update (never trusted from a caller), unique per product
--    version. It is the fact's semantic identity: the same statement re-extracted is the same fact; a
--    different value, condition or aspect is a different fact (so conflicts still coexist). Review fields,
--    confidence, notes, rule scope and extraction method are deliberately not part of it.
--    Canonical form = PostgreSQL jsonb text output: object keys are de-duplicated and ordered (by length,
--    then bytes), whitespace is fixed, array order is kept. Numbers are not rewritten (1 and 1.0 differ).
--
-- 2. product_facts_resolve_import(batch)  STABLE: resolves every reference (insurer, product, version,
--    documents, vocabulary, condition keys), computes fingerprints, decides create / exists per fact and per
--    evidence row, and lists blockers. Shared by plan and apply so they cannot disagree.
--    product_facts_plan_import(batch)     STABLE: summary of the above. Used for --dry-run.
--    product_facts_apply_import(batch)    takes an advisory lock, re-resolves in the same transaction,
--                                         refuses if anything is blocked, inserts, then runs every deferred
--                                         constraint check before returning. Any error rolls back the batch.
--
-- Rules: new facts are needs_review with no reviewer, note or supersedes link; an existing fact (same version
-- and fingerprint) is reused and never updated, so a human decision survives re-import; evidence is added only
-- where the exact fragment (document, page, text) is missing; nothing is superseded automatically; a batch
-- whose source_authority differs from what its evidence supports is blocked. Only product_facts and
-- product_fact_evidence are written.
--
-- batch: {"schema_version": 1, "insurer_slug": "manulife-hk",
--         "facts": [{"id", "product_slug", "version_label", "fact_type", "category", "fact_aspect", "value_jsonb",
--                    "conditions_jsonb", "value_shape", "confidence", "review_status", "extraction_method",
--                    "rule_scope", "notes", "source_authority",
--                    "evidence": [{"document": {"product_slug", "source_url", "sha256"}, "page_number",
--                                  "source_section", "evidence_text", "extraction_metadata"}]}]}

create function public.product_fact_fingerprint(
  p_fact_type text, p_category text, p_fact_aspect text, p_value jsonb, p_conditions jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(
    jsonb_build_array(p_fact_type, p_category, p_fact_aspect, p_value, p_conditions)::text, 'UTF8')), 'hex')
$$;

alter table public.product_facts add column semantic_fingerprint text;
update public.product_facts
  set semantic_fingerprint = public.product_fact_fingerprint(fact_type, category, fact_aspect, value_jsonb, conditions_jsonb);
alter table public.product_facts alter column semantic_fingerprint set not null;

comment on column public.product_facts.semantic_fingerprint is
  'sha256 of canonical [fact_type, category, fact_aspect, value_jsonb, conditions_jsonb]; set by trigger.';

create function public.product_facts_set_fingerprint()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Always recomputed from the (immutable) content, so a caller cannot supply a misleading identity.
  new.semantic_fingerprint := public.product_fact_fingerprint(
    new.fact_type, new.category, new.fact_aspect, new.value_jsonb, new.conditions_jsonb);
  return new;
end;
$$;

-- Fires after product_facts_guard (alphabetical order), which already refuses changes to the content.
create trigger product_facts_set_fingerprint before insert or update on public.product_facts
  for each row execute function public.product_facts_set_fingerprint();

-- The same statement once per version. Different values / conditions / aspects (conflicts) stay separate.
create unique index product_facts_version_fingerprint_key
  on public.product_facts (product_version_id, semantic_fingerprint);

-- ---------------------------------------------------------------------------------------------------
create function public.product_facts_import_blocker(p_fact jsonb, p_index integer, p_blocker text, p_detail text)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select jsonb_build_object('fact', p_index, 'id', p_fact ->> 'id', 'product', p_fact ->> 'product_slug',
                            'fact_type', p_fact ->> 'fact_type', 'blocker', p_blocker, 'detail', p_detail)
$$;

create function public.product_facts_resolve_import(p_batch jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_insurer_id uuid;
  v_fact jsonb;
  v_index integer;
  v_evidence jsonb;
  v_evidence_index integer;
  v_product_id uuid;
  v_version_id uuid;
  v_document public.product_documents;
  v_existing public.product_facts;
  v_found boolean;
  v_fingerprint text;
  v_key text;
  v_problem text;
  v_blocked boolean;
  v_text text;
  v_fragment text;
  v_fragments text[];
  v_seen text[] := '{}';
  v_authorities text[];
  v_strongest text;
  v_evidence_out jsonb;
  v_out jsonb := '[]';
  v_blockers jsonb := '[]';
  v_block jsonb;
begin
  if p_batch ->> 'schema_version' is distinct from '1' or jsonb_typeof(p_batch -> 'facts') is distinct from 'array' then
    raise exception 'facts batch needs schema_version 1 and a facts array';
  end if;
  select id into v_insurer_id from public.insurers where slug = p_batch ->> 'insurer_slug';
  if v_insurer_id is null then
    return jsonb_build_object('facts', '[]'::jsonb, 'blockers', jsonb_build_array(jsonb_build_object(
      'fact', null, 'blocker', 'unresolved_insurer', 'detail', p_batch ->> 'insurer_slug')));
  end if;

  for v_fact, v_index in
    select value, (ordinality - 1)::integer from jsonb_array_elements(p_batch -> 'facts') with ordinality
  loop
    v_block := '[]';

    -- Shape and review state of the incoming record.
    v_problem := case
      when jsonb_typeof(v_fact) is distinct from 'object' then 'fact is not an object'
      when coalesce(v_fact ->> 'id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then 'id must be a uuid'
      when coalesce(jsonb_typeof(v_fact -> 'value_jsonb'), 'missing') not in ('object', 'array')
        or v_fact -> 'value_jsonb' in ('{}'::jsonb, '[]'::jsonb) then 'value_jsonb must be a non-empty object or array'
      when jsonb_typeof(v_fact -> 'conditions_jsonb') is distinct from 'object' then 'conditions_jsonb must be an object'
      when v_fact ? 'fact_aspect' and jsonb_typeof(v_fact -> 'fact_aspect') not in ('null', 'string') then 'fact_aspect must be text or null'
      when coalesce(v_fact ->> 'fact_aspect', 'x') !~ '^[a-z][a-z0-9_]*$' then 'fact_aspect format'
      when v_fact ->> 'confidence' is null or v_fact ->> 'confidence' not in ('high', 'medium', 'low') then 'confidence'
      when v_fact ->> 'extraction_method' is null
        or v_fact ->> 'extraction_method' not in ('deterministic', 'ai', 'hybrid', 'manual') then 'extraction_method'
      when v_fact ->> 'value_shape' is null or v_fact ->> 'value_shape' not in ('scalar', 'range', 'money', 'percentage',
        'duration', 'enum', 'list', 'object', 'conditional_matrix', 'formula', 'textual_rule') then 'value_shape'
      when v_fact ->> 'rule_scope' is not null
        and v_fact ->> 'rule_scope' not in ('pilot_v1', 'generic', 'category', 'layout', 'product') then 'rule_scope'
      when v_fact ->> 'source_authority' is null or v_fact ->> 'source_authority' not in ('contractual', 'regulatory',
        'product_summary', 'pricing_reference', 'operational_reference', 'unclassified') then 'source_authority'
    end;
    if v_problem is not null then
      v_blockers := v_blockers || public.product_facts_import_blocker(v_fact, v_index, 'invalid_fact', v_problem);
      continue;
    end if;
    if v_fact ->> 'review_status' is distinct from 'needs_review' or exists (
      select 1 from unnest(array['reviewed_by', 'reviewed_at', 'review_note', 'supersedes_fact_id']) as k(name)
      where v_fact ? k.name and jsonb_typeof(v_fact -> k.name) <> 'null') then
      v_blockers := v_blockers || public.product_facts_import_blocker(v_fact, v_index, 'invalid_review_state',
        'imports create needs_review facts only, without reviewer, note or supersedes link');
      continue;
    end if;

    -- References.
    select id into v_product_id from public.products
    where insurer_id = v_insurer_id and slug = v_fact ->> 'product_slug';
    if v_product_id is null then
      v_blockers := v_blockers || public.product_facts_import_blocker(v_fact, v_index, 'unresolved_product', v_fact ->> 'product_slug');
      continue;
    end if;
    select id into v_version_id from public.product_versions
    where product_id = v_product_id and version_label = v_fact ->> 'version_label';
    if v_version_id is null then
      v_blockers := v_blockers || public.product_facts_import_blocker(v_fact, v_index, 'unresolved_version', v_fact ->> 'version_label');
      continue;
    end if;
    if not exists (select 1 from public.product_fact_types t where t.fact_type = v_fact ->> 'fact_type'
                   and t.category = v_fact ->> 'category' and t.active) then
      v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'unknown_fact_type',
        concat(v_fact ->> 'fact_type', ' / ', v_fact ->> 'category'));
    end if;
    for v_key in select jsonb_object_keys(v_fact -> 'conditions_jsonb') loop
      if not exists (select 1 from public.product_condition_keys k
                     where k.condition_key = v_key and k.active and k.business_condition) then
        v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'invalid_condition_key', v_key);
      end if;
    end loop;

    -- Identity.
    v_fingerprint := public.product_fact_fingerprint(v_fact ->> 'fact_type', v_fact ->> 'category',
      v_fact ->> 'fact_aspect', v_fact -> 'value_jsonb', v_fact -> 'conditions_jsonb');
    if (v_version_id::text || ':' || v_fingerprint) = any (v_seen) then
      v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'duplicate_fact_in_batch', v_fingerprint);
    end if;
    v_seen := v_seen || (v_version_id::text || ':' || v_fingerprint);
    select * into v_existing from public.product_facts
    where product_version_id = v_version_id and semantic_fingerprint = v_fingerprint;
    v_found := found;
    if v_found and (v_existing.fact_type, v_existing.category, v_existing.fact_aspect, v_existing.value_jsonb,
                    v_existing.conditions_jsonb)
                   is distinct from
                   (v_fact ->> 'fact_type', v_fact ->> 'category', v_fact ->> 'fact_aspect', v_fact -> 'value_jsonb',
                    v_fact -> 'conditions_jsonb') then
      v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'fingerprint_collision', v_existing.id::text);
    end if;
    if not v_found and exists (select 1 from public.product_facts where id = (v_fact ->> 'id')::uuid) then
      v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'fact_id_conflict',
        'a different fact already uses this id');
    end if;

    -- Evidence.
    if jsonb_typeof(v_fact -> 'evidence') is distinct from 'array' or jsonb_array_length(v_fact -> 'evidence') = 0 then
      v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'no_evidence', null);
    end if;
    v_authorities := case when v_found then array(
      select public.product_document_source_authority(d.document_type)
      from public.product_fact_evidence e join public.product_documents d on d.id = e.product_document_id
      where e.product_fact_id = v_existing.id) else '{}' end;
    v_evidence_out := '[]';
    v_fragments := '{}';
    for v_evidence, v_evidence_index in
      select value, (ordinality - 1)::integer
      from jsonb_array_elements(case when jsonb_typeof(v_fact -> 'evidence') = 'array' then v_fact -> 'evidence' else '[]' end)
        with ordinality
    loop
      if v_evidence #>> '{document,product_slug}' is distinct from v_fact ->> 'product_slug' then
        v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'document_product_mismatch',
          concat('evidence ', v_evidence_index, ': ', v_evidence #>> '{document,product_slug}'));
        continue;
      end if;
      select * into v_document from public.product_documents d
      where d.product_id = v_product_id and d.active and d.source_url = v_evidence #>> '{document,source_url}'
        and (v_evidence #>> '{document,sha256}' is null or d.sha256 = v_evidence #>> '{document,sha256}');
      if not found then
        v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'unresolved_document',
          concat('evidence ', v_evidence_index, ': ', v_evidence #>> '{document,source_url}'));
        continue;
      end if;
      if v_document.product_version_id is not null and v_document.product_version_id <> v_version_id then
        v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'document_version_mismatch',
          concat('evidence ', v_evidence_index));
        continue;
      end if;
      v_text := v_evidence ->> 'evidence_text';
      v_problem := case
        when jsonb_typeof(v_evidence -> 'page_number') is distinct from 'number'
          or (v_evidence ->> 'page_number') !~ '^[1-9][0-9]*$' then 'page_number'
        when v_text is null or btrim(v_text) = '' or char_length(v_text) > 2000 then 'evidence_text'
        when v_evidence ? 'extraction_metadata' and jsonb_typeof(v_evidence -> 'extraction_metadata') <> 'object'
          then 'extraction_metadata'
      end;
      if v_problem is not null then
        v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'invalid_evidence',
          concat('evidence ', v_evidence_index, ': ', v_problem));
        continue;
      end if;
      v_fragment := concat(v_document.id, ':', v_evidence ->> 'page_number', ':', md5(v_text));
      if v_fragment = any (v_fragments) then
        v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'invalid_evidence',
          concat('evidence ', v_evidence_index, ': repeated fragment'));
        continue;
      end if;
      v_fragments := v_fragments || v_fragment;
      v_authorities := v_authorities || public.product_document_source_authority(v_document.document_type);
      v_evidence_out := v_evidence_out || jsonb_build_object(
        'evidence', v_evidence_index,
        'product_document_id', v_document.id,
        'action', case when v_found and exists (
          select 1 from public.product_fact_evidence e
          where e.product_fact_id = v_existing.id and e.product_document_id = v_document.id
            and e.page_number = (v_evidence ->> 'page_number')::integer and md5(e.evidence_text) = md5(v_text)
            and e.evidence_text = v_text) then 'exists' else 'create' end);
    end loop;

    -- Authority: what the evidence supports, never more; an existing fact's authority is not changed by import.
    select a into v_strongest from unnest(v_authorities) as a
    order by public.product_source_authority_rank(a) desc limit 1;
    if v_strongest is not null and v_fact ->> 'source_authority' is distinct from v_strongest then
      v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'authority_mismatch',
        concat('batch says ', v_fact ->> 'source_authority', ', evidence supports ', v_strongest));
    end if;
    if v_found and v_strongest is distinct from v_existing.source_authority then
      v_block := v_block || public.product_facts_import_blocker(v_fact, v_index, 'authority_mismatch',
        concat('import would change the authority of existing fact ', v_existing.id));
    end if;

    if jsonb_array_length(v_block) > 0 then
      v_blockers := v_blockers || v_block;
      continue;
    end if;
    v_out := v_out || jsonb_build_object(
      'fact', v_index,
      'action', case when v_found then 'exists' else 'create' end,
      'fact_id', case when v_found then v_existing.id else (v_fact ->> 'id')::uuid end,
      'existing_review_status', case when v_found then v_existing.review_status end,
      'product_id', v_product_id,
      'product_slug', v_fact ->> 'product_slug',
      'product_version_id', v_version_id,
      'semantic_fingerprint', v_fingerprint,
      'evidence', v_evidence_out);
  end loop;

  return jsonb_build_object('facts', v_out, 'blockers', v_blockers);
end;
$$;

create function public.product_facts_summarise_import(p_batch jsonb, p_resolved jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  return (
    with facts as (select value as f from jsonb_array_elements(p_resolved -> 'facts')),
         evidence as (select e.value as e from facts, jsonb_array_elements(facts.f -> 'evidence') e)
    select jsonb_build_object(
      'facts_in_batch', jsonb_array_length(p_batch -> 'facts'),
      'products_resolved', (select count(distinct f ->> 'product_id') from facts),
      'versions_resolved', (select count(distinct f ->> 'product_version_id') from facts),
      'documents_resolved', (select count(distinct e ->> 'product_document_id') from evidence),
      'facts', jsonb_build_object(
        'create', (select count(*) from facts where f ->> 'action' = 'create'),
        'exists', (select count(*) from facts where f ->> 'action' = 'exists'),
        'exists_by_review_status', coalesce((select jsonb_object_agg(s, n) from (
          select f ->> 'existing_review_status' as s, count(*) as n from facts where f ->> 'action' = 'exists'
          group by 1) x), '{}')),
      'evidence', jsonb_build_object(
        'create', (select count(*) from evidence where e ->> 'action' = 'create'),
        'exists', (select count(*) from evidence where e ->> 'action' = 'exists')),
      'by_product', coalesce((select jsonb_object_agg(slug, counts) from (
        select f ->> 'product_slug' as slug,
               jsonb_build_object('create', count(*) filter (where f ->> 'action' = 'create'),
                                  'exists', count(*) filter (where f ->> 'action' = 'exists')) as counts
        from facts group by 1) x), '{}'),
      'blockers', p_resolved -> 'blockers'));
end;
$$;

create function public.product_facts_plan_import(p_batch jsonb)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select public.product_facts_summarise_import(p_batch, public.product_facts_resolve_import(p_batch))
$$;

create function public.product_facts_apply_import(p_batch jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_resolved jsonb;
  v_item jsonb;
  v_fact jsonb;
  v_evidence_item jsonb;
  v_evidence jsonb;
  v_summary jsonb;
begin
  -- One import at a time, so the resolution cannot go stale between planning and writing.
  perform pg_advisory_xact_lock(hashtext('public.product_facts_import'));
  v_resolved := public.product_facts_resolve_import(p_batch);
  v_summary := public.product_facts_summarise_import(p_batch, v_resolved);  -- what is about to be written
  if jsonb_array_length(v_resolved -> 'blockers') > 0 then
    raise exception using errcode = 'P0001', message = 'product facts import blocked',
      detail = (select jsonb_agg(b) from (select b from jsonb_array_elements(v_resolved -> 'blockers') b limit 50) x)::text;
  end if;

  for v_item in select value from jsonb_array_elements(v_resolved -> 'facts') loop
    v_fact := p_batch -> 'facts' -> ((v_item ->> 'fact')::integer);
    if v_item ->> 'action' = 'create' then
      insert into public.product_facts (id, product_version_id, fact_type, category, fact_aspect, value_jsonb,
        conditions_jsonb, value_shape, confidence, review_status, extraction_method, rule_scope, notes, source_authority)
      values ((v_item ->> 'fact_id')::uuid, (v_item ->> 'product_version_id')::uuid, v_fact ->> 'fact_type',
        v_fact ->> 'category', v_fact ->> 'fact_aspect', v_fact -> 'value_jsonb', v_fact -> 'conditions_jsonb',
        v_fact ->> 'value_shape', v_fact ->> 'confidence', 'needs_review', v_fact ->> 'extraction_method',
        v_fact ->> 'rule_scope', v_fact ->> 'notes', v_fact ->> 'source_authority');
    end if;
    for v_evidence_item in select value from jsonb_array_elements(v_item -> 'evidence') loop
      continue when v_evidence_item ->> 'action' <> 'create';
      v_evidence := v_fact -> 'evidence' -> ((v_evidence_item ->> 'evidence')::integer);
      insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, source_section,
        evidence_text, extraction_metadata)
      values ((v_item ->> 'fact_id')::uuid, (v_evidence_item ->> 'product_document_id')::uuid,
        (v_evidence ->> 'page_number')::integer, v_evidence ->> 'source_section', v_evidence ->> 'evidence_text',
        coalesce(v_evidence -> 'extraction_metadata', '{}'));
    end loop;
  end loop;

  -- Run the deferred checks (evidence present, authority consistent) now, inside this call: a failure raises
  -- here and the whole batch rolls back instead of failing later at commit.
  set constraints all immediate;
  return v_summary || jsonb_build_object('applied', true);
end;
$$;

-- PostgreSQL grants EXECUTE to PUBLIC, and Supabase defaults may grant it to the API roles: server only.
revoke all on function
  public.product_fact_fingerprint(text, text, text, jsonb, jsonb), public.product_facts_set_fingerprint(),
  public.product_facts_import_blocker(jsonb, integer, text, text), public.product_facts_resolve_import(jsonb),
  public.product_facts_summarise_import(jsonb, jsonb), public.product_facts_plan_import(jsonb),
  public.product_facts_apply_import(jsonb)
  from public, anon, authenticated;
grant execute on function
  public.product_fact_fingerprint(text, text, text, jsonb, jsonb),
  public.product_facts_import_blocker(jsonb, integer, text, text), public.product_facts_resolve_import(jsonb),
  public.product_facts_summarise_import(jsonb, jsonb), public.product_facts_plan_import(jsonb),
  public.product_facts_apply_import(jsonb)
  to service_role;
