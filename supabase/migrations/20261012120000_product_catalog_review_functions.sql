-- Product catalogue review (#66): the human publish gate as audited functions.
--
-- products.status (on sale) and product_versions.status (published) had no controlled path: only a direct UPDATE,
-- with no evidence and no reviewer check. These functions are that path:
--
--   product_status_plan / product_status_apply({product_id, reviewer_id, status, note, evidence_url?, evidence_checked_on?})
--   product_version_publish_plan / product_version_publish_apply({product_version_id, reviewer_id, note, effective_from?})
--   product_version_archive_apply({product_version_id, reviewer_id, note})
--
-- Rules:
--   - reviewer_id must be an ACTIVE admin or manager in agent_profiles: a real person's account. There is no machine
--     reviewer. The server supplies it from its own configuration, never from a browser request.
--   - note is required. A status other than draft also requires evidence_url, an https page on the insurer's official
--     host, and evidence_checked_on, the date a person checked it (not in the future). No date is ever invented.
--   - publish: the version must be draft or needs_review, and the product must have no other published version.
--     effective_from is optional; when given it must be a date from the evidence, and is never defaulted.
--   - archive: only a published version; this is the rollback of a publish.
--   - Every apply writes one append-only product_catalog_review_events row in the same transaction. A plan returns
--     the change without writing. Applying a change that is already in place is refused (no_change), so a re-run
--     never writes twice.
--   - Facts and their review status are never touched.
-- Refusals: P0001 'product_catalog_review:<code>': invalid_request, not_found, reviewer_not_authorized,
-- note_required, evidence_required, evidence_not_official, invalid_state, another_version_published, no_change.

create table public.product_catalog_review_events (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity unique,
  action text not null check (action in ('set_product_status', 'publish_version', 'archive_version')),
  product_id uuid not null references public.products (id) on delete restrict,
  product_version_id uuid references public.product_versions (id) on delete restrict,
  reviewer_id uuid not null references public.agent_profiles (user_id) on delete restrict,
  old_value text,
  new_value text not null,
  note text not null check (btrim(note) <> '' and char_length(note) <= 2000),
  evidence_url text check (evidence_url is null or evidence_url ~ '^https://'),
  evidence_checked_on date,
  created_at timestamptz not null default now(),
  check ((action = 'set_product_status') = (product_version_id is null)),
  check ((evidence_url is null) = (evidence_checked_on is null))
);

comment on table public.product_catalog_review_events is
  'Append-only audit of human publish-gate decisions: product on-sale status and version publish / archive.';

create index product_catalog_review_events_product_idx on public.product_catalog_review_events (product_id, seq);

create function public.product_catalog_review_append_only()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = '23514';
end;
$$;

create trigger product_catalog_review_events_append_only before update or delete on public.product_catalog_review_events
  for each row execute function public.product_catalog_review_append_only();
create trigger product_catalog_review_events_no_truncate before truncate on public.product_catalog_review_events
  for each statement execute function public.product_catalog_review_append_only();

alter table public.product_catalog_review_events enable row level security;
-- revoke all also removes PostgreSQL 17 MAINTAIN, which project default ACLs may grant (see #51).
revoke all on table public.product_catalog_review_events from public, anon, authenticated, service_role;
grant select, insert on table public.product_catalog_review_events to service_role;
revoke all on sequence public.product_catalog_review_events_seq_seq from public, anon, authenticated, service_role;
grant usage on sequence public.product_catalog_review_events_seq_seq to service_role;

-- ---------------------------------------------------------------------------------------------------
-- Helpers.
create function public.product_catalog_review_fail(p_code text, p_detail text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'product_catalog_review:%', p_code using errcode = 'P0001', detail = coalesce(p_detail, '');
end;
$$;

create function public.product_catalog_review_check_keys(p_request jsonb, p_allowed text[])
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_key text;
begin
  if jsonb_typeof(p_request) is distinct from 'object' then
    perform public.product_catalog_review_fail('invalid_request', 'request must be an object');
  end if;
  for v_key in select jsonb_object_keys(p_request) loop
    if not v_key = any (p_allowed) then
      perform public.product_catalog_review_fail('invalid_request', 'unknown field ' || v_key);
    end if;
  end loop;
end;
$$;

create function public.product_catalog_review_uuid(p_request jsonb, p_key text)
returns uuid
language plpgsql
set search_path = ''
as $$
begin
  if jsonb_typeof(p_request -> p_key) is distinct from 'string'
     or (p_request ->> p_key) !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform public.product_catalog_review_fail('invalid_request', p_key || ' must be a lowercase uuid');
  end if;
  return (p_request ->> p_key)::uuid;
end;
$$;

create function public.product_catalog_review_note(p_request jsonb)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_note text;
begin
  if p_request ? 'note' and jsonb_typeof(p_request -> 'note') <> 'string' then
    perform public.product_catalog_review_fail('invalid_request', 'note must be text');
  end if;
  v_note := nullif(btrim(p_request ->> 'note'), '');
  if v_note is null then
    perform public.product_catalog_review_fail('note_required', null);
  end if;
  if char_length(v_note) > 2000 then
    perform public.product_catalog_review_fail('invalid_request', 'note must be at most 2000 characters');
  end if;
  return v_note;
end;
$$;

-- A strict YYYY-MM-DD date, or null when the key is absent.
create function public.product_catalog_review_date(p_request jsonb, p_key text)
returns date
language plpgsql
set search_path = ''
as $$
declare
  v_text text;
begin
  if not p_request ? p_key or jsonb_typeof(p_request -> p_key) = 'null' then
    return null;
  end if;
  v_text := p_request ->> p_key;
  if jsonb_typeof(p_request -> p_key) <> 'string' or v_text !~ '^\d{4}-\d{2}-\d{2}$' then
    perform public.product_catalog_review_fail('invalid_request', p_key || ' must be a YYYY-MM-DD date');
  end if;
  begin
    return v_text::date;
  exception when others then
    perform public.product_catalog_review_fail('invalid_request', p_key || ' is not a valid date');
  end;
end;
$$;

create function public.product_catalog_require_reviewer(p_reviewer uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from public.agent_profiles a
                 where a.user_id = p_reviewer and a.role in ('admin', 'manager') and a.status = 'active') then
    perform public.product_catalog_review_fail('reviewer_not_authorized', null);
  end if;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Product on-sale status.
create function public.product_status_resolve(p_request jsonb)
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
begin
  perform public.product_catalog_review_check_keys(p_request,
    array['product_id', 'reviewer_id', 'status', 'note', 'evidence_url', 'evidence_checked_on']);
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
    'evidence_url', v_url, 'evidence_checked_on', v_checked);
end;
$$;

create function public.product_status_plan(p_request jsonb)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select public.product_status_resolve(p_request)
$$;

create function public.product_status_apply(p_request jsonb)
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
    (action, product_id, reviewer_id, old_value, new_value, note, evidence_url, evidence_checked_on)
  values ('set_product_status', v_product, (v_plan ->> 'reviewer_id')::uuid, v_current, v_plan ->> 'to',
          v_plan ->> 'note', v_plan ->> 'evidence_url', (v_plan ->> 'evidence_checked_on')::date)
  returning seq into v_seq;
  return jsonb_build_object('product_id', v_product, 'from', v_current, 'to', v_plan ->> 'to', 'event_seq', v_seq);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Version publish and archive.
create function public.product_version_publish_resolve(p_request jsonb)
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
begin
  perform public.product_catalog_review_check_keys(p_request, array['product_version_id', 'reviewer_id', 'note', 'effective_from']);
  v_version := public.product_catalog_review_uuid(p_request, 'product_version_id');
  v_reviewer := public.product_catalog_review_uuid(p_request, 'reviewer_id');
  v_note := public.product_catalog_review_note(p_request);
  v_effective := public.product_catalog_review_date(p_request, 'effective_from');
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
    'effective_from', coalesce(v_effective, v_row.effective_from));
end;
$$;

create function public.product_version_publish_plan(p_request jsonb)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select public.product_version_publish_resolve(p_request)
$$;

create function public.product_version_publish_apply(p_request jsonb)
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
  insert into public.product_catalog_review_events (action, product_id, product_version_id, reviewer_id, old_value, new_value, note)
  values ('publish_version', (v_plan ->> 'product_id')::uuid, v_version, (v_plan ->> 'reviewer_id')::uuid,
          v_plan ->> 'from', 'published', v_plan ->> 'note')
  returning seq into v_seq;
  return jsonb_build_object('product_version_id', v_version, 'from', v_plan ->> 'from', 'to', 'published', 'event_seq', v_seq);
end;
$$;

create function public.product_version_archive_apply(p_request jsonb)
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
begin
  perform public.product_catalog_review_check_keys(p_request, array['product_version_id', 'reviewer_id', 'note']);
  v_version := public.product_catalog_review_uuid(p_request, 'product_version_id');
  v_reviewer := public.product_catalog_review_uuid(p_request, 'reviewer_id');
  v_note := public.product_catalog_review_note(p_request);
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
  insert into public.product_catalog_review_events (action, product_id, product_version_id, reviewer_id, old_value, new_value, note)
  values ('archive_version', v_row.product_id, v_version, v_reviewer, 'published', 'archived', v_note)
  returning seq into v_seq;
  return jsonb_build_object('product_version_id', v_version, 'from', 'published', 'to', 'archived', 'event_seq', v_seq);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Privileges: service_role only (the local review server). Browser roles get nothing.
revoke all on function
  public.product_catalog_review_append_only(), public.product_catalog_review_fail(text, text),
  public.product_catalog_review_check_keys(jsonb, text[]), public.product_catalog_review_uuid(jsonb, text),
  public.product_catalog_review_note(jsonb), public.product_catalog_review_date(jsonb, text),
  public.product_catalog_require_reviewer(uuid), public.product_status_resolve(jsonb),
  public.product_status_plan(jsonb), public.product_status_apply(jsonb),
  public.product_version_publish_resolve(jsonb), public.product_version_publish_plan(jsonb),
  public.product_version_publish_apply(jsonb), public.product_version_archive_apply(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function
  public.product_catalog_review_fail(text, text),
  public.product_catalog_review_check_keys(jsonb, text[]), public.product_catalog_review_uuid(jsonb, text),
  public.product_catalog_review_note(jsonb), public.product_catalog_review_date(jsonb, text),
  public.product_catalog_require_reviewer(uuid), public.product_status_resolve(jsonb),
  public.product_status_plan(jsonb), public.product_status_apply(jsonb),
  public.product_version_publish_resolve(jsonb), public.product_version_publish_plan(jsonb),
  public.product_version_publish_apply(jsonb), public.product_version_archive_apply(jsonb)
  to service_role;
