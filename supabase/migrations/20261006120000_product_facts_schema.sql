-- Product Facts (#31): extracted, reviewable facts about a product version, with their evidence.
--
--   product_fact_types      controlled vocabulary of fact types (text keys, not a PostgreSQL enum)
--   product_condition_keys  controlled vocabulary of keys allowed in product_facts.conditions_jsonb
--   product_facts           one row per fact: value_jsonb + conditions_jsonb, review state, source authority
--   product_fact_evidence   one row per verbatim evidence fragment (document + page); every fact needs >= 1
--
-- Design notes (docs/PRODUCT_FACTS_SCHEMA.md):
--   * Facts are immutable in meaning. Value, conditions, type and provenance never change after insert; a
--     correction is a new fact that supersedes the old one. Only review fields and source_authority change.
--   * Conflicts are data: two facts with the same version, type, aspect and conditions but different values
--     both stay until a person decides. There is deliberately no unique constraint over those columns.
--   * Facts are inserted as needs_review only. Approval / rejection is a later UPDATE by a reviewer.
--   * source_authority is the strongest authority among the fact's evidence documents (a brochure is a
--     product_summary, never contractual) and is checked at commit.
--   * Vocabulary rows are data, loaded from data/catalog/product-fact-vocabulary.json through
--     product_fact_vocabulary_plan / _apply (scripts/product_ingestion/facts/load_vocabulary.py). This
--     migration seeds nothing.
--
-- Access follows the Product Catalog: RLS on, no policies, no anon / authenticated privileges, service_role
-- gets SELECT / INSERT / UPDATE / DELETE and never TRUNCATE. Creates objects only.

-- ---------------------------------------------------------------------------------------------------
create table public.product_fact_types (
  fact_type text primary key check (fact_type ~ '^[a-z][a-z0-9_]*$'),
  category text not null check (category ~ '^[a-z][a-z0-9_]*$'),
  display_name_zh_hk text,
  display_name_en text,
  classification text not null
    check (classification in ('core', 'shared', 'category_specific', 'product_specific', 'presentation_only')),
  default_value_shape text not null
    check (default_value_shape in ('scalar', 'range', 'money', 'percentage', 'duration', 'enum', 'list', 'object',
                                   'conditional_matrix', 'formula', 'textual_rule')),
  recommendation_use text not null
    check (recommendation_use in ('hard_filter', 'comparison', 'explanation_only', 'human_review_required',
                                  'policy_confirmation_required')),
  requires_human_review boolean not null default false,
  requires_policy_confirmation boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Target of product_facts' (fact_type, category) FK: a fact's category always matches its type.
  unique (fact_type, category),
  check (recommendation_use <> 'policy_confirmation_required' or requires_policy_confirmation),
  check (recommendation_use <> 'human_review_required' or requires_human_review)
);

comment on table public.product_fact_types is
  'Fact type vocabulary (data, not schema). Seeded from data/catalog/product-fact-vocabulary.json.';

-- ---------------------------------------------------------------------------------------------------
create table public.product_condition_keys (
  condition_key text primary key check (condition_key ~ '^[a-z][a-z0-9_]*$'),
  description text not null check (btrim(description) <> ''),
  value_kind text not null
    check (value_kind in ('enum', 'enum_list', 'enum_or_enum_list', 'integer', 'text_zh', 'labelled_code_list',
                          'internal')),
  -- false: documented only so that it is refused (aspect, source_table, retired applies_to).
  business_condition boolean not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (business_condition or not active),
  check ((value_kind = 'internal') = (not business_condition))
);

comment on table public.product_condition_keys is
  'Keys allowed in product_facts.conditions_jsonb. Only active business conditions are accepted.';

