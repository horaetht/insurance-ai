-- Product Fact human review (#33): approve / reject / correct, review queue and detail, append-only audit log.
--
-- Every function takes one jsonb request and is service_role only (SECURITY INVOKER, empty search_path).
-- The reviewer UUID is supplied by the trusted server layer (there is no login yet; no FK to auth.users).
-- Errors are raised as P0001 with message 'product_fact_review:<code>' (invalid_request, not_found,
-- invalid_state, note_required, no_change, duplicate_fact) so the server can map them without parsing text.
--
--   product_fact_review_approve({fact_id, reviewer_id, note?})            needs_review → approved
--   product_fact_review_reject({fact_id, reviewer_id, note})              needs_review → rejected (note required)
--   product_fact_review_correct({fact_id, reviewer_id, note, value_jsonb, conditions_jsonb, fact_aspect?, approve?})
--        one human action: a NEW manual fact (supersedes the original, same evidence copied) is created, the
--        original becomes superseded, and the new fact is approved only when approve = true. The original's
--        content is never edited. Allowed for needs_review and approved originals.
--   product_fact_review_queue({mode?, filters…, limit?, offset?})        read model for the queue
--   product_fact_review_detail({fact_id})                                 fact + evidence + metadata + history
--
-- The existing product_facts triggers stay authoritative (immutable content, forward-only states, reviewer
-- immutability, evidence and authority checks at commit). product_fact_review_events records who did what,
-- including the person who superseded an approved fact (whose approver is deliberately kept on the row).

create table public.product_fact_review_events (
  id uuid primary key default gen_random_uuid(),
  -- Write order. Events of one action share created_at (transaction time), so order by seq, never by id.
  seq bigint generated always as identity unique,
  product_fact_id uuid not null references public.product_facts (id) on delete restrict,
  action text not null check (action in ('approve', 'reject', 'create_replacement', 'supersede')),
  reviewer_id uuid not null,
  note text check (note is null or char_length(note) <= 2000),
  related_fact_id uuid references public.product_facts (id) on delete restrict,
  created_at timestamptz not null default now(),
  check (action = 'approve' or coalesce(btrim(note), '') <> ''),
  check ((action in ('create_replacement', 'supersede')) = (related_fact_id is not null))
);

comment on table public.product_fact_review_events is
  'Append-only audit log of human review decisions on product_facts. Rows are never updated or deleted.';

create index product_fact_review_events_fact_idx on public.product_fact_review_events (product_fact_id, seq);
create index product_fact_review_events_related_idx on public.product_fact_review_events (related_fact_id);

create function public.product_fact_review_events_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'product_fact_review_events is append-only' using errcode = '23514';
end;
$$;

create trigger product_fact_review_events_append_only before update or delete on public.product_fact_review_events
  for each row execute function public.product_fact_review_events_append_only();

alter table public.product_fact_review_events enable row level security;
revoke all on table public.product_fact_review_events from anon, authenticated;
grant select, insert on table public.product_fact_review_events to service_role;
revoke update, delete, truncate, references, trigger on table public.product_fact_review_events from service_role;

-- ---------------------------------------------------------------------------------------------------
-- Request helpers.
create function public.product_fact_review_fail(p_code text, p_detail text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception using errcode = 'P0001', message = 'product_fact_review:' || p_code, detail = coalesce(p_detail, '');
end;
$$;

create function public.product_fact_review_check_keys(p_request jsonb, p_allowed text[])
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_key text;
begin
  if jsonb_typeof(p_request) is distinct from 'object' then
    perform public.product_fact_review_fail('invalid_request', 'request must be an object');
  end if;
  for v_key in select jsonb_object_keys(p_request) loop
    if not v_key = any (p_allowed) then
      perform public.product_fact_review_fail('invalid_request', 'unknown field ' || v_key);
    end if;
  end loop;
end;
$$;

create function public.product_fact_review_uuid(p_request jsonb, p_key text)
returns uuid
language plpgsql
set search_path = ''
as $$
begin
  if jsonb_typeof(p_request -> p_key) is distinct from 'string'
     or (p_request ->> p_key) !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform public.product_fact_review_fail('invalid_request', p_key || ' must be a lowercase uuid');
  end if;
  return (p_request ->> p_key)::uuid;
end;
$$;

create function public.product_fact_review_note(p_request jsonb, p_required boolean)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_note text;
begin
  if p_request ? 'note' and jsonb_typeof(p_request -> 'note') not in ('string', 'null') then
    perform public.product_fact_review_fail('invalid_request', 'note must be text');
  end if;
  v_note := nullif(btrim(p_request ->> 'note'), '');
  if v_note is not null and char_length(v_note) > 2000 then
    perform public.product_fact_review_fail('invalid_request', 'note longer than 2000 characters');
  end if;
  if p_required and v_note is null then
    perform public.product_fact_review_fail('note_required', null);
  end if;
  return v_note;
end;
$$;

-- Locks the fact for the rest of the transaction, so two reviewers cannot decide it at the same time.
create function public.product_fact_review_lock(p_fact_id uuid)
returns public.product_facts
language plpgsql
set search_path = ''
as $$
declare
  v_fact public.product_facts;
begin
  select * into v_fact from public.product_facts where id = p_fact_id for update;
  if not found then
    perform public.product_fact_review_fail('not_found', p_fact_id::text);
  end if;
  return v_fact;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Read model.
create function public.product_fact_review_detail(p_request jsonb)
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
        t.requires_human_review, t.requires_policy_confirmation, f.source_authority)),
    'evidence', coalesce((
      select jsonb_agg(jsonb_build_object(
        'document_title', d.title, 'document_filename', regexp_replace(d.source_url, '^.*/', ''),
        'document_type', d.document_type, 'document_language', d.language, 'official_url', d.source_url,
        'page_number', e.page_number, 'source_section', e.source_section, 'evidence_text', e.evidence_text)
        order by e.page_number, e.created_at, e.id)
      from public.product_fact_evidence e join public.product_documents d on d.id = e.product_document_id
      where e.product_fact_id = f.id), '[]'),
    'history', jsonb_build_object(
      'supersedes', (select jsonb_build_object('id', o.id, 'review_status', o.review_status, 'value_jsonb', o.value_jsonb)
                     from public.product_facts o where o.id = f.supersedes_fact_id),
      'superseded_by', (select jsonb_build_object('id', n.id, 'review_status', n.review_status, 'value_jsonb', n.value_jsonb)
                        from public.product_facts n where n.supersedes_fact_id = f.id),
      'events', coalesce((
        select jsonb_agg(jsonb_build_object('action', r.action, 'reviewer_id', r.reviewer_id, 'note', r.note,
                                            'related_fact_id', r.related_fact_id, 'created_at', r.created_at)
                         order by r.seq)
        from public.product_fact_review_events r where r.product_fact_id = f.id), '[]')))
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

