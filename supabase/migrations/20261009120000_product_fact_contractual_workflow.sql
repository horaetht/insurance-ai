-- Contractual confirmation, fact relations and authority audit (#34.2).
--
-- CONFIRMS   policy provisions say the same thing as an existing fact: no second fact. One RPC adds the policy
--            evidence to the existing fact and raises its source_authority to contractual, atomically, with one
--            authority event. Content, fingerprint, review_status and reviewer fields never change: confirming
--            against the contract is not a review decision (approved stays approved, needs_review stays).
-- REFINES    a separate contractual fact (imported elsewhere, needs_review) related to the fact it makes more
--            precise: source = refining fact, target = existing fact.
-- CONFLICTS  both facts kept, related once per pair (source < target, so a pair has one direction only).
--            A conflict is unresolved while both facts are needs_review or approved; rejecting or superseding
--            either resolves it. product_fact_contractual_gate() reports 'contractual_conflict' for such facts.
-- Relations are not supersession: supersedes_fact_id stays the review correction lifecycle (#33).
--
--   product_fact_confirm_contractual({fact_id, product_document_id, evidence[], expected, actor_id?, reason?,
--                                     correlation_id?})
--   product_fact_relate({relation_type, source_fact_id, target_fact_id, actor_id?, note?})
--   product_fact_contractual_conflicts({product_slug?})    read model: unresolved conflicts
--   product_fact_contractual_gate(fact_id)                 'contractual_conflict' | 'clear'
--
-- Every function is service_role only (SECURITY INVOKER, empty search_path) and reports errors as P0001
-- 'product_fact_review:<code>' like the review functions (#33), with the new codes semantic_mismatch,
-- not_contractual, wrong_product, wrong_version, document_inactive, invalid_relation and duplicate_relation.
-- Both new tables are append-only (relations included: a relation is resolved through the facts, never edited).

-- ---------------------------------------------------------------------------------------------------
create table public.product_fact_authority_events (
  id uuid primary key default gen_random_uuid(),
  -- Write order (events of one transaction share created_at).
  seq bigint generated always as identity unique,
  product_fact_id uuid not null references public.product_facts (id) on delete restrict,
  event_type text not null check (event_type in ('contractual_evidence_attached', 'authority_changed')),
  old_authority text not null check (old_authority in ('contractual', 'regulatory', 'product_summary',
    'pricing_reference', 'operational_reference', 'unclassified')),
  new_authority text not null check (new_authority in ('contractual', 'regulatory', 'product_summary',
    'pricing_reference', 'operational_reference', 'unclassified')),
  -- The policy document and the evidence rows this event added (contractual_evidence_attached only).
  product_document_id uuid references public.product_documents (id) on delete restrict,
  evidence_ids uuid[] not null default '{}',
  actor_kind text not null check (actor_kind in ('reviewer', 'system')),
  actor_id uuid,
  reason text check (reason is null or char_length(reason) <= 2000),
  correlation_id uuid,
  transaction_id bigint not null default txid_current(),
  created_at timestamptz not null default now(),
  check ((actor_kind = 'reviewer') = (actor_id is not null)),
  check (event_type <> 'contractual_evidence_attached'
         or (product_document_id is not null and cardinality(evidence_ids) > 0 and new_authority = 'contractual')),
  check (event_type <> 'authority_changed' or (old_authority <> new_authority and product_document_id is null))
);

comment on table public.product_fact_authority_events is
  'Append-only audit of source_authority and contractual evidence changes on product_facts (not review decisions).';

create index product_fact_authority_events_fact_idx on public.product_fact_authority_events (product_fact_id, seq);

-- ---------------------------------------------------------------------------------------------------
create table public.product_fact_relations (
  id uuid primary key default gen_random_uuid(),
  relation_type text not null check (relation_type in ('refines', 'conflicts')),
  source_fact_id uuid not null references public.product_facts (id) on delete restrict,
  target_fact_id uuid not null references public.product_facts (id) on delete restrict,
  -- Both facts' version, set by the guard (a relation never crosses product versions).
  product_version_id uuid not null references public.product_versions (id) on delete restrict,
  created_by uuid,
  note text check (note is null or char_length(note) <= 2000),
  created_at timestamptz not null default now(),
  check (source_fact_id <> target_fact_id),
  check (relation_type <> 'conflicts' or source_fact_id < target_fact_id)
);

comment on table public.product_fact_relations is
  'Append-only relations between facts of one version: refines (source refines target), conflicts (unordered pair).';

-- One relation per pair of facts, whichever direction: a pair cannot both refine and conflict, nor refine both ways.
create unique index product_fact_relations_pair_key on public.product_fact_relations
  (least(source_fact_id, target_fact_id), greatest(source_fact_id, target_fact_id));
create index product_fact_relations_target_idx on public.product_fact_relations (target_fact_id);
create index product_fact_relations_version_idx on public.product_fact_relations (product_version_id, relation_type);

create function public.product_fact_relations_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_source uuid;
  v_target uuid;
begin
  select product_version_id into v_source from public.product_facts where id = new.source_fact_id;
  select product_version_id into v_target from public.product_facts where id = new.target_fact_id;
  if v_source is null or v_target is null or v_source <> v_target then
    raise exception 'product_fact_relations: both facts must belong to the same product version' using errcode = '23514';
  end if;
  new.product_version_id := v_source;
  return new;
end;
$$;

create trigger product_fact_relations_guard before insert on public.product_fact_relations
  for each row execute function public.product_fact_relations_guard();

-- ---------------------------------------------------------------------------------------------------
-- Append-only: row UPDATE / DELETE and TRUNCATE are refused for every role, the owner included.
create function public.product_fact_contractual_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = '23514';
end;
$$;

create trigger product_fact_authority_events_append_only before update or delete on public.product_fact_authority_events
  for each row execute function public.product_fact_contractual_append_only();
create trigger product_fact_authority_events_no_truncate before truncate on public.product_fact_authority_events
  for each statement execute function public.product_fact_contractual_append_only();
create trigger product_fact_relations_append_only before update or delete on public.product_fact_relations
  for each row execute function public.product_fact_contractual_append_only();
create trigger product_fact_relations_no_truncate before truncate on public.product_fact_relations
  for each statement execute function public.product_fact_contractual_append_only();

-- Safety net: a source_authority change made outside product_fact_confirm_contractual (which records its own,
-- richer event first) is still audited, as a system event. The commit check of #31 already refuses an
-- authority the evidence does not support.
create function public.product_facts_audit_authority()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from public.product_fact_authority_events a
                 where a.product_fact_id = new.id and a.transaction_id = txid_current()
                   and a.new_authority = new.source_authority) then
    insert into public.product_fact_authority_events (product_fact_id, event_type, old_authority, new_authority,
                                                      actor_kind, reason)
    values (new.id, 'authority_changed', old.source_authority, new.source_authority, 'system',
            'source_authority changed outside product_fact_confirm_contractual');
  end if;
  return null;
end;
$$;

create trigger product_facts_audit_authority after update of source_authority on public.product_facts
  for each row when (old.source_authority is distinct from new.source_authority)
  execute function public.product_facts_audit_authority();

alter table public.product_fact_authority_events enable row level security;
alter table public.product_fact_relations enable row level security;
revoke all on table public.product_fact_authority_events, public.product_fact_relations from anon, authenticated;
grant select, insert on table public.product_fact_authority_events, public.product_fact_relations to service_role;
revoke update, delete, truncate, references, trigger on table
  public.product_fact_authority_events, public.product_fact_relations from service_role;

-- ---------------------------------------------------------------------------------------------------
-- Gate and read model.
create function public.product_fact_contractual_gate(p_fact_id uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select case when exists (
    select 1
    from public.product_fact_relations r
    join public.product_facts s on s.id = r.source_fact_id
    join public.product_facts t on t.id = r.target_fact_id
    where r.relation_type = 'conflicts' and p_fact_id in (r.source_fact_id, r.target_fact_id)
      and s.review_status in ('needs_review', 'approved') and t.review_status in ('needs_review', 'approved'))
  then 'contractual_conflict' else 'clear' end
$$;

create function public.product_fact_contractual_conflicts(p_request jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
begin
  perform public.product_fact_review_check_keys(p_request, array['product_slug']);
  if p_request ? 'product_slug' and jsonb_typeof(p_request -> 'product_slug') <> 'string' then
    perform public.product_fact_review_fail('invalid_request', 'product_slug must be text');
  end if;
  return jsonb_build_object('items', coalesce((
    select jsonb_agg(jsonb_build_object(
      'relation_id', r.id, 'product_slug', p.slug, 'version_label', v.version_label, 'created_at', r.created_at,
      'facts', jsonb_build_array(
        jsonb_build_object('id', s.id, 'fact_type', s.fact_type, 'value_jsonb', s.value_jsonb,
                           'conditions_jsonb', s.conditions_jsonb, 'source_authority', s.source_authority,
                           'review_status', s.review_status),
        jsonb_build_object('id', t.id, 'fact_type', t.fact_type, 'value_jsonb', t.value_jsonb,
                           'conditions_jsonb', t.conditions_jsonb, 'source_authority', t.source_authority,
                           'review_status', t.review_status)))
      order by p.slug, r.created_at, r.id)
    from public.product_fact_relations r
    join public.product_facts s on s.id = r.source_fact_id
    join public.product_facts t on t.id = r.target_fact_id
    join public.product_versions v on v.id = r.product_version_id
    join public.products p on p.id = v.product_id
    where r.relation_type = 'conflicts'
      and s.review_status in ('needs_review', 'approved') and t.review_status in ('needs_review', 'approved')
      and (p_request ->> 'product_slug' is null or p.slug = p_request ->> 'product_slug')), '[]'));
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- CONFIRMS: add policy provisions evidence to the same semantic fact and raise its authority, atomically.
--   expected: {fact_type, category, fact_aspect, value_jsonb, conditions_jsonb} as the caller read the fact; its
--             fingerprint must equal the stored one (no semantic change can ride along).
--   evidence: [{page_number, evidence_text, source_section?, extraction_metadata?}], 1–20 distinct fragments
--             from product_document_id, which must be an active policy_provisions document of the fact's version.
-- Re-running with the same fragments changes nothing and returns already_confirmed (no event, no update).
create function public.product_fact_confirm_contractual(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_fact public.product_facts;
  v_document public.product_documents;
  v_product uuid;
  v_actor uuid;
  v_correlation uuid;
  v_reason text;
  v_expected jsonb := p_request -> 'expected';
  v_evidence jsonb := p_request -> 'evidence';
  v_item jsonb;
  v_seen text[] := '{}';
  v_fragment text;
  v_new_ids uuid[] := '{}';
  v_id uuid;
begin
  perform public.product_fact_review_check_keys(p_request, array['fact_id', 'product_document_id', 'evidence',
    'expected', 'actor_id', 'reason', 'correlation_id']);
  if p_request ? 'actor_id' then
    v_actor := public.product_fact_review_uuid(p_request, 'actor_id');
  end if;
  if p_request ? 'correlation_id' then
    v_correlation := public.product_fact_review_uuid(p_request, 'correlation_id');
  end if;
  if p_request ? 'reason' and jsonb_typeof(p_request -> 'reason') not in ('string', 'null') then
    perform public.product_fact_review_fail('invalid_request', 'reason must be text');
  end if;
  v_reason := nullif(btrim(p_request ->> 'reason'), '');
  if char_length(v_reason) > 2000 then
    perform public.product_fact_review_fail('invalid_request', 'reason longer than 2000 characters');
  end if;

  perform public.product_fact_review_check_keys(v_expected, array['fact_type', 'category', 'fact_aspect', 'value_jsonb',
    'conditions_jsonb']);
  if not (v_expected ?& array['fact_type', 'category', 'fact_aspect', 'value_jsonb', 'conditions_jsonb']) then
    perform public.product_fact_review_fail('invalid_request',
      'expected needs fact_type, category, fact_aspect, value_jsonb and conditions_jsonb');
  end if;

  if jsonb_typeof(v_evidence) is distinct from 'array' or jsonb_array_length(v_evidence) not between 1 and 20 then
    perform public.product_fact_review_fail('invalid_request', 'evidence must be an array of 1-20 fragments');
  end if;
  for v_item in select value from jsonb_array_elements(v_evidence) loop
    perform public.product_fact_review_check_keys(v_item, array['page_number', 'evidence_text', 'source_section',
      'extraction_metadata']);
    if jsonb_typeof(v_item -> 'page_number') is distinct from 'number' or (v_item ->> 'page_number') !~ '^[1-9][0-9]*$' then
      perform public.product_fact_review_fail('invalid_request', 'page_number must be a positive integer');
    end if;
    if jsonb_typeof(v_item -> 'evidence_text') is distinct from 'string' or btrim(v_item ->> 'evidence_text') = ''
       or char_length(v_item ->> 'evidence_text') > 2000 then
      perform public.product_fact_review_fail('invalid_request', 'evidence_text must be 1-2000 characters');
    end if;
    if v_item ? 'source_section' and jsonb_typeof(v_item -> 'source_section') not in ('string', 'null') then
      perform public.product_fact_review_fail('invalid_request', 'source_section must be text');
    end if;
    if v_item ? 'extraction_metadata' and jsonb_typeof(v_item -> 'extraction_metadata') <> 'object' then
      perform public.product_fact_review_fail('invalid_request', 'extraction_metadata must be an object');
    end if;
    v_fragment := (v_item ->> 'page_number') || ':' || md5(v_item ->> 'evidence_text');
    if v_fragment = any (v_seen) then
      perform public.product_fact_review_fail('invalid_request', 'the same fragment is listed twice');
    end if;
    v_seen := v_seen || v_fragment;
  end loop;

  v_fact := public.product_fact_review_lock(public.product_fact_review_uuid(p_request, 'fact_id'));
  if v_fact.review_status not in ('needs_review', 'approved') then
    perform public.product_fact_review_fail('invalid_state', v_fact.review_status);
  end if;
  if public.product_fact_fingerprint(v_expected ->> 'fact_type', v_expected ->> 'category', v_expected ->> 'fact_aspect',
       v_expected -> 'value_jsonb', v_expected -> 'conditions_jsonb') is distinct from v_fact.semantic_fingerprint then
    perform public.product_fact_review_fail('semantic_mismatch', 'expected content is not the stored fact');
  end if;

  select * into v_document from public.product_documents
    where id = public.product_fact_review_uuid(p_request, 'product_document_id');
  if not found then
    perform public.product_fact_review_fail('not_found', p_request ->> 'product_document_id');
  end if;
  if v_document.document_type <> 'policy_provisions' then
    perform public.product_fact_review_fail('not_contractual', v_document.document_type);
  end if;
  if not v_document.active then
    perform public.product_fact_review_fail('document_inactive', v_document.id::text);
  end if;
  select product_id into v_product from public.product_versions where id = v_fact.product_version_id;
  if v_document.product_id <> v_product then
    perform public.product_fact_review_fail('wrong_product', v_document.id::text);
  end if;
  if v_document.product_version_id is distinct from v_fact.product_version_id then
    perform public.product_fact_review_fail('wrong_version', v_document.id::text);
  end if;

  for v_item in select value from jsonb_array_elements(v_evidence) loop
    if not exists (select 1 from public.product_fact_evidence e
                   where e.product_fact_id = v_fact.id and e.product_document_id = v_document.id
                     and e.page_number = (v_item ->> 'page_number')::integer
                     and md5(e.evidence_text) = md5(v_item ->> 'evidence_text')) then
      insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, source_section,
                                                evidence_text, extraction_metadata)
      values (v_fact.id, v_document.id, (v_item ->> 'page_number')::integer, v_item ->> 'source_section',
              v_item ->> 'evidence_text',
              coalesce(v_item -> 'extraction_metadata', '{}') || jsonb_build_object('role', 'contractual_confirmation'))
      returning id into v_id;
      v_new_ids := v_new_ids || v_id;
    end if;
  end loop;

  if cardinality(v_new_ids) = 0 then
    if v_fact.source_authority <> 'contractual' then
      perform public.product_fact_review_fail('invalid_state', 'evidence present but authority not contractual');
    end if;
    return jsonb_build_object('result', 'already_confirmed', 'fact_id', v_fact.id, 'source_authority', 'contractual',
                              'review_status', v_fact.review_status, 'evidence_ids', '[]'::jsonb);
  end if;

  -- The event first, so the safety-net trigger sees that this change is already audited.
  insert into public.product_fact_authority_events (product_fact_id, event_type, old_authority, new_authority,
    product_document_id, evidence_ids, actor_kind, actor_id, reason, correlation_id)
  values (v_fact.id, 'contractual_evidence_attached', v_fact.source_authority, 'contractual', v_document.id, v_new_ids,
          case when v_actor is null then 'system' else 'reviewer' end, v_actor, v_reason, v_correlation);
  if v_fact.source_authority <> 'contractual' then
    update public.product_facts set source_authority = 'contractual' where id = v_fact.id;
  end if;
  set constraints all immediate;
  return jsonb_build_object(
    'result', case when v_fact.source_authority = 'contractual' then 'evidence_added' else 'confirmed' end,
    'fact_id', v_fact.id, 'old_authority', v_fact.source_authority, 'source_authority', 'contractual',
    'review_status', v_fact.review_status, 'evidence_ids', to_jsonb(v_new_ids));
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- REFINES / CONFLICTS. Neither fact's status, authority or content changes.
create function public.product_fact_relate(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_type text;
  v_source_id uuid;
  v_target_id uuid;
  v_first public.product_facts;
  v_second public.product_facts;
  v_source public.product_facts;
  v_target public.product_facts;
  v_actor uuid;
  v_note text;
  v_relation public.product_fact_relations;
begin
  perform public.product_fact_review_check_keys(p_request, array['relation_type', 'source_fact_id', 'target_fact_id',
    'actor_id', 'note']);
  v_type := p_request ->> 'relation_type';
  if jsonb_typeof(p_request -> 'relation_type') is distinct from 'string' or v_type not in ('refines', 'conflicts') then
    perform public.product_fact_review_fail('invalid_request', 'relation_type must be refines or conflicts');
  end if;
  v_source_id := public.product_fact_review_uuid(p_request, 'source_fact_id');
  v_target_id := public.product_fact_review_uuid(p_request, 'target_fact_id');
  if p_request ? 'actor_id' then
    v_actor := public.product_fact_review_uuid(p_request, 'actor_id');
  end if;
  v_note := public.product_fact_review_note(p_request, false);
  if v_source_id = v_target_id then
    perform public.product_fact_review_fail('invalid_relation', 'a fact cannot relate to itself');
  end if;

  -- Lock in id order so two concurrent requests on one pair cannot deadlock.
  v_first := public.product_fact_review_lock(least(v_source_id, v_target_id));
  v_second := public.product_fact_review_lock(greatest(v_source_id, v_target_id));
  if v_first.id = v_source_id then
    v_source := v_first; v_target := v_second;
  else
    v_source := v_second; v_target := v_first;
  end if;
  if v_source.review_status not in ('needs_review', 'approved') or v_target.review_status not in ('needs_review', 'approved') then
    perform public.product_fact_review_fail('invalid_state', 'only needs_review or approved facts can be related');
  end if;
  if v_source.product_version_id <> v_target.product_version_id then
    perform public.product_fact_review_fail('wrong_version', 'both facts must belong to the same product version');
  end if;
  if v_type = 'refines' and v_source.source_authority <> 'contractual' then
    perform public.product_fact_review_fail('invalid_relation', 'a refinement comes from a contractual fact');
  end if;
  if v_type = 'conflicts' and 'contractual' not in (v_source.source_authority, v_target.source_authority) then
    perform public.product_fact_review_fail('invalid_relation', 'a contractual conflict needs a contractual fact');
  end if;
  if exists (select 1 from public.product_fact_relations r
             where least(r.source_fact_id, r.target_fact_id) = v_first.id
               and greatest(r.source_fact_id, r.target_fact_id) = v_second.id) then
    perform public.product_fact_review_fail('duplicate_relation', 'these facts are already related');
  end if;

  insert into public.product_fact_relations (relation_type, source_fact_id, target_fact_id, created_by, note)
  values (v_type,
          case when v_type = 'conflicts' then v_first.id else v_source.id end,
          case when v_type = 'conflicts' then v_second.id else v_target.id end,
          v_actor, v_note)
  returning * into v_relation;
  return jsonb_build_object('result', 'created', 'relation', jsonb_build_object(
    'id', v_relation.id, 'relation_type', v_relation.relation_type, 'source_fact_id', v_relation.source_fact_id,
    'target_fact_id', v_relation.target_fact_id, 'product_version_id', v_relation.product_version_id),
    'contractual_gate', jsonb_build_object(
      v_source.id::text, public.product_fact_contractual_gate(v_source.id),
      v_target.id::text, public.product_fact_contractual_gate(v_target.id)));
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Review detail (#33), now with relations, authority history and the contractual gate. Everything it returned
-- before is unchanged.
create or replace function public.product_fact_review_detail(p_request jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_fact_id uuid;
  v_result jsonb;
begin
  perform public.product_fact_review_check_keys(p_request, array['fact_id']);
  v_fact_id := public.product_fact_review_uuid(p_request, 'fact_id');
  select jsonb_build_object(
    'fact', jsonb_build_object(
      'id', f.id, 'fact_type', f.fact_type, 'category', f.category, 'fact_aspect', f.fact_aspect,
      'value_jsonb', f.value_jsonb, 'conditions_jsonb', f.conditions_jsonb, 'value_shape', f.value_shape,
      'confidence', f.confidence, 'source_authority', f.source_authority, 'notes', f.notes,
      'extraction_method', f.extraction_method, 'rule_scope', f.rule_scope, 'review_status', f.review_status,
      'reviewed_by', f.reviewed_by, 'reviewed_at', f.reviewed_at, 'review_note', f.review_note,
      'created_at', f.created_at),
    'product', jsonb_build_object('slug', p.slug, 'name_zh_hk', p.name_zh_hk, 'name_en', p.name_en,
      'category', p.category, 'subcategory', p.subcategory),
    'version', jsonb_build_object('id', v.id, 'version_label', v.version_label, 'status', v.status),
    'metadata', jsonb_build_object(
      'display_name_zh_hk', t.display_name_zh_hk, 'display_name_en', t.display_name_en,
      'classification', t.classification, 'recommendation_use', t.recommendation_use,
      'requires_human_review', t.requires_human_review,
      'requires_policy_confirmation', t.requires_policy_confirmation,
      'policy_confirmation_pending', t.requires_policy_confirmation and f.source_authority <> 'contractual',
      'recommendation_gate', public.product_fact_recommendation_gate(f.review_status, t.recommendation_use,
        t.requires_human_review, t.requires_policy_confirmation, f.source_authority),
      'contractual_gate', public.product_fact_contractual_gate(f.id)),
    'evidence', coalesce((
      select jsonb_agg(jsonb_build_object(
        'document_title', d.title, 'document_filename', regexp_replace(d.source_url, '^.*/', ''),
        'document_type', d.document_type, 'document_language', d.language, 'official_url', d.source_url,
        'page_number', e.page_number, 'source_section', e.source_section, 'evidence_text', e.evidence_text)
        order by e.page_number, e.created_at, e.id)
      from public.product_fact_evidence e join public.product_documents d on d.id = e.product_document_id
      where e.product_fact_id = f.id), '[]'),
    'relations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id, 'relation_type', r.relation_type,
        'direction', case when r.relation_type = 'conflicts' then 'mutual'
                          when r.source_fact_id = f.id then 'outgoing' else 'incoming' end,
        'created_at', r.created_at, 'note', r.note,
        'other_fact', jsonb_build_object('id', o.id, 'fact_type', o.fact_type, 'value_jsonb', o.value_jsonb,
          'conditions_jsonb', o.conditions_jsonb, 'source_authority', o.source_authority,
          'review_status', o.review_status))
        order by r.created_at, r.id)
      from public.product_fact_relations r
      join public.product_facts o on o.id = case when r.source_fact_id = f.id then r.target_fact_id else r.source_fact_id end
      where f.id in (r.source_fact_id, r.target_fact_id)), '[]'),
    'history', jsonb_build_object(
      'supersedes', (select jsonb_build_object('id', o.id, 'review_status', o.review_status, 'value_jsonb', o.value_jsonb)
                     from public.product_facts o where o.id = f.supersedes_fact_id),
      'superseded_by', (select jsonb_build_object('id', n.id, 'review_status', n.review_status, 'value_jsonb', n.value_jsonb)
                        from public.product_facts n where n.supersedes_fact_id = f.id),
      'events', coalesce((
        select jsonb_agg(jsonb_build_object('action', r.action, 'reviewer_id', r.reviewer_id, 'note', r.note,
                                            'related_fact_id', r.related_fact_id, 'created_at', r.created_at)
                         order by r.seq)
        from public.product_fact_review_events r where r.product_fact_id = f.id), '[]'),
      'authority_events', coalesce((
        select jsonb_agg(jsonb_build_object('event_type', a.event_type, 'old_authority', a.old_authority,
                                            'new_authority', a.new_authority, 'actor_kind', a.actor_kind,
                                            'actor_id', a.actor_id, 'reason', a.reason,
                                            'document_filename', regexp_replace(d.source_url, '^.*/', ''),
                                            'evidence_count', cardinality(a.evidence_ids), 'created_at', a.created_at)
                         order by a.seq)
        from public.product_fact_authority_events a
        left join public.product_documents d on d.id = a.product_document_id
        where a.product_fact_id = f.id), '[]')))
  into v_result
  from public.product_facts f
  join public.product_versions v on v.id = f.product_version_id
  join public.products p on p.id = v.product_id
  join public.product_fact_types t on t.fact_type = f.fact_type
  where f.id = v_fact_id;
  if v_result is null then
    perform public.product_fact_review_fail('not_found', v_fact_id::text);
  end if;
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Trigger functions: nobody calls them directly (default privileges may have granted EXECUTE to service_role).
revoke all on function
  public.product_fact_relations_guard(), public.product_fact_contractual_append_only(),
  public.product_facts_audit_authority()
  from public, anon, authenticated, service_role;
revoke all on function public.product_fact_contractual_gate(uuid),
  public.product_fact_contractual_conflicts(jsonb), public.product_fact_confirm_contractual(jsonb),
  public.product_fact_relate(jsonb), public.product_fact_review_detail(jsonb)
  from public, anon, authenticated;
grant execute on function
  public.product_fact_contractual_gate(uuid), public.product_fact_contractual_conflicts(jsonb),
  public.product_fact_confirm_contractual(jsonb), public.product_fact_relate(jsonb),
  public.product_fact_review_detail(jsonb)
  to service_role;