-- ---------------------------------------------------------------------------------------------------
create table public.product_facts (
  id uuid primary key default gen_random_uuid(),
  product_version_id uuid not null references public.product_versions (id) on delete restrict,
  fact_type text not null,
  category text not null,
  -- Which part of the fact type the value describes (cap, eligibility, fee, total, per_claim…). Part of the
  -- fact's identity, not a business condition: two aspects of one type are not a conflict.
  fact_aspect text check (fact_aspect ~ '^[a-z][a-z0-9_]*$'),
  value_jsonb jsonb not null,
  conditions_jsonb jsonb not null default '{}',
  value_shape text not null
    check (value_shape in ('scalar', 'range', 'money', 'percentage', 'duration', 'enum', 'list', 'object',
                           'conditional_matrix', 'formula', 'textual_rule')),
  confidence text not null check (confidence in ('high', 'medium', 'low')),
  review_status text not null default 'needs_review'
    check (review_status in ('needs_review', 'approved', 'rejected', 'superseded')),
  extraction_method text not null check (extraction_method in ('deterministic', 'ai', 'hybrid', 'manual')),
  rule_scope text check (rule_scope in ('pilot_v1', 'generic', 'category', 'layout', 'product')),
  notes text,
  source_authority text not null
    check (source_authority in ('contractual', 'regulatory', 'product_summary', 'pricing_reference',
                                'operational_reference', 'unclassified')),
  supersedes_fact_id uuid,
  -- Reviewer identities. No FK yet, as product_versions.approved_by: no auth / profiles design to point at.
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (fact_type, category) references public.product_fact_types (fact_type, category)
    on update restrict on delete restrict,
  -- Target of the supersession FK: a replacement stays within the same version and fact type.
  unique (id, product_version_id, fact_type),
  foreign key (supersedes_fact_id, product_version_id, fact_type)
    references public.product_facts (id, product_version_id, fact_type) on delete restrict,
  check (supersedes_fact_id is null or supersedes_fact_id <> id),
  check (jsonb_typeof(value_jsonb) in ('object', 'array') and value_jsonb not in ('{}'::jsonb, '[]'::jsonb)),
  check (jsonb_typeof(conditions_jsonb) = 'object'),
  check ((reviewed_by is null) = (reviewed_at is null)),
  -- Every decision is a recorded human action; an unreviewed fact carries no reviewer.
  check ((review_status = 'needs_review') = (reviewed_by is null))
);

comment on table public.product_facts is
  'Extracted product facts. Immutable in meaning; corrected by supersession; approved only by a reviewer.';
comment on column public.product_facts.source_authority is
  'Strongest authority among the evidence documents (see product_document_source_authority). Checked at commit.';

create index product_facts_version_type_idx on public.product_facts (product_version_id, fact_type);
create index product_facts_type_status_idx on public.product_facts (fact_type, review_status);
create index product_facts_review_queue_idx on public.product_facts (product_version_id)
  where review_status = 'needs_review';
-- At most one replacement per fact (linear history); also serves the supersession FK.
create unique index product_facts_supersedes_key on public.product_facts (supersedes_fact_id)
  where supersedes_fact_id is not null;

-- ---------------------------------------------------------------------------------------------------
create table public.product_fact_evidence (
  id uuid primary key default gen_random_uuid(),
  product_fact_id uuid not null references public.product_facts (id) on delete restrict,
  product_document_id uuid not null references public.product_documents (id) on delete restrict,
  page_number integer not null check (page_number > 0),
  source_section text,
  -- Verbatim wording from that page (whitespace aside). Never the document URL: that is product_documents'.
  evidence_text text not null check (btrim(evidence_text) <> '' and char_length(evidence_text) <= 2000),
  extraction_metadata jsonb not null default '{}' check (jsonb_typeof(extraction_metadata) = 'object'),
  created_at timestamptz not null default now()
);

comment on table public.product_fact_evidence is
  'Where a fact is stated: one row per evidence fragment (document, page, exact wording). Replaces also_on_pages.';

-- Several fragments on one page may support one fact; only an exact repeat is refused. The exact text is
-- compared through md5() because a btree entry cannot hold 2000 CJK characters (~6 KB). md5 is a
-- deduplication key here, not a security control: a collision could only refuse a row loudly, never merge two.
create unique index product_fact_evidence_fragment_key
  on public.product_fact_evidence (product_fact_id, product_document_id, page_number, md5(evidence_text));
create index product_fact_evidence_document_idx on public.product_fact_evidence (product_document_id);

