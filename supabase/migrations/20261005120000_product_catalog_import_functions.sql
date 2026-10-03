-- Product Catalog (#27): deterministic draft import, callable only by service_role.
--
-- product_catalog_plan_import(batch)  STABLE: reads only (PostgreSQL rejects writes in a STABLE function),
--                                     returns what an import would do and any blockers. Used for --dry-run.
-- product_catalog_apply_import(batch) re-plans inside the same transaction, refuses if anything is blocked,
--                                     then writes. One RPC call is one transaction: any error rolls back all.
--
-- Rules: insurer by slug, product by (insurer_id, slug), version by (product_id, version_label), document by
-- (product_id, source_url, sha256), source by (product_id, source_type, source_url). Existing rows are reused,
-- never duplicated. New products are 'draft', new versions 'needs_review'; nothing is published or approved,
-- an existing product's status is never changed. A different SHA-256 at an already imported source_url is a
-- blocker (the earlier document is never overwritten or deactivated automatically). Only the five catalog
-- tables are touched.
--
-- batch: {"schema_version": 1,
--         "insurer": {"slug", "name_en", "name_zh_hk", "official_website"},
--         "products": [{"slug", "name_en", "name_zh_hk", "category", "subcategory", "official_product_url",
--                       "version_label", "documents": [{"document_type", "title", "language", "source_url",
--                                                       "sha256"}]}]}

create function public.product_catalog_plan_import(p_batch jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_insurer jsonb := p_batch -> 'insurer';
  v_insurer_id uuid;
  v_product jsonb;
  v_document jsonb;
  v_existing public.products;
  v_active public.product_documents;
  v_field text;
  v_changes jsonb;
  v_slugs text[] := '{}';
  v_urls text[];
  v_url text;
  v_sha text;
  v_label text;
  v_blockers jsonb := '[]';
  v_products jsonb := '[]';
  v_versions jsonb := '[]';
  v_documents jsonb := '[]';
  v_sources jsonb := '[]';
  v_action text;
begin
  if p_batch ->> 'schema_version' is distinct from '1' then
    raise exception 'unsupported batch schema_version %', p_batch ->> 'schema_version';
  end if;
  if coalesce(v_insurer ->> 'slug', '') = '' or jsonb_typeof(p_batch -> 'products') is distinct from 'array' then
    raise exception 'batch needs insurer.slug and a products array';
  end if;

  select id into v_insurer_id from public.insurers where slug = v_insurer ->> 'slug';

  for v_product in select value from jsonb_array_elements(p_batch -> 'products') loop
    if coalesce(v_product ->> 'slug', '') = '' then
      v_blockers := v_blockers || jsonb_build_object('product', null, 'blocker', 'slug_missing');
      continue;
    end if;
    if v_product ->> 'slug' = any (v_slugs) then
      v_blockers := v_blockers || jsonb_build_object('product', v_product ->> 'slug', 'blocker', 'duplicate_product_in_batch');
      continue;
    end if;
    v_slugs := v_slugs || (v_product ->> 'slug');

    v_existing := null;
    if v_insurer_id is not null then
      select * into v_existing from public.products where insurer_id = v_insurer_id and slug = v_product ->> 'slug';
    end if;
    if v_existing.id is null then
      v_action := 'create';
      v_changes := null;
    else
      v_changes := '{}';
      foreach v_field in array array['name_en', 'name_zh_hk', 'category', 'subcategory', 'official_product_url'] loop
        if (to_jsonb(v_existing) -> v_field) is distinct from coalesce(v_product -> v_field, 'null'::jsonb) then
          v_changes := v_changes || jsonb_build_object(v_field, jsonb_build_array(to_jsonb(v_existing) -> v_field, v_product -> v_field));
        end if;
      end loop;
      v_action := case when v_changes = '{}' then 'unchanged' else 'update' end;
    end if;
    v_products := v_products || jsonb_build_object('slug', v_product ->> 'slug', 'action', v_action,
      'existing_status', v_existing.status, 'changes', v_changes);

    v_label := nullif(v_product ->> 'version_label', '');
    v_versions := v_versions || jsonb_build_object('product', v_product ->> 'slug', 'version_label', v_label,
      'action', case
        when v_label is null then 'unresolved'
        when v_existing.id is not null and exists (
          select 1 from public.product_versions where product_id = v_existing.id and version_label = v_label) then 'exists'
        else 'create' end);

    if v_product ->> 'official_product_url' is not null then
      v_sources := v_sources || jsonb_build_object('product', v_product ->> 'slug', 'source_type', 'official_webpage',
        'source_url', v_product ->> 'official_product_url', 'action', case
          when v_existing.id is not null and exists (
            select 1 from public.product_sources where product_id = v_existing.id and source_type = 'official_webpage'
              and source_url = v_product ->> 'official_product_url') then 'exists'
          else 'create' end);
    end if;

    v_urls := '{}';
    for v_document in select value from jsonb_array_elements(coalesce(v_product -> 'documents', '[]'::jsonb)) loop
      v_url := v_document ->> 'source_url';
      v_sha := v_document ->> 'sha256';
      if v_url is null or v_url !~ '^https://' then
        v_blockers := v_blockers || jsonb_build_object('product', v_product ->> 'slug', 'blocker', 'source_url_missing_or_not_https');
        continue;
      end if;
      if v_sha is null or v_sha !~ '^[0-9a-f]{64}$' then
        v_blockers := v_blockers || jsonb_build_object('product', v_product ->> 'slug', 'source_url', v_url, 'blocker', 'sha256_missing');
        continue;
      end if;
      if v_url = any (v_urls) then
        v_blockers := v_blockers || jsonb_build_object('product', v_product ->> 'slug', 'source_url', v_url, 'blocker', 'duplicate_document_in_batch');
        continue;
      end if;
      v_urls := v_urls || v_url;

      v_active := null;
      if v_existing.id is not null then
        select * into v_active from public.product_documents where product_id = v_existing.id and source_url = v_url and active;
      end if;
      if v_active.id is not null and v_active.sha256 is distinct from v_sha then
        v_blockers := v_blockers || jsonb_build_object('product', v_product ->> 'slug', 'source_url', v_url,
          'blocker', 'source_url_content_changed', 'existing_sha256', v_active.sha256, 'new_sha256', v_sha);
        v_action := 'blocked';
      elsif v_active.id is not null or (v_existing.id is not null and exists (
          select 1 from public.product_documents where product_id = v_existing.id and source_url = v_url and sha256 = v_sha)) then
        v_action := 'exists';
      else
        v_action := 'create';
      end if;
      v_documents := v_documents || jsonb_build_object('product', v_product ->> 'slug', 'source_url', v_url,
        'sha256', v_sha, 'document_type', v_document ->> 'document_type', 'action', v_action);

      v_sources := v_sources || jsonb_build_object('product', v_product ->> 'slug', 'source_type', 'official_pdf',
        'source_url', v_url, 'action', case
          when v_existing.id is not null and exists (
            select 1 from public.product_sources where product_id = v_existing.id and source_type = 'official_pdf'
              and source_url = v_url) then 'exists'
          else 'create' end);
    end loop;
  end loop;

  return jsonb_build_object(
    'insurer', jsonb_build_object('slug', v_insurer ->> 'slug', 'action', case when v_insurer_id is null then 'create' else 'exists' end),
    'products', v_products, 'versions', v_versions, 'documents', v_documents, 'sources', v_sources,
    'blockers', v_blockers);
end;
$$;

create function public.product_catalog_apply_import(p_batch jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_plan jsonb;
  v_insurer jsonb := p_batch -> 'insurer';
  v_insurer_id uuid;
  v_product jsonb;
  v_document jsonb;
  v_product_id uuid;
  v_version_id uuid;
  v_label text;
begin
  -- One import at a time, so the plan cannot go stale between planning and writing.
  perform pg_advisory_xact_lock(hashtext('public.product_catalog_import'));
  v_plan := public.product_catalog_plan_import(p_batch);
  if jsonb_array_length(v_plan -> 'blockers') > 0 then
    raise exception using errcode = 'P0001', message = 'product catalog import blocked',
      detail = (v_plan -> 'blockers')::text;
  end if;

  insert into public.insurers (slug, name_en, name_zh_hk, official_website)
  values (v_insurer ->> 'slug', v_insurer ->> 'name_en', v_insurer ->> 'name_zh_hk', v_insurer ->> 'official_website')
  on conflict (slug) do nothing;
  select id into v_insurer_id from public.insurers where slug = v_insurer ->> 'slug';

  for v_product in select value from jsonb_array_elements(p_batch -> 'products') loop
    -- status only on insert: never publish, never change a status a reviewer has set.
    insert into public.products (insurer_id, slug, name_en, name_zh_hk, category, subcategory, official_product_url,
                                 status, first_seen_at, last_seen_at)
    values (v_insurer_id, v_product ->> 'slug', v_product ->> 'name_en', v_product ->> 'name_zh_hk',
            v_product ->> 'category', v_product ->> 'subcategory', v_product ->> 'official_product_url',
            'draft', now(), now())
    on conflict (insurer_id, slug) do update set
      name_en = excluded.name_en, name_zh_hk = excluded.name_zh_hk, category = excluded.category,
      subcategory = excluded.subcategory, official_product_url = excluded.official_product_url,
      last_seen_at = excluded.last_seen_at
    returning id into v_product_id;

    v_version_id := null;
    v_label := nullif(v_product ->> 'version_label', '');
    if v_label is not null then
      insert into public.product_versions (product_id, version_label, status)
      values (v_product_id, v_label, 'needs_review')
      on conflict (product_id, version_label) do nothing;
      select id into v_version_id from public.product_versions where product_id = v_product_id and version_label = v_label;
    end if;

    if v_product ->> 'official_product_url' is not null then
      insert into public.product_sources (product_id, source_type, source_url, status, last_checked_at)
      values (v_product_id, 'official_webpage', v_product ->> 'official_product_url', 'active', now())
      on conflict (product_id, source_type, source_url) do nothing;
    end if;

    for v_document in select value from jsonb_array_elements(coalesce(v_product -> 'documents', '[]'::jsonb)) loop
      if not exists (select 1 from public.product_documents where product_id = v_product_id
                       and source_url = v_document ->> 'source_url' and sha256 = v_document ->> 'sha256') then
        insert into public.product_documents (product_id, product_version_id, document_type, title, language,
                                              source_url, sha256, active, last_checked_at)
        values (v_product_id, v_version_id, v_document ->> 'document_type', v_document ->> 'title',
                v_document ->> 'language', v_document ->> 'source_url', v_document ->> 'sha256', true, now());
      end if;
      insert into public.product_sources (product_id, source_type, source_url, content_hash, status, last_checked_at)
      values (v_product_id, 'official_pdf', v_document ->> 'source_url', v_document ->> 'sha256', 'active', now())
      on conflict (product_id, source_type, source_url) do nothing;
    end loop;
  end loop;

  return v_plan || jsonb_build_object('applied', true);
end;
$$;

-- PostgreSQL grants EXECUTE to PUBLIC, and Supabase defaults may grant it to the API roles: server only.
revoke all on function public.product_catalog_plan_import(jsonb), public.product_catalog_apply_import(jsonb)
  from public, anon, authenticated;
grant execute on function public.product_catalog_plan_import(jsonb), public.product_catalog_apply_import(jsonb)
  to service_role;