-- Queue. Default: needs_review only. mode 'hard_filter' = needs_review facts whose type the vocabulary marks
-- recommendation_use = 'hard_filter' (read from product_fact_types, never a fixed list). Order: hard filters
-- first, then low → medium → high confidence, then product, fact type, id (stable).
create function public.product_fact_review_queue(p_request jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_mode text;
  v_status text;
  v_use text;
  v_policy boolean;
  v_limit integer;
  v_offset integer;
  v_key text;
begin
  perform public.product_fact_review_check_keys(p_request, array['mode', 'product_slug', 'category', 'fact_type',
    'confidence', 'review_status', 'recommendation_use', 'requires_policy_confirmation', 'limit', 'offset']);
  foreach v_key in array array['mode', 'product_slug', 'category', 'fact_type', 'confidence', 'review_status',
                                'recommendation_use'] loop
    if p_request ? v_key and jsonb_typeof(p_request -> v_key) <> 'string' then
      perform public.product_fact_review_fail('invalid_request', v_key || ' must be text');
    end if;
  end loop;
  v_mode := coalesce(p_request ->> 'mode', 'default');
  if v_mode not in ('default', 'hard_filter') then
    perform public.product_fact_review_fail('invalid_request', 'mode');
  end if;
  v_status := coalesce(p_request ->> 'review_status', 'needs_review');
  if v_status not in ('needs_review', 'approved', 'rejected', 'superseded', 'all') then
    perform public.product_fact_review_fail('invalid_request', 'review_status');
  end if;
  if p_request ->> 'confidence' is not null and p_request ->> 'confidence' not in ('high', 'medium', 'low') then
    perform public.product_fact_review_fail('invalid_request', 'confidence');
  end if;
  v_use := p_request ->> 'recommendation_use';
  if v_use is not null and v_use not in ('hard_filter', 'comparison', 'explanation_only', 'human_review_required',
                                         'policy_confirmation_required') then
    perform public.product_fact_review_fail('invalid_request', 'recommendation_use');
  end if;
  if v_mode = 'hard_filter' then
    if v_status <> 'needs_review' or coalesce(v_use, 'hard_filter') <> 'hard_filter' then
      perform public.product_fact_review_fail('invalid_request', 'hard_filter mode is needs_review hard filters only');
    end if;
    v_use := 'hard_filter';
  end if;
  if p_request ? 'requires_policy_confirmation' and jsonb_typeof(p_request -> 'requires_policy_confirmation') <> 'boolean' then
    perform public.product_fact_review_fail('invalid_request', 'requires_policy_confirmation must be boolean');
  end if;
  v_policy := (p_request ->> 'requires_policy_confirmation')::boolean;
  if (p_request ? 'limit' and (jsonb_typeof(p_request -> 'limit') <> 'number' or (p_request ->> 'limit') !~ '^[0-9]+$'))
     or (p_request ? 'offset' and (jsonb_typeof(p_request -> 'offset') <> 'number' or (p_request ->> 'offset') !~ '^[0-9]+$')) then
    perform public.product_fact_review_fail('invalid_request', 'limit and offset must be non-negative integers');
  end if;
  v_limit := coalesce((p_request ->> 'limit')::integer, 50);
  v_offset := coalesce((p_request ->> 'offset')::integer, 0);
  if v_limit < 1 or v_limit > 200 then
    perform public.product_fact_review_fail('invalid_request', 'limit must be 1-200');
  end if;

  return (
    with matching as (
      select f.*, p.slug as product_slug, p.name_zh_hk as product_name_zh_hk, p.name_en as product_name_en,
             v.version_label, t.recommendation_use, t.requires_human_review, t.requires_policy_confirmation,
             t.display_name_zh_hk, (select count(*) from public.product_fact_evidence e where e.product_fact_id = f.id) as evidence_count
      from public.product_facts f
      join public.product_versions v on v.id = f.product_version_id
      join public.products p on p.id = v.product_id
      join public.product_fact_types t on t.fact_type = f.fact_type
      where (v_status = 'all' or f.review_status = v_status)
        and (p_request ->> 'product_slug' is null or p.slug = p_request ->> 'product_slug')
        and (p_request ->> 'category' is null or f.category = p_request ->> 'category')
        and (p_request ->> 'fact_type' is null or f.fact_type = p_request ->> 'fact_type')
        and (p_request ->> 'confidence' is null or f.confidence = p_request ->> 'confidence')
        and (v_use is null or t.recommendation_use = v_use)
        and (v_policy is null or t.requires_policy_confirmation = v_policy)
    ),
    ordered as (
      select m.*, row_number() over (order by (m.recommendation_use = 'hard_filter') desc,
        case m.confidence when 'low' then 0 when 'medium' then 1 else 2 end, m.product_slug, m.fact_type, m.id) as position
      from matching m
    )
    select jsonb_build_object(
      'mode', v_mode, 'review_status', v_status, 'total', (select count(*) from matching),
      'limit', v_limit, 'offset', v_offset,
      'items', coalesce((select jsonb_agg(jsonb_build_object(
          'id', o.id, 'product_slug', o.product_slug, 'product_name_zh_hk', o.product_name_zh_hk,
          'product_name_en', o.product_name_en, 'version_label', o.version_label, 'fact_type', o.fact_type,
          'display_name_zh_hk', o.display_name_zh_hk, 'category', o.category, 'fact_aspect', o.fact_aspect,
          'value_jsonb', o.value_jsonb, 'conditions_jsonb', o.conditions_jsonb, 'confidence', o.confidence,
          'source_authority', o.source_authority, 'review_status', o.review_status,
          'recommendation_use', o.recommendation_use, 'requires_human_review', o.requires_human_review,
          'requires_policy_confirmation', o.requires_policy_confirmation,
          'policy_confirmation_pending', o.requires_policy_confirmation and o.source_authority <> 'contractual',
          'evidence_count', o.evidence_count) order by o.position)
        from ordered o where o.position > v_offset and o.position <= v_offset + v_limit), '[]'))
  );
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Decisions.
create function public.product_fact_review_approve(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_reviewer uuid;
  v_note text;
  v_fact public.product_facts;
begin
  perform public.product_fact_review_check_keys(p_request, array['fact_id', 'reviewer_id', 'note']);
  v_reviewer := public.product_fact_review_uuid(p_request, 'reviewer_id');
  v_note := public.product_fact_review_note(p_request, false);
  v_fact := public.product_fact_review_lock(public.product_fact_review_uuid(p_request, 'fact_id'));
  if v_fact.review_status <> 'needs_review' then
    perform public.product_fact_review_fail('invalid_state', v_fact.review_status);
  end if;
  update public.product_facts
    set review_status = 'approved', reviewed_by = v_reviewer, reviewed_at = now(), review_note = v_note
    where id = v_fact.id;
  insert into public.product_fact_review_events (product_fact_id, action, reviewer_id, note)
    values (v_fact.id, 'approve', v_reviewer, v_note);
  return public.product_fact_review_detail(jsonb_build_object('fact_id', v_fact.id));
end;
$$;

create function public.product_fact_review_reject(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_reviewer uuid;
  v_note text;
  v_fact public.product_facts;
begin
  perform public.product_fact_review_check_keys(p_request, array['fact_id', 'reviewer_id', 'note']);
  v_reviewer := public.product_fact_review_uuid(p_request, 'reviewer_id');
  v_note := public.product_fact_review_note(p_request, true);
  v_fact := public.product_fact_review_lock(public.product_fact_review_uuid(p_request, 'fact_id'));
  if v_fact.review_status <> 'needs_review' then
    perform public.product_fact_review_fail('invalid_state', v_fact.review_status);
  end if;
  update public.product_facts
    set review_status = 'rejected', reviewed_by = v_reviewer, reviewed_at = now(), review_note = v_note
    where id = v_fact.id;
  insert into public.product_fact_review_events (product_fact_id, action, reviewer_id, note)
    values (v_fact.id, 'reject', v_reviewer, v_note);
  return public.product_fact_review_detail(jsonb_build_object('fact_id', v_fact.id));
end;
$$;

create function public.product_fact_review_correct(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_reviewer uuid;
  v_note text;
  v_fact public.product_facts;
  v_value jsonb := p_request -> 'value_jsonb';
  v_conditions jsonb := p_request -> 'conditions_jsonb';
  v_aspect text;
  v_approve boolean;
  v_fingerprint text;
  v_key text;
  v_new uuid := gen_random_uuid();
begin
  perform public.product_fact_review_check_keys(p_request, array['fact_id', 'reviewer_id', 'note', 'value_jsonb',
    'conditions_jsonb', 'fact_aspect', 'approve']);
  v_reviewer := public.product_fact_review_uuid(p_request, 'reviewer_id');
  v_note := public.product_fact_review_note(p_request, true);
  if coalesce(jsonb_typeof(v_value), 'missing') not in ('object', 'array') or v_value in ('{}'::jsonb, '[]'::jsonb) then
    perform public.product_fact_review_fail('invalid_request', 'value_jsonb must be a non-empty object or array');
  end if;
  if jsonb_typeof(v_conditions) is distinct from 'object' then
    perform public.product_fact_review_fail('invalid_request', 'conditions_jsonb must be an object');
  end if;
  for v_key in select jsonb_object_keys(v_conditions) loop
    if not exists (select 1 from public.product_condition_keys k
                   where k.condition_key = v_key and k.active and k.business_condition) then
      perform public.product_fact_review_fail('invalid_request', v_key || ' is not an active business condition key');
    end if;
  end loop;
  if p_request ? 'fact_aspect' and jsonb_typeof(p_request -> 'fact_aspect') not in ('string', 'null') then
    perform public.product_fact_review_fail('invalid_request', 'fact_aspect must be text or null');
  end if;
  if p_request ? 'approve' and jsonb_typeof(p_request -> 'approve') <> 'boolean' then
    perform public.product_fact_review_fail('invalid_request', 'approve must be boolean');
  end if;
  v_approve := coalesce((p_request ->> 'approve')::boolean, false);

  v_fact := public.product_fact_review_lock(public.product_fact_review_uuid(p_request, 'fact_id'));
  if v_fact.review_status not in ('needs_review', 'approved') then
    perform public.product_fact_review_fail('invalid_state', v_fact.review_status);
  end if;
  -- Absent fact_aspect keeps the original's aspect; an explicit null clears it.
  v_aspect := case when p_request ? 'fact_aspect' then p_request ->> 'fact_aspect' else v_fact.fact_aspect end;
  if v_aspect is not null and v_aspect !~ '^[a-z][a-z0-9_]*$' then
    perform public.product_fact_review_fail('invalid_request', 'fact_aspect format');
  end if;
  v_fingerprint := public.product_fact_fingerprint(v_fact.fact_type, v_fact.category, v_aspect, v_value, v_conditions);
  if v_fingerprint = v_fact.semantic_fingerprint then
    perform public.product_fact_review_fail('no_change', 'the correction states the same fact');
  end if;
  if exists (select 1 from public.product_facts where product_version_id = v_fact.product_version_id
             and semantic_fingerprint = v_fingerprint) then
    perform public.product_fact_review_fail('duplicate_fact', 'this statement already exists for the version');
  end if;

  -- The replacement: same version, type, shape and evidence; a manual fact that names what it replaces.
  insert into public.product_facts (id, product_version_id, fact_type, category, fact_aspect, value_jsonb,
    conditions_jsonb, value_shape, confidence, review_status, extraction_method, rule_scope, notes,
    source_authority, supersedes_fact_id)
  values (v_new, v_fact.product_version_id, v_fact.fact_type, v_fact.category, v_aspect, v_value, v_conditions,
    v_fact.value_shape, 'high', 'needs_review', 'manual', null, 'manual correction by a reviewer',
    v_fact.source_authority, v_fact.id);
  insert into public.product_fact_evidence (product_fact_id, product_document_id, page_number, source_section,
    evidence_text, extraction_metadata)
  select v_new, e.product_document_id, e.page_number, e.source_section, e.evidence_text,
         e.extraction_metadata || jsonb_build_object('copied_from_fact_id', v_fact.id)
  from public.product_fact_evidence e where e.product_fact_id = v_fact.id;

  -- The original: superseded. An approved original keeps its approver (the triggers forbid changing it);
  -- the person who superseded it is recorded in the audit log.
  if v_fact.review_status = 'needs_review' then
    update public.product_facts
      set review_status = 'superseded', reviewed_by = v_reviewer, reviewed_at = now(), review_note = v_note
      where id = v_fact.id;
  else
    update public.product_facts set review_status = 'superseded' where id = v_fact.id;
  end if;
  insert into public.product_fact_review_events (product_fact_id, action, reviewer_id, note, related_fact_id)
    values (v_new, 'create_replacement', v_reviewer, v_note, v_fact.id),
           (v_fact.id, 'supersede', v_reviewer, v_note, v_new);
  if v_approve then
    update public.product_facts
      set review_status = 'approved', reviewed_by = v_reviewer, reviewed_at = now(), review_note = v_note
      where id = v_new;
    insert into public.product_fact_review_events (product_fact_id, action, reviewer_id, note)
      values (v_new, 'approve', v_reviewer, v_note);
  end if;
  set constraints all immediate;
  return public.product_fact_review_detail(jsonb_build_object('fact_id', v_new));
end;
$$;

-- ---------------------------------------------------------------------------------------------------
revoke all on function
  public.product_fact_review_events_append_only(), public.product_fact_review_fail(text, text),
  public.product_fact_review_check_keys(jsonb, text[]), public.product_fact_review_uuid(jsonb, text),
  public.product_fact_review_note(jsonb, boolean), public.product_fact_review_lock(uuid),
  public.product_fact_review_detail(jsonb), public.product_fact_review_queue(jsonb),
  public.product_fact_review_approve(jsonb), public.product_fact_review_reject(jsonb),
  public.product_fact_review_correct(jsonb)
  from public, anon, authenticated;
grant execute on function
  public.product_fact_review_fail(text, text), public.product_fact_review_check_keys(jsonb, text[]),
  public.product_fact_review_uuid(jsonb, text), public.product_fact_review_note(jsonb, boolean),
  public.product_fact_review_lock(uuid), public.product_fact_review_detail(jsonb),
  public.product_fact_review_queue(jsonb), public.product_fact_review_approve(jsonb),
  public.product_fact_review_reject(jsonb), public.product_fact_review_correct(jsonb)
  to service_role;