-- ---------------------------------------------------------------------------------------------------
-- document_type → authority. Mirrors scripts/product_ingestion/facts/vocabulary.py DOCUMENT_AUTHORITY (tested).
create function public.product_document_source_authority(p_document_type text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_document_type
    when 'policy_provisions' then 'contractual'
    when 'regulatory_document' then 'regulatory'
    when 'product_brochure' then 'product_summary'
    when 'supplementary_leaflet' then 'product_summary'
    when 'premium_table' then 'pricing_reference'
    when 'hospital_list' then 'operational_reference'
    when 'service_terms' then 'operational_reference'
    else 'unclassified'
  end
$$;

create function public.product_source_authority_rank(p_authority text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case p_authority
    when 'contractual' then 6 when 'regulatory' then 5 when 'product_summary' then 4
    when 'pricing_reference' then 3 when 'operational_reference' then 2 else 1
  end
$$;

-- Deterministic recommendation-use gate (docs/PRODUCT_FACTS_SCHEMA.md). Not a recommendation engine: it only
-- says what a fact may be used for. Anything not explicitly allowed is blocked.
create function public.product_fact_recommendation_gate(
  p_review_status text, p_recommendation_use text, p_requires_human_review boolean,
  p_requires_policy_confirmation boolean, p_source_authority text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_review_status is distinct from 'approved' then 'blocked'
    when coalesce(p_requires_policy_confirmation, true) and p_source_authority is distinct from 'contractual'
      then 'blocked'
    when coalesce(p_requires_human_review, true) or p_recommendation_use = 'human_review_required'
      then 'adviser_review_only'
    when p_recommendation_use = 'explanation_only' then 'explanation'
    when p_recommendation_use in ('comparison', 'policy_confirmation_required') then 'comparison'
    when p_recommendation_use = 'hard_filter'
      and p_source_authority in ('contractual', 'regulatory', 'product_summary') then 'hard_filter_candidate'
    else 'blocked'
  end
$$;

-- ---------------------------------------------------------------------------------------------------
-- Row rules that CHECK constraints cannot express.
create function public.product_facts_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_key text;
  v_ok boolean;
begin
  if tg_op = 'INSERT' then
    -- Extractors and writers create unreviewed facts only; approval is a separate human action.
    if new.review_status <> 'needs_review' or new.reviewed_by is not null then
      raise exception 'product_facts: new facts must be needs_review without a reviewer' using errcode = '23514';
    end if;
    if not exists (select 1 from public.product_fact_types t where t.fact_type = new.fact_type and t.active) then
      raise exception 'product_facts: fact type % is not active', new.fact_type using errcode = '23514';
    end if;
    for v_key in select jsonb_object_keys(new.conditions_jsonb) loop
      select exists (select 1 from public.product_condition_keys k
                     where k.condition_key = v_key and k.active and k.business_condition) into v_ok;
      if not v_ok then
        raise exception 'product_facts: % is not an active business condition key', v_key using errcode = '23514';
      end if;
    end loop;
    return new;
  end if;

  -- UPDATE: the meaning and provenance of a fact never change; supersede it instead.
  if (new.id, new.product_version_id, new.fact_type, new.category, new.fact_aspect, new.value_jsonb,
      new.conditions_jsonb, new.value_shape, new.confidence, new.extraction_method, new.rule_scope, new.notes,
      new.supersedes_fact_id, new.created_at)
     is distinct from
     (old.id, old.product_version_id, old.fact_type, old.category, old.fact_aspect, old.value_jsonb,
      old.conditions_jsonb, old.value_shape, old.confidence, old.extraction_method, old.rule_scope, old.notes,
      old.supersedes_fact_id, old.created_at) then
    raise exception 'product_facts: a fact''s value, conditions and provenance are immutable; insert a superseding fact'
      using errcode = '23514';
  end if;
  if new.review_status <> old.review_status and not (
       (old.review_status = 'needs_review' and new.review_status in ('approved', 'rejected', 'superseded'))
       or (old.review_status = 'approved' and new.review_status = 'superseded')) then
    raise exception 'product_facts: review_status cannot change from % to %', old.review_status, new.review_status
      using errcode = '23514';
  end if;
  -- A recorded decision keeps its reviewer: approved → superseded still shows who approved. The replacement
  -- fact records who decided on it.
  if old.review_status <> 'needs_review'
     and (new.reviewed_by, new.reviewed_at) is distinct from (old.reviewed_by, old.reviewed_at) then
    raise exception 'product_facts: the reviewer of a decided fact cannot be changed' using errcode = '23514';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger product_facts_guard before insert or update on public.product_facts
  for each row execute function public.product_facts_guard();

-- Evidence must come from a document of the fact's product (and of its version, if the document has one).
create function public.product_fact_evidence_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and (new.product_fact_id, new.product_document_id, new.page_number, new.evidence_text)
     is distinct from (old.product_fact_id, old.product_document_id, old.page_number, old.evidence_text) then
    raise exception 'product_fact_evidence: evidence is immutable; add or remove rows instead' using errcode = '23514';
  end if;
  if not exists (
    select 1
    from public.product_facts f
    join public.product_versions v on v.id = f.product_version_id
    join public.product_documents d on d.id = new.product_document_id
    where f.id = new.product_fact_id
      and d.product_id = v.product_id
      and (d.product_version_id is null or d.product_version_id = f.product_version_id)
  ) then
    raise exception 'product_fact_evidence: document does not belong to the fact''s product version'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger product_fact_evidence_guard before insert or update on public.product_fact_evidence
  for each row execute function public.product_fact_evidence_guard();

-- At commit: every fact has evidence, its source_authority matches that evidence, and a superseded fact has a
-- replacement or a review note explaining why not.
create function public.product_facts_check_commit()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_fact_id uuid;
  v_fact public.product_facts;
  v_strongest text;
begin
  -- Separate statements: PL/pgSQL plans each one against the row type of the firing table.
  if tg_table_name = 'product_facts' then
    v_fact_id := new.id;
  elsif tg_op = 'DELETE' then
    v_fact_id := old.product_fact_id;
  else
    v_fact_id := new.product_fact_id;
  end if;
  select * into v_fact from public.product_facts where id = v_fact_id;
  if not found then
    return null;  -- the fact itself was deleted in this transaction
  end if;
  select public.product_document_source_authority(d.document_type) into v_strongest
  from public.product_fact_evidence e
  join public.product_documents d on d.id = e.product_document_id
  where e.product_fact_id = v_fact_id
  order by public.product_source_authority_rank(public.product_document_source_authority(d.document_type)) desc
  limit 1;
  if v_strongest is null then
    raise exception 'product_facts: fact % has no evidence', v_fact_id using errcode = '23514';
  end if;
  if v_fact.source_authority <> v_strongest then
    raise exception 'product_facts: fact % source_authority is % but its evidence is %',
      v_fact_id, v_fact.source_authority, v_strongest using errcode = '23514';
  end if;
  if v_fact.review_status = 'superseded'
     and not exists (select 1 from public.product_facts r where r.supersedes_fact_id = v_fact_id)
     and coalesce(btrim(v_fact.review_note), '') = '' then
    raise exception 'product_facts: superseded fact % needs a replacement or a review note', v_fact_id
      using errcode = '23514';
  end if;
  return null;
end;
$$;

create constraint trigger product_facts_check_commit
  after insert or update on public.product_facts
  deferrable initially deferred
  for each row execute function public.product_facts_check_commit();
create constraint trigger product_fact_evidence_check_commit
  after insert or update or delete on public.product_fact_evidence
  deferrable initially deferred
  for each row execute function public.product_facts_check_commit();

create trigger product_fact_types_set_updated_at before update on public.product_fact_types
  for each row execute function public.product_catalog_set_updated_at();
create trigger product_condition_keys_set_updated_at before update on public.product_condition_keys
  for each row execute function public.product_catalog_set_updated_at();

-- ---------------------------------------------------------------------------------------------------
-- Vocabulary load (data/catalog/product-fact-vocabulary.json), service_role only. Same contract as the catalog
-- import: plan is STABLE (reads only) and says create / update / unchanged per row plus blockers; apply re-plans
-- in the same transaction, refuses if anything is blocked, then writes. Rules:
--   * rows are never deleted; rows missing from the file are reported as unlisted and kept;
--   * an inactive row is never reactivated by a load (blocker); deactivation in the file is an update;
--   * a fact type's category and a condition key's business_condition are identity, not metadata (blocker);
--   * a null display name in the file never clears a label already stored (labels may be written later).
create function public.product_fact_vocabulary_plan(p_vocabulary jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_item jsonb;
  v_type public.product_fact_types;
  v_key public.product_condition_keys;
  v_changes jsonb;
  v_field text;
  v_blockers jsonb := '[]';
  v_types jsonb := '[]';
  v_keys jsonb := '[]';
  v_seen text[] := '{}';
begin
  if p_vocabulary ->> 'schema_version' is distinct from '1'
     or jsonb_typeof(p_vocabulary -> 'fact_types') is distinct from 'array'
     or jsonb_typeof(p_vocabulary -> 'condition_keys') is distinct from 'array' then
    raise exception 'vocabulary needs schema_version 1 and fact_types / condition_keys arrays';
  end if;

  for v_item in select value from jsonb_array_elements(p_vocabulary -> 'fact_types') loop
    if coalesce(v_item ->> 'fact_type', '') = '' or (v_item ->> 'fact_type') = any (v_seen) then
      v_blockers := v_blockers || jsonb_build_object('fact_type', v_item ->> 'fact_type', 'blocker', 'missing_or_duplicate');
      continue;
    end if;
    v_seen := v_seen || (v_item ->> 'fact_type');
    select * into v_type from public.product_fact_types where fact_type = v_item ->> 'fact_type';
    if not found then
      v_types := v_types || jsonb_build_object('fact_type', v_item ->> 'fact_type', 'action', 'create');
      continue;
    end if;
    if v_type.category is distinct from v_item ->> 'category' then
      v_blockers := v_blockers || jsonb_build_object('fact_type', v_type.fact_type, 'blocker', 'category_change');
    end if;
    if not v_type.active and (v_item ->> 'active')::boolean then
      v_blockers := v_blockers || jsonb_build_object('fact_type', v_type.fact_type, 'blocker', 'reactivation_not_allowed');
    end if;
    v_changes := '[]';
    foreach v_field in array array['display_name_zh_hk', 'display_name_en', 'classification', 'default_value_shape',
                                    'recommendation_use', 'requires_human_review', 'requires_policy_confirmation',
                                    'active'] loop
      if v_field like 'display_name_%' and v_item -> v_field = 'null'::jsonb then
        continue;  -- an empty label in the file keeps what is stored
      end if;
      if (to_jsonb(v_type) -> v_field) is distinct from (v_item -> v_field) then
        v_changes := v_changes || to_jsonb(v_field);
      end if;
    end loop;
    v_types := v_types || jsonb_build_object('fact_type', v_type.fact_type,
      'action', case when jsonb_array_length(v_changes) > 0 then 'update' else 'unchanged' end, 'changes', v_changes);
  end loop;

  v_seen := '{}';
  for v_item in select value from jsonb_array_elements(p_vocabulary -> 'condition_keys') loop
    if coalesce(v_item ->> 'condition_key', '') = '' or (v_item ->> 'condition_key') = any (v_seen) then
      v_blockers := v_blockers || jsonb_build_object('condition_key', v_item ->> 'condition_key', 'blocker', 'missing_or_duplicate');
      continue;
    end if;
    v_seen := v_seen || (v_item ->> 'condition_key');
    select * into v_key from public.product_condition_keys where condition_key = v_item ->> 'condition_key';
    if not found then
      v_keys := v_keys || jsonb_build_object('condition_key', v_item ->> 'condition_key', 'action', 'create');
      continue;
    end if;
    if v_key.business_condition is distinct from (v_item ->> 'business_condition')::boolean then
      v_blockers := v_blockers || jsonb_build_object('condition_key', v_key.condition_key, 'blocker', 'business_condition_change');
    end if;
    if not v_key.active and (v_item ->> 'active')::boolean then
      v_blockers := v_blockers || jsonb_build_object('condition_key', v_key.condition_key, 'blocker', 'reactivation_not_allowed');
    end if;
    v_changes := '[]';
    foreach v_field in array array['description', 'value_kind', 'active'] loop
      if (to_jsonb(v_key) -> v_field) is distinct from (v_item -> v_field) then
        v_changes := v_changes || to_jsonb(v_field);
      end if;
    end loop;
    v_keys := v_keys || jsonb_build_object('condition_key', v_key.condition_key,
      'action', case when jsonb_array_length(v_changes) > 0 then 'update' else 'unchanged' end, 'changes', v_changes);
  end loop;

  return jsonb_build_object(
    'fact_types', v_types,
    'condition_keys', v_keys,
    'unlisted', jsonb_build_object(
      'fact_types', coalesce((select jsonb_agg(t.fact_type order by t.fact_type) from public.product_fact_types t
                              where not exists (select 1 from jsonb_array_elements(p_vocabulary -> 'fact_types') i
                                                where i ->> 'fact_type' = t.fact_type)), '[]'),
      'condition_keys', coalesce((select jsonb_agg(k.condition_key order by k.condition_key) from public.product_condition_keys k
                                  where not exists (select 1 from jsonb_array_elements(p_vocabulary -> 'condition_keys') i
                                                    where i ->> 'condition_key' = k.condition_key)), '[]')),
    'blockers', v_blockers);
end;
$$;

create function public.product_fact_vocabulary_apply(p_vocabulary jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_plan jsonb;
  v_item jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('public.product_fact_vocabulary'));
  v_plan := public.product_fact_vocabulary_plan(p_vocabulary);
  if jsonb_array_length(v_plan -> 'blockers') > 0 then
    raise exception using errcode = 'P0001', message = 'product fact vocabulary load blocked',
      detail = (v_plan -> 'blockers')::text;
  end if;

  for v_item in select value from jsonb_array_elements(p_vocabulary -> 'fact_types') loop
    insert into public.product_fact_types as t (fact_type, category, display_name_zh_hk, display_name_en, classification,
      default_value_shape, recommendation_use, requires_human_review, requires_policy_confirmation, active)
    values (v_item ->> 'fact_type', v_item ->> 'category', v_item ->> 'display_name_zh_hk', v_item ->> 'display_name_en',
      v_item ->> 'classification', v_item ->> 'default_value_shape', v_item ->> 'recommendation_use',
      (v_item ->> 'requires_human_review')::boolean, (v_item ->> 'requires_policy_confirmation')::boolean,
      (v_item ->> 'active')::boolean)
    on conflict (fact_type) do update set
      display_name_zh_hk = coalesce(excluded.display_name_zh_hk, t.display_name_zh_hk),
      display_name_en = coalesce(excluded.display_name_en, t.display_name_en),
      classification = excluded.classification,
      default_value_shape = excluded.default_value_shape,
      recommendation_use = excluded.recommendation_use,
      requires_human_review = excluded.requires_human_review,
      requires_policy_confirmation = excluded.requires_policy_confirmation,
      active = excluded.active
    where (t.display_name_zh_hk, t.display_name_en, t.classification, t.default_value_shape, t.recommendation_use,
           t.requires_human_review, t.requires_policy_confirmation, t.active)
          is distinct from
          (coalesce(excluded.display_name_zh_hk, t.display_name_zh_hk), coalesce(excluded.display_name_en, t.display_name_en),
           excluded.classification, excluded.default_value_shape, excluded.recommendation_use,
           excluded.requires_human_review, excluded.requires_policy_confirmation, excluded.active);
  end loop;

  for v_item in select value from jsonb_array_elements(p_vocabulary -> 'condition_keys') loop
    insert into public.product_condition_keys as k (condition_key, description, value_kind, business_condition, active)
    values (v_item ->> 'condition_key', v_item ->> 'description', v_item ->> 'value_kind',
      (v_item ->> 'business_condition')::boolean, (v_item ->> 'active')::boolean)
    on conflict (condition_key) do update set
      description = excluded.description, value_kind = excluded.value_kind, active = excluded.active
    where (k.description, k.value_kind, k.active) is distinct from (excluded.description, excluded.value_kind, excluded.active);
  end loop;

  return v_plan || jsonb_build_object('applied', true);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
alter table public.product_fact_types enable row level security;
alter table public.product_condition_keys enable row level security;
alter table public.product_facts enable row level security;
alter table public.product_fact_evidence enable row level security;

-- Explicit, so project defaults cannot add browser access or TRUNCATE (which RLS does not cover).
revoke all on table
  public.product_fact_types, public.product_condition_keys, public.product_facts, public.product_fact_evidence
  from anon, authenticated;
grant select, insert, update, delete on table
  public.product_fact_types, public.product_condition_keys, public.product_facts, public.product_fact_evidence
  to service_role;
revoke truncate, references, trigger on table
  public.product_fact_types, public.product_condition_keys, public.product_facts, public.product_fact_evidence
  from service_role;

revoke all on function
  public.product_document_source_authority(text), public.product_source_authority_rank(text),
  public.product_fact_recommendation_gate(text, text, boolean, boolean, text),
  public.product_facts_guard(), public.product_fact_evidence_guard(), public.product_facts_check_commit(),
  public.product_fact_vocabulary_plan(jsonb), public.product_fact_vocabulary_apply(jsonb)
  from public, anon, authenticated;
grant execute on function
  public.product_document_source_authority(text), public.product_source_authority_rank(text),
  public.product_fact_recommendation_gate(text, text, boolean, boolean, text),
  public.product_fact_vocabulary_plan(jsonb), public.product_fact_vocabulary_apply(jsonb)
  to service_role;
