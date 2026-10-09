-- Product catalogue review: the basis of a decision and how it was entered (#70).
--
-- #66 recorded evidence_checked_on as "the date a person checked the official page". A reviewer's attestation (the
-- reviewer states the fact; nobody is claimed to have opened the page that day) is a different kind of evidence, and
-- an operator may enter a decision the reviewer made. Both are now explicit in every audit row:
--
--   decision_basis  official_page_checked (default): evidence_url was checked by a person on evidence_checked_on.
--                   reviewer_attestation: the reviewer attested the decision on evidence_checked_on; evidence_url is
--                   the catalogued official page it refers to, not a claim that the page was opened that day.
--   recorded_via    reviewer (default): the reviewer entered it.
--                   operator_on_reviewer_instruction: someone else (e.g. an automation) entered the reviewer's decision
--                   on the reviewer's explicit instruction; the note must say so.
--
-- Nothing else changes: the reviewer must still be an active admin or manager, the note is required, a status other
-- than draft still needs an official https URL and a date that is not in the future. Existing rows keep the defaults.

alter table public.product_catalog_review_events
  add column decision_basis text not null default 'official_page_checked'
    check (decision_basis in ('official_page_checked', 'reviewer_attestation')),
  add column recorded_via text not null default 'reviewer'
    check (recorded_via in ('reviewer', 'operator_on_reviewer_instruction'));

comment on column public.product_catalog_review_events.decision_basis is
  'official_page_checked: a person checked evidence_url on evidence_checked_on. reviewer_attestation: the reviewer attested the decision on that date; evidence_url is the referenced official page.';
comment on column public.product_catalog_review_events.recorded_via is
  'reviewer: entered by the reviewer. operator_on_reviewer_instruction: entered by someone else on the reviewer''s explicit instruction.';

