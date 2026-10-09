-- Machine verification of product facts (#73).
--
-- Policy change (Horace, 2026-10-09): a fact with sufficient evidence may be verified automatically; people handle the
-- exceptions. Human review and machine verification stay separate:
--
--   product_facts.review_status / product_fact_review_events   human review (unchanged)
--   product_fact_machine_verifications                         machine verdicts: verified | refuted | exception
--   product_version_machine_checks                             machine product-level checks (e.g. missed hard rows)
--   product_fact_approval_withdrawals                          a human approval that must no longer count
--
-- A machine record counts only while it is the latest for its fact AND its policy version is the current one AND the
-- fact content still has the recorded fingerprint AND every recorded document is still active with the recorded
-- SHA-256. Any change to the fact (a correction makes a new fact), a document, or the policy ends it; nothing is
-- deleted. product_fact_usability gives each fact's basis: human_review (approved, not withdrawn), machine_verification
-- (valid verified record), or none. product_version_readiness is the one eligibility rule shared by publishing and by
-- the catalogue loader. A machine publish is recorded without a reviewer, as machine_verification_policy.

-- ---------------------------------------------------------------------------------------------------
-- Policy version: bump in a migration whenever the verification rules change; every older record stops counting.
create function public.product_fact_machine_policy()
returns text
language sql
immutable
set search_path = ''
as $$ select 'mv-1'::text $$;

-- The content a verdict is about. A correction creates a new fact, so a verdict never carries over to it.
create function public.product_fact_content_fingerprint(p_fact_id uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select encode(sha256(convert_to(jsonb_build_object(
    'fact_id', f.id, 'product_version_id', f.product_version_id, 'fact_type', f.fact_type, 'category', f.category,
    'fact_aspect', f.fact_aspect, 'value', f.value_jsonb, 'conditions', f.conditions_jsonb)::text, 'UTF8')), 'hex')
  from public.product_facts f where f.id = p_fact_id
$$;

create table public.product_fact_machine_verifications (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity unique,
  product_fact_id uuid not null references public.product_facts (id) on delete restrict,
  product_version_id uuid not null references public.product_versions (id) on delete restrict,
  policy_version text not null check (policy_version ~ '^mv-[0-9]+$'),
  verifier_version text not null check (verifier_version ~ '^[a-z0-9][a-z0-9.\-]{0,40}$'),
  method text not null check (char_length(method) between 1 and 100),
  result text not null check (result in ('verified', 'refuted', 'exception')),
  reasons jsonb not null default '[]' check (jsonb_typeof(reasons) = 'array'),
  locations jsonb not null default '[]' check (jsonb_typeof(locations) = 'array'),
  fact_fingerprint text not null check (fact_fingerprint ~ '^[0-9a-f]{64}$'),
  documents jsonb not null check (jsonb_typeof(documents) = 'array' and jsonb_array_length(documents) > 0),
  created_at timestamptz not null default now(),
  -- A verified record has no open reasons; a refuted or exception record always says why.
  check ((result = 'verified') = (jsonb_array_length(reasons) = 0))
);
comment on table public.product_fact_machine_verifications is
  'Append-only machine verdicts on product facts (#73). Not human review: never sets review_status.';
create index product_fact_machine_verifications_fact_idx on public.product_fact_machine_verifications (product_fact_id, seq);
create index product_fact_machine_verifications_version_idx on public.product_fact_machine_verifications (product_version_id);

create table public.product_version_machine_checks (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity unique,
  product_version_id uuid not null references public.product_versions (id) on delete restrict,
  policy_version text not null check (policy_version ~ '^mv-[0-9]+$'),
  verifier_version text not null check (verifier_version ~ '^[a-z0-9][a-z0-9.\-]{0,40}$'),
  result text not null check (result in ('passed', 'failed')),
  checks jsonb not null check (jsonb_typeof(checks) = 'array'),
  documents jsonb not null check (jsonb_typeof(documents) = 'array' and jsonb_array_length(documents) > 0),
  created_at timestamptz not null default now()
);
comment on table public.product_version_machine_checks is
  'Append-only machine product-level checks (#73), e.g. summary-table rows that no fact covers.';
create index product_version_machine_checks_version_idx on public.product_version_machine_checks (product_version_id, seq);

create table public.product_fact_approval_withdrawals (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity unique,
  product_fact_id uuid not null unique references public.product_facts (id) on delete restrict,
  authorized_by uuid not null references public.agent_profiles (user_id) on delete restrict,
  recorded_via text not null check (recorded_via in ('reviewer', 'operator_on_reviewer_instruction')),
  note text not null check (btrim(note) <> '' and char_length(note) <= 2000),
  created_at timestamptz not null default now()
);
comment on table public.product_fact_approval_withdrawals is
  'Append-only: a human approval that no longer counts (e.g. a workflow-test approval). The review history is untouched.';

create function public.product_fact_machine_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = '23514';
end;
$$;

create trigger product_fact_machine_verifications_append_only before update or delete on public.product_fact_machine_verifications
  for each row execute function public.product_fact_machine_append_only();
create trigger product_fact_machine_verifications_no_truncate before truncate on public.product_fact_machine_verifications
  for each statement execute function public.product_fact_machine_append_only();
alter table public.product_fact_machine_verifications enable row level security;
-- revoke all also removes PostgreSQL 17 MAINTAIN (see #51).
revoke all on table public.product_fact_machine_verifications from public, anon, authenticated, service_role;
grant select, insert on table public.product_fact_machine_verifications to service_role;
revoke all on sequence public.product_fact_machine_verifications_seq_seq from public, anon, authenticated, service_role;
grant usage on sequence public.product_fact_machine_verifications_seq_seq to service_role;

create trigger product_version_machine_checks_append_only before update or delete on public.product_version_machine_checks
  for each row execute function public.product_fact_machine_append_only();
create trigger product_version_machine_checks_no_truncate before truncate on public.product_version_machine_checks
  for each statement execute function public.product_fact_machine_append_only();
alter table public.product_version_machine_checks enable row level security;
-- revoke all also removes PostgreSQL 17 MAINTAIN (see #51).
revoke all on table public.product_version_machine_checks from public, anon, authenticated, service_role;
grant select, insert on table public.product_version_machine_checks to service_role;
revoke all on sequence public.product_version_machine_checks_seq_seq from public, anon, authenticated, service_role;
grant usage on sequence public.product_version_machine_checks_seq_seq to service_role;

create trigger product_fact_approval_withdrawals_append_only before update or delete on public.product_fact_approval_withdrawals
  for each row execute function public.product_fact_machine_append_only();
create trigger product_fact_approval_withdrawals_no_truncate before truncate on public.product_fact_approval_withdrawals
  for each statement execute function public.product_fact_machine_append_only();
alter table public.product_fact_approval_withdrawals enable row level security;
-- revoke all also removes PostgreSQL 17 MAINTAIN (see #51).
revoke all on table public.product_fact_approval_withdrawals from public, anon, authenticated, service_role;
grant select, insert on table public.product_fact_approval_withdrawals to service_role;
revoke all on sequence public.product_fact_approval_withdrawals_seq_seq from public, anon, authenticated, service_role;
grant usage on sequence public.product_fact_approval_withdrawals_seq_seq to service_role;

-- ---------------------------------------------------------------------------------------------------
-- Current validity and usability.

-- True while every recorded document is still an active document of the version's product with the same SHA-256.
create function public.product_fact_machine_documents_current(p_documents jsonb, p_product_version_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce(bool_and(exists (
    select 1 from public.product_documents d join public.product_versions v on v.product_id = d.product_id
    where v.id = p_product_version_id and d.id = (doc ->> 'document_id')::uuid and d.active and d.sha256 = doc ->> 'sha256')), false)
  from jsonb_array_elements(p_documents) doc
$$;

create view public.product_fact_machine_status with (security_invoker = true) as
  select distinct on (m.product_fact_id)
    m.product_fact_id, m.product_version_id, m.id as verification_id, m.seq, m.result, m.policy_version, m.verifier_version,
    m.method, m.reasons, m.created_at,
    (m.policy_version = public.product_fact_machine_policy()
      and m.fact_fingerprint = public.product_fact_content_fingerprint(m.product_fact_id)
      and f.review_status in ('needs_review', 'approved')
      and public.product_fact_machine_documents_current(m.documents, m.product_version_id)) as valid
  from public.product_fact_machine_verifications m
  join public.product_facts f on f.id = m.product_fact_id
  order by m.product_fact_id, m.seq desc;

create view public.product_fact_usability with (security_invoker = true) as
  select f.id as product_fact_id, f.product_version_id, f.fact_type, f.category, f.review_status,
    t.recommendation_use,
    (f.review_status = 'approved' and w.product_fact_id is null) as human_approved,
    (w.product_fact_id is not null) as approval_withdrawn,
    coalesce(s.valid and s.result = 'verified', false) as machine_verified,
    coalesce(s.valid and s.result = 'refuted', false) as machine_refuted,
    case when s.valid then s.result end as machine_result,
    s.verification_id, s.policy_version, s.verifier_version,
    case
      when f.review_status = 'approved' and w.product_fact_id is null then 'human_review'
      when s.valid and s.result = 'verified' then 'machine_verification'
    end as basis
  from public.product_facts f
  join public.product_fact_types t on t.fact_type = f.fact_type and t.category = f.category
  left join public.product_fact_approval_withdrawals w on w.product_fact_id = f.id
  left join public.product_fact_machine_status s on s.product_fact_id = f.id
  where f.review_status in ('needs_review', 'approved');

revoke all on public.product_fact_machine_status, public.product_fact_usability from public, anon, authenticated, service_role;
grant select on public.product_fact_machine_status, public.product_fact_usability to service_role;

-- The single eligibility rule for publishing (and for the loader). Hard conditions = recommendation_use hard_filter.
create function public.product_version_readiness(p_product_version_id uuid)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_version record;
  v_entry_age int;
  v_open int;
  v_refuted int;
  v_conflicts int;
  v_check record;
  v_other_published boolean;
  v_blockers text[] := '{}';
begin
  select v.id, v.status, v.product_id, p.status as product_status into v_version
    from public.product_versions v join public.products p on p.id = v.product_id where v.id = p_product_version_id;
  if not found then
    return jsonb_build_object('found', false, 'eligible', false, 'blockers', jsonb_build_array('not_found'));
  end if;
  select count(*) filter (where u.fact_type = 'entry_age' and u.basis is not null),
         count(*) filter (where u.basis is null and not u.machine_refuted),
         count(*) filter (where u.machine_refuted)
    into v_entry_age, v_open, v_refuted
    from public.product_fact_usability u
    where u.product_version_id = p_product_version_id and u.recommendation_use = 'hard_filter';
  select count(*) into v_conflicts
    from public.product_fact_relations r
    join public.product_fact_usability a on a.product_fact_id = r.source_fact_id
    join public.product_fact_usability b on b.product_fact_id = r.target_fact_id
    where r.relation_type = 'conflicts' and r.product_version_id = p_product_version_id
      and (a.basis is not null or b.basis is not null);
  select c.result, c.policy_version = public.product_fact_machine_policy()
           and public.product_fact_machine_documents_current(c.documents, c.product_version_id) as valid
    into v_check
    from public.product_version_machine_checks c where c.product_version_id = p_product_version_id order by c.seq desc limit 1;
  select exists (select 1 from public.product_versions o where o.product_id = v_version.product_id and o.id <> v_version.id and o.status = 'published')
    into v_other_published;

  if v_version.product_status <> 'active' then v_blockers := array_append(v_blockers, 'product_not_active'); end if;
  if v_version.status not in ('draft', 'needs_review', 'published') then v_blockers := array_append(v_blockers, 'version_not_publishable'); end if;
  if v_other_published then v_blockers := array_append(v_blockers, 'another_version_published'); end if;
  if v_entry_age = 0 then v_blockers := array_append(v_blockers, 'entry_age_not_usable'); end if;
  if v_open > 0 then v_blockers := array_append(v_blockers, 'open_hard_conditions'); end if;
  if v_conflicts > 0 then v_blockers := array_append(v_blockers, 'unresolved_conflicts'); end if;
  if v_check is null or not v_check.valid then v_blockers := array_append(v_blockers, 'product_check_missing');
  elsif v_check.result <> 'passed' then v_blockers := array_append(v_blockers, 'product_check_failed'); end if;

  return jsonb_build_object(
    'found', true, 'product_status', v_version.product_status, 'version_status', v_version.status,
    'entry_age_usable', v_entry_age, 'open_hard_conditions', v_open, 'refuted_hard_conditions', v_refuted,
    'unresolved_conflicts', v_conflicts, 'product_check', case when v_check is null then 'missing' when not v_check.valid then 'stale' else v_check.result end,
    'blockers', to_jsonb(v_blockers), 'eligible', cardinality(v_blockers) = 0);
end;
$$;


-- ---------------------------------------------------------------------------------------------------
-- Writes (service_role only). Refusals: P0001 'product_fact_machine:<code>'.

create function public.product_fact_machine_fail(p_code text, p_detail text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'product_fact_machine:%', p_code using errcode = 'P0001', detail = coalesce(p_detail, '');
end;
$$;

-- [{source_url, sha256}] → [{document_id, sha256}] of active documents of the version's product, or a refusal.
create function public.product_fact_machine_resolve_documents(p_documents jsonb, p_product_version_id uuid)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_item jsonb;
  v_doc record;
  v_out jsonb := '[]';
begin
  if jsonb_typeof(p_documents) is distinct from 'array' or jsonb_array_length(p_documents) = 0 then
    perform public.product_fact_machine_fail('invalid_request', 'documents must be a non-empty array');
  end if;
  for v_item in select * from jsonb_array_elements(p_documents) loop
    select d.id, d.sha256 into v_doc
      from public.product_documents d join public.product_versions v on v.product_id = d.product_id
      where v.id = p_product_version_id and d.active and d.source_url = v_item ->> 'source_url';
    if not found then
      perform public.product_fact_machine_fail('document_not_found', v_item ->> 'source_url');
    end if;
    if v_doc.sha256 is distinct from v_item ->> 'sha256' then
      perform public.product_fact_machine_fail('document_changed', v_item ->> 'source_url');
    end if;
    v_out := v_out || jsonb_build_array(jsonb_build_object('document_id', v_doc.id, 'sha256', v_doc.sha256));
  end loop;
  return v_out;
end;
$$;

create function public.product_fact_machine_verify_record(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_key text;
  v_fact record;
  v_checked jsonb := p_request -> 'checked';
  v_documents jsonb;
  v_fingerprint text;
  v_latest record;
  v_id uuid;
  v_seq bigint;
begin
  if jsonb_typeof(p_request) is distinct from 'object' then
    perform public.product_fact_machine_fail('invalid_request', 'request must be an object');
  end if;
  for v_key in select jsonb_object_keys(p_request) loop
    if v_key not in ('fact_id', 'policy_version', 'verifier_version', 'method', 'result', 'reasons', 'locations', 'checked', 'documents') then
      perform public.product_fact_machine_fail('invalid_request', 'unknown field ' || v_key);
    end if;
  end loop;
  if p_request ->> 'policy_version' is distinct from public.product_fact_machine_policy() then
    perform public.product_fact_machine_fail('policy_version_mismatch', p_request ->> 'policy_version');
  end if;
  if (p_request ->> 'fact_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform public.product_fact_machine_fail('invalid_request', 'fact_id must be a lowercase uuid');
  end if;
  select f.* into v_fact from public.product_facts f where f.id = (p_request ->> 'fact_id')::uuid for update;
  if not found then
    perform public.product_fact_machine_fail('not_found', p_request ->> 'fact_id');
  end if;
  if v_fact.review_status not in ('needs_review', 'approved') then
    perform public.product_fact_machine_fail('invalid_state', v_fact.review_status);
  end if;
  -- The verdict must be about exactly the current content.
  if jsonb_typeof(v_checked) is distinct from 'object'
     or v_checked -> 'value' is distinct from v_fact.value_jsonb
     or coalesce(v_checked -> 'conditions', '{}') is distinct from v_fact.conditions_jsonb
     or v_checked ->> 'fact_type' is distinct from v_fact.fact_type
     or v_checked ->> 'fact_aspect' is distinct from v_fact.fact_aspect then
    perform public.product_fact_machine_fail('content_mismatch', null);
  end if;
  v_documents := public.product_fact_machine_resolve_documents(p_request -> 'documents', v_fact.product_version_id);
  v_fingerprint := public.product_fact_content_fingerprint(v_fact.id);
  select m.result, m.verifier_version, m.fact_fingerprint, m.policy_version, m.documents into v_latest
    from public.product_fact_machine_verifications m where m.product_fact_id = v_fact.id order by m.seq desc limit 1;
  if found and v_latest.result = p_request ->> 'result' and v_latest.verifier_version = p_request ->> 'verifier_version'
     and v_latest.fact_fingerprint = v_fingerprint and v_latest.policy_version = p_request ->> 'policy_version'
     and v_latest.documents @> v_documents and v_documents @> v_latest.documents then
    perform public.product_fact_machine_fail('no_change', v_latest.result);
  end if;
  insert into public.product_fact_machine_verifications
    (product_fact_id, product_version_id, policy_version, verifier_version, method, result, reasons, locations, fact_fingerprint, documents)
  values (v_fact.id, v_fact.product_version_id, p_request ->> 'policy_version', p_request ->> 'verifier_version', p_request ->> 'method',
          p_request ->> 'result', coalesce(p_request -> 'reasons', '[]'), coalesce(p_request -> 'locations', '[]'), v_fingerprint, v_documents)
  returning id, seq into v_id, v_seq;
  return jsonb_build_object('verification_id', v_id, 'seq', v_seq, 'fact_id', v_fact.id, 'result', p_request ->> 'result');
end;
$$;

create function public.product_version_machine_check_record(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_version uuid;
  v_documents jsonb;
  v_latest record;
  v_seq bigint;
begin
  if p_request ->> 'policy_version' is distinct from public.product_fact_machine_policy() then
    perform public.product_fact_machine_fail('policy_version_mismatch', p_request ->> 'policy_version');
  end if;
  if (p_request ->> 'product_version_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform public.product_fact_machine_fail('invalid_request', 'product_version_id must be a lowercase uuid');
  end if;
  select id into v_version from public.product_versions where id = (p_request ->> 'product_version_id')::uuid;
  if not found then
    perform public.product_fact_machine_fail('not_found', p_request ->> 'product_version_id');
  end if;
  v_documents := public.product_fact_machine_resolve_documents(p_request -> 'documents', v_version);
  select c.result, c.checks, c.verifier_version, c.policy_version, c.documents into v_latest
    from public.product_version_machine_checks c where c.product_version_id = v_version order by c.seq desc limit 1;
  if found and v_latest.result = p_request ->> 'result' and v_latest.checks = p_request -> 'checks'
     and v_latest.verifier_version = p_request ->> 'verifier_version' and v_latest.policy_version = p_request ->> 'policy_version'
     and v_latest.documents @> v_documents and v_documents @> v_latest.documents then
    perform public.product_fact_machine_fail('no_change', v_latest.result);
  end if;
  insert into public.product_version_machine_checks (product_version_id, policy_version, verifier_version, result, checks, documents)
  values (v_version, p_request ->> 'policy_version', p_request ->> 'verifier_version', p_request ->> 'result', p_request -> 'checks', v_documents)
  returning seq into v_seq;
  return jsonb_build_object('product_version_id', v_version, 'seq', v_seq, 'result', p_request ->> 'result');
end;
$$;

create function public.product_fact_approval_withdraw(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_fact record;
  v_seq bigint;
begin
  if (p_request ->> 'fact_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or (p_request ->> 'authorized_by') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform public.product_fact_machine_fail('invalid_request', 'fact_id and authorized_by must be lowercase uuids');
  end if;
  if coalesce(p_request ->> 'recorded_via', '') not in ('reviewer', 'operator_on_reviewer_instruction') then
    perform public.product_fact_machine_fail('invalid_request', 'recorded_via');
  end if;
  if nullif(btrim(p_request ->> 'note'), '') is null then
    perform public.product_fact_machine_fail('note_required', null);
  end if;
  if not exists (select 1 from public.agent_profiles a where a.user_id = (p_request ->> 'authorized_by')::uuid and a.role = 'admin' and a.status = 'active') then
    perform public.product_fact_machine_fail('not_authorized', null);
  end if;
  select f.id, f.review_status into v_fact from public.product_facts f where f.id = (p_request ->> 'fact_id')::uuid for update;
  if not found then
    perform public.product_fact_machine_fail('not_found', p_request ->> 'fact_id');
  end if;
  if v_fact.review_status <> 'approved' then
    perform public.product_fact_machine_fail('invalid_state', v_fact.review_status);
  end if;
  if exists (select 1 from public.product_fact_approval_withdrawals w where w.product_fact_id = v_fact.id) then
    perform public.product_fact_machine_fail('no_change', 'withdrawn');
  end if;
  insert into public.product_fact_approval_withdrawals (product_fact_id, authorized_by, recorded_via, note)
  values (v_fact.id, (p_request ->> 'authorized_by')::uuid, p_request ->> 'recorded_via', btrim(p_request ->> 'note'))
  returning seq into v_seq;
  return jsonb_build_object('fact_id', v_fact.id, 'seq', v_seq);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Machine publish: no reviewer; recorded as machine_verification_policy.

alter table public.product_versions
  add column publish_basis text check (publish_basis in ('human_review', 'machine_verification')),
  add column machine_policy_version text check (machine_policy_version is null or machine_policy_version ~ '^mv-[0-9]+$');

do $$
declare
  v_name text;
begin
  select conname into v_name from pg_constraint
    where conrelid = 'public.product_versions'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%status <> ''published''%approved_by IS NOT NULL%';
  if v_name is null then
    raise exception 'publish gate constraint not found';
  end if;
  execute format('alter table public.product_versions drop constraint %I', v_name);
end $$;
-- Published means: approved by a person, or published by the machine under a named policy version.
alter table public.product_versions add constraint product_versions_publish_gate check (
  status <> 'published'
  or (approved_by is not null and coalesce(publish_basis, 'human_review') = 'human_review')
  or (publish_basis = 'machine_verification' and machine_policy_version is not null and approved_by is null));

alter table public.product_catalog_review_events alter column reviewer_id drop not null;
alter table public.product_catalog_review_events drop constraint product_catalog_review_events_decision_basis_check;
alter table public.product_catalog_review_events drop constraint product_catalog_review_events_recorded_via_check;
alter table public.product_catalog_review_events
  add constraint product_catalog_review_events_decision_basis_check
    check (decision_basis in ('official_page_checked', 'reviewer_attestation', 'machine_verification_policy')),
  add constraint product_catalog_review_events_recorded_via_check
    check (recorded_via in ('reviewer', 'operator_on_reviewer_instruction', 'machine')),
  -- No person is named for a machine decision, and a person is always named otherwise.
  add constraint product_catalog_review_events_machine_check
    check ((decision_basis = 'machine_verification_policy') = (reviewer_id is null)
           and (decision_basis = 'machine_verification_policy') = (recorded_via = 'machine'));

create function public.product_version_machine_publish_apply(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_version uuid;
  v_product uuid;
  v_status text;
  v_readiness jsonb;
  v_seq bigint;
begin
  if p_request ->> 'policy_version' is distinct from public.product_fact_machine_policy() then
    perform public.product_fact_machine_fail('policy_version_mismatch', p_request ->> 'policy_version');
  end if;
  if (p_request ->> 'product_version_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform public.product_fact_machine_fail('invalid_request', 'product_version_id must be a lowercase uuid');
  end if;
  if nullif(btrim(p_request ->> 'note'), '') is null then
    perform public.product_fact_machine_fail('note_required', null);
  end if;
  select product_id into v_product from public.product_versions where id = (p_request ->> 'product_version_id')::uuid;
  if v_product is not null then
    perform 1 from public.product_versions where product_id = v_product for update;
  end if;
  select id, status into v_version, v_status from public.product_versions where id = (p_request ->> 'product_version_id')::uuid;
  if not found then
    perform public.product_fact_machine_fail('not_found', p_request ->> 'product_version_id');
  end if;
  if v_status = 'published' then
    perform public.product_fact_machine_fail('no_change', 'published');
  end if;
  v_readiness := public.product_version_readiness(v_version);
  if not (v_readiness ->> 'eligible')::boolean then
    perform public.product_fact_machine_fail('not_ready', (v_readiness -> 'blockers')::text);
  end if;
  update public.product_versions
     set status = 'published', publish_basis = 'machine_verification', machine_policy_version = public.product_fact_machine_policy()
   where id = v_version;
  insert into public.product_catalog_review_events (action, product_id, product_version_id, reviewer_id, old_value, new_value, note, decision_basis, recorded_via)
  values ('publish_version', v_product, v_version, null, v_status, 'published', btrim(p_request ->> 'note'), 'machine_verification_policy', 'machine')
  returning seq into v_seq;
  return jsonb_build_object('product_version_id', v_version, 'from', v_status, 'to', 'published', 'event_seq', v_seq, 'readiness', v_readiness);
end;
$$;

-- Human publish keeps its rules and now also needs the shared minimum: product on sale and a usable entry age.
create or replace function public.product_version_publish_apply(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_plan jsonb;
  v_version uuid;
  v_product uuid;
  v_seq bigint;
  v_readiness jsonb;
begin
  v_version := public.product_catalog_review_uuid(p_request, 'product_version_id');
  select product_id into v_product from public.product_versions where id = v_version;
  if v_product is not null then
    perform 1 from public.product_versions where product_id = v_product for update;
  end if;
  v_plan := public.product_version_publish_resolve(p_request);
  v_readiness := public.product_version_readiness(v_version);
  if (v_readiness ->> 'product_status') <> 'active' or (v_readiness ->> 'entry_age_usable')::int = 0 then
    perform public.product_catalog_review_fail('invalid_state', 'needs an active product and a usable entry age');
  end if;
  update public.product_versions
     set status = 'published', approved_by = (v_plan ->> 'reviewer_id')::uuid, approved_at = now(),
         effective_from = (v_plan ->> 'effective_from')::date, publish_basis = 'human_review'
   where id = v_version;
  insert into public.product_catalog_review_events (action, product_id, product_version_id, reviewer_id, old_value, new_value, note, decision_basis, recorded_via)
  values ('publish_version', (v_plan ->> 'product_id')::uuid, v_version, (v_plan ->> 'reviewer_id')::uuid,
          v_plan ->> 'from', 'published', v_plan ->> 'note', v_plan ->> 'decision_basis', v_plan ->> 'recorded_via')
  returning seq into v_seq;
  return jsonb_build_object('product_version_id', v_version, 'from', v_plan ->> 'from', 'to', 'published', 'event_seq', v_seq);
end;
$$;

-- One row per version, for readers that take rows (the catalogue loader reads it with a plain GET).
create view public.product_version_readiness_status with (security_invoker = true) as
  select v.id as product_version_id, v.product_id, v.status, v.publish_basis, public.product_version_readiness(v.id) as readiness
  from public.product_versions v;
revoke all on public.product_version_readiness_status from public, anon, authenticated, service_role;
grant select on public.product_version_readiness_status to service_role;

-- Privileges: every function service_role only; the trigger function nobody.
revoke all on function
  public.product_fact_machine_policy(), public.product_fact_content_fingerprint(uuid),
  public.product_fact_machine_documents_current(jsonb, uuid), public.product_version_readiness(uuid),
  public.product_fact_machine_fail(text, text), public.product_fact_machine_resolve_documents(jsonb, uuid),
  public.product_fact_machine_verify_record(jsonb), public.product_version_machine_check_record(jsonb),
  public.product_fact_approval_withdraw(jsonb), public.product_version_machine_publish_apply(jsonb),
  public.product_fact_machine_append_only()
  from public, anon, authenticated, service_role;
grant execute on function
  public.product_fact_machine_policy(), public.product_fact_content_fingerprint(uuid),
  public.product_fact_machine_documents_current(jsonb, uuid), public.product_version_readiness(uuid),
  public.product_fact_machine_fail(text, text), public.product_fact_machine_resolve_documents(jsonb, uuid),
  public.product_fact_machine_verify_record(jsonb), public.product_version_machine_check_record(jsonb),
  public.product_fact_approval_withdraw(jsonb), public.product_version_machine_publish_apply(jsonb)
  to service_role;