create function public.product_catalog_review_basis(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_basis text := coalesce(p_request ->> 'decision_basis', 'official_page_checked');
  v_via text := coalesce(p_request ->> 'recorded_via', 'reviewer');
begin
  if (p_request ? 'decision_basis' and jsonb_typeof(p_request -> 'decision_basis') <> 'string')
     or v_basis not in ('official_page_checked', 'reviewer_attestation') then
    perform public.product_catalog_review_fail('invalid_request', 'decision_basis must be official_page_checked or reviewer_attestation');
  end if;
  if (p_request ? 'recorded_via' and jsonb_typeof(p_request -> 'recorded_via') <> 'string')
     or v_via not in ('reviewer', 'operator_on_reviewer_instruction') then
    perform public.product_catalog_review_fail('invalid_request', 'recorded_via must be reviewer or operator_on_reviewer_instruction');
  end if;
  return jsonb_build_object('decision_basis', v_basis, 'recorded_via', v_via);
end;
$$;

revoke all on function public.product_catalog_review_basis(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.product_catalog_review_basis(jsonb) to service_role;

-- The functions below are the #66 functions with the two keys added; create or replace keeps their privileges.

create or replace function public.product_status_resolve(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_product uuid;
  v_reviewer uuid;
  v_status text;
  v_note text;
  v_url text;
  v_checked date;
  v_row record;
  v_host text;
  v_url_host text;
  v_basis jsonb;
begin
  perform public.product_catalog_review_check_keys(p_request,
    array['product_id', 'reviewer_id', 'status', 'note', 'evidence_url', 'evidence_checked_on', 'decision_basis', 'recorded_via']);
  v_product := public.product_catalog_review_uuid(p_request, 'product_id');
  v_reviewer := public.product_catalog_review_uuid(p_request, 'reviewer_id');
  v_status := p_request ->> 'status';
  if jsonb_typeof(p_request -> 'status') is distinct from 'string'
     or v_status not in ('draft', 'active', 'possibly_discontinued', 'discontinued') then
    perform public.product_catalog_review_fail('invalid_request', 'status must be draft, active, possibly_discontinued or discontinued');
  end if;
  v_note := public.product_catalog_review_note(p_request);
  if p_request ? 'evidence_url' and jsonb_typeof(p_request -> 'evidence_url') not in ('string', 'null') then
    perform public.product_catalog_review_fail('invalid_request', 'evidence_url must be text');
  end if;
  v_url := nullif(btrim(p_request ->> 'evidence_url'), '');
  v_checked := public.product_catalog_review_date(p_request, 'evidence_checked_on');
  v_basis := public.product_catalog_review_basis(p_request);
  perform public.product_catalog_require_reviewer(v_reviewer);

  select p.id, p.slug, p.status, i.official_website into v_row
    from public.products p join public.insurers i on i.id = p.insurer_id where p.id = v_product;
  if not found then
    perform public.product_catalog_review_fail('not_found', v_product::text);
  end if;

  -- Any decision other than "unconfirmed" (draft) needs the page a person checked, and when.
  if v_status <> 'draft' and (v_url is null or v_checked is null) then
    perform public.product_catalog_review_fail('evidence_required', null);
  end if;
  if (v_url is null) <> (v_checked is null) then
    perform public.product_catalog_review_fail('evidence_required', 'evidence_url and evidence_checked_on go together');
  end if;
  if v_checked is not null and v_checked > current_date then
    perform public.product_catalog_review_fail('invalid_request', 'evidence_checked_on is in the future');
  end if;
  if v_url is not null then
    v_host := lower(substring(v_row.official_website from '^https://([^/:?#]+)'));
    v_url_host := lower(substring(v_url from '^https://([^/:?#@]+)(?:[/?#]|$)'));
    if v_host is null or v_url_host is null
       or not (v_url_host = v_host or v_url_host = regexp_replace(v_host, '^www\.', '')
               or v_url_host like '%.' || regexp_replace(v_host, '^www\.', '')) then
      perform public.product_catalog_review_fail('evidence_not_official', null);
    end if;
  end if;

  return jsonb_build_object(
    'product_id', v_row.id, 'slug', v_row.slug, 'from', v_row.status, 'to', v_status,
    'would_change', v_row.status is distinct from v_status, 'reviewer_id', v_reviewer, 'note', v_note,
    'evidence_url', v_url, 'evidence_checked_on', v_checked) || v_basis;
end;
$$;

create or replace function public.product_status_apply(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_plan jsonb;
  v_product uuid;
  v_current text;
  v_seq bigint;
begin
  v_plan := public.product_status_resolve(p_request);
  v_product := (v_plan ->> 'product_id')::uuid;
  select status into v_current from public.products where id = v_product for update;
  if v_current = v_plan ->> 'to' then
    perform public.product_catalog_review_fail('no_change', v_current);
  end if;
  update public.products set status = v_plan ->> 'to' where id = v_product;
  insert into public.product_catalog_review_events
    (action, product_id, reviewer_id, old_value, new_value, note, evidence_url, evidence_checked_on, decision_basis, recorded_via)
  values ('set_product_status', v_product, (v_plan ->> 'reviewer_id')::uuid, v_current, v_plan ->> 'to',
          v_plan ->> 'note', v_plan ->> 'evidence_url', (v_plan ->> 'evidence_checked_on')::date,
          v_plan ->> 'decision_basis', v_plan ->> 'recorded_via')
  returning seq into v_seq;
  return jsonb_build_object('product_id', v_product, 'from', v_current, 'to', v_plan ->> 'to', 'event_seq', v_seq);
end;
$$;

create or replace function public.product_version_publish_resolve(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_version uuid;
  v_reviewer uuid;
  v_note text;
  v_effective date;
  v_row record;
  v_basis jsonb;
begin
  perform public.product_catalog_review_check_keys(p_request, array['product_version_id', 'reviewer_id', 'note', 'effective_from', 'decision_basis', 'recorded_via']);
  v_version := public.product_catalog_review_uuid(p_request, 'product_version_id');
  v_reviewer := public.product_catalog_review_uuid(p_request, 'reviewer_id');
  v_note := public.product_catalog_review_note(p_request);
  v_effective := public.product_catalog_review_date(p_request, 'effective_from');
  v_basis := public.product_catalog_review_basis(p_request);
  perform public.product_catalog_require_reviewer(v_reviewer);
  select v.id, v.product_id, v.status, v.version_label, v.effective_from, v.effective_to into v_row
    from public.product_versions v where v.id = v_version;
  if not found then
    perform public.product_catalog_review_fail('not_found', v_version::text);
  end if;
  if v_row.status = 'published' then
    perform public.product_catalog_review_fail('no_change', 'published');
  end if;
  if v_row.status not in ('draft', 'needs_review') then
    perform public.product_catalog_review_fail('invalid_state', v_row.status);
  end if;
  if exists (select 1 from public.product_versions o
             where o.product_id = v_row.product_id and o.id <> v_row.id and o.status = 'published') then
    perform public.product_catalog_review_fail('another_version_published', null);
  end if;
  if v_effective is not null and v_row.effective_to is not null and v_effective > v_row.effective_to then
    perform public.product_catalog_review_fail('invalid_request', 'effective_from is after effective_to');
  end if;
  return jsonb_build_object(
    'product_version_id', v_row.id, 'product_id', v_row.product_id, 'version_label', v_row.version_label,
    'from', v_row.status, 'to', 'published', 'reviewer_id', v_reviewer, 'note', v_note,
    'effective_from', coalesce(v_effective, v_row.effective_from)) || v_basis;
end;
$$;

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
begin
  v_version := public.product_catalog_review_uuid(p_request, 'product_version_id');
  -- Lock the product's versions first, so two publishes of one product serialize; then re-check everything.
  select product_id into v_product from public.product_versions where id = v_version;
  if v_product is not null then
    perform 1 from public.product_versions where product_id = v_product for update;
  end if;
  v_plan := public.product_version_publish_resolve(p_request);
  update public.product_versions
     set status = 'published', approved_by = (v_plan ->> 'reviewer_id')::uuid, approved_at = now(),
         effective_from = (v_plan ->> 'effective_from')::date
   where id = v_version;
  insert into public.product_catalog_review_events (action, product_id, product_version_id, reviewer_id, old_value, new_value, note, decision_basis, recorded_via)
  values ('publish_version', (v_plan ->> 'product_id')::uuid, v_version, (v_plan ->> 'reviewer_id')::uuid,
          v_plan ->> 'from', 'published', v_plan ->> 'note', v_plan ->> 'decision_basis', v_plan ->> 'recorded_via')
  returning seq into v_seq;
  return jsonb_build_object('product_version_id', v_version, 'from', v_plan ->> 'from', 'to', 'published', 'event_seq', v_seq);
end;
$$;

create or replace function public.product_version_archive_apply(p_request jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_version uuid;
  v_reviewer uuid;
  v_note text;
  v_row record;
  v_seq bigint;
  v_basis jsonb;
begin
  perform public.product_catalog_review_check_keys(p_request, array['product_version_id', 'reviewer_id', 'note', 'decision_basis', 'recorded_via']);
  v_version := public.product_catalog_review_uuid(p_request, 'product_version_id');
  v_reviewer := public.product_catalog_review_uuid(p_request, 'reviewer_id');
  v_note := public.product_catalog_review_note(p_request);
  v_basis := public.product_catalog_review_basis(p_request);
  perform public.product_catalog_require_reviewer(v_reviewer);
  select id, product_id, status into v_row from public.product_versions where id = v_version for update;
  if not found then
    perform public.product_catalog_review_fail('not_found', v_version::text);
  end if;
  if v_row.status = 'archived' then
    perform public.product_catalog_review_fail('no_change', 'archived');
  end if;
  if v_row.status <> 'published' then
    perform public.product_catalog_review_fail('invalid_state', v_row.status);
  end if;
  update public.product_versions set status = 'archived' where id = v_version;
  insert into public.product_catalog_review_events (action, product_id, product_version_id, reviewer_id, old_value, new_value, note, decision_basis, recorded_via)
  values ('archive_version', v_row.product_id, v_version, v_reviewer, 'published', 'archived', v_note,
          v_basis ->> 'decision_basis', v_basis ->> 'recorded_via')
  returning seq into v_seq;
  return jsonb_build_object('product_version_id', v_version, 'from', 'published', 'to', 'archived', 'event_seq', v_seq);
end;
$$;
