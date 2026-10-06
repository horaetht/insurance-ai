-- Product Catalog, Phase 1 (#24): insurers → products → product_versions / product_documents / product_sources.
--
-- Shared reference data, not owned by any user: there is no user_id and no foreign key into auth.*.
-- Targets Supabase Postgres (uses gen_random_uuid() and the anon / authenticated roles). It only creates
-- objects: nothing is dropped, truncated, or altered outside these five tables and one trigger function.
--
-- Access: RLS is enabled on every table with no policies, and anon / authenticated have no table
-- privileges, so the browser cannot read or write the catalog. Only server-side code using the
-- service_role key (which bypasses RLS and must never reach the browser) can. A later migration adds
-- read policies once login and roles exist (docs/PRODUCT_CATALOG.md).

create function public.product_catalog_set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------------------------------
create table public.insurers (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name_en text not null,
  name_zh_hk text,
  official_website text check (official_website ~ '^https://'),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.insurers is 'Insurer master data. Shared Product Catalog reference data.';

-- ---------------------------------------------------------------------------------------------------
create table public.products (
  id uuid primary key default gen_random_uuid(),
  insurer_id uuid not null references public.insurers (id) on delete restrict,
  external_product_code text,
  -- Our stable identifier; never derived from a page title alone (titles change).
  slug text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name_en text,
  name_zh_hk text,
  category text,
  subcategory text,
  official_product_url text check (official_product_url ~ '^https://'),
  status text not null default 'draft'
    check (status in ('draft', 'active', 'possibly_discontinued', 'discontinued')),
  first_seen_at timestamptz,
  last_seen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (insurer_id, slug),
  unique (insurer_id, external_product_code)
);

comment on table public.products is
  'Product identity only. Coverage facts belong to reviewed product_versions, never to website copy.';

create index products_status_idx on public.products (status);

-- ---------------------------------------------------------------------------------------------------
create table public.product_versions (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  version_label text,
  effective_from date,
  effective_to date,
  status text not null default 'draft'
    check (status in ('draft', 'needs_review', 'published', 'archived')),
  -- Reviewer identities. No FK yet: the repo has no auth / profiles design to point at (see docs).
  created_by uuid,
  approved_by uuid,
  created_at timestamptz not null default now(),
  approved_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (product_id, version_label),
  -- Target of product_documents' (product_version_id, product_id) FK.
  unique (id, product_id),
  check (effective_to is null or effective_from is null or effective_to >= effective_from),
  check ((approved_by is null) = (approved_at is null)),
  -- Human review is the publish gate: a version cannot be published without a recorded approval.
  check (status <> 'published' or approved_by is not null)
);

comment on table public.product_versions is
  'Version history. Add a new row per version; do not overwrite a published version.';

create index product_versions_product_id_idx on public.product_versions (product_id);
create index product_versions_status_idx on public.product_versions (status);

-- ---------------------------------------------------------------------------------------------------
create table public.product_documents (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  product_version_id uuid,
  document_type text not null default 'other'
    check (document_type in (
      'product_brochure', 'policy_provisions', 'premium_table', 'supplementary_leaflet',
      'hospital_list', 'service_terms', 'regulatory_document', 'other'
    )),
  title text,
  language text check (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  source_url text not null check (source_url ~ '^https://'),
  -- Object path inside the (not yet created) product-documents Storage bucket.
  storage_path text,
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  published_date date,
  active boolean not null default true,
  first_seen_at timestamptz not null default now(),
  last_checked_at timestamptz,
  last_changed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- A document attached to a version must belong to that version's product.
  foreign key (product_version_id, product_id)
    references public.product_versions (id, product_id) on delete restrict
);

comment on table public.product_documents is
  'Official documents. A changed file at the same URL is a new row (new sha256); the old row is set inactive.';

create index product_documents_product_id_idx on public.product_documents (product_id);
create index product_documents_product_version_id_idx on public.product_documents (product_version_id);
create index product_documents_sha256_idx on public.product_documents (sha256);
create unique index product_documents_active_url_key
  on public.product_documents (product_id, source_url) where active;

-- ---------------------------------------------------------------------------------------------------
create table public.product_sources (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  source_type text not null
    check (source_type in ('official_webpage', 'official_pdf', 'manual', 'csv', 'api')),
  source_url text not null,
  content_hash text,
  last_checked_at timestamptz,
  last_changed_at timestamptz,
  status text not null default 'active' check (status in ('active', 'changed', 'missing', 'error')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (product_id, source_type, source_url),
  check (source_type not in ('official_webpage', 'official_pdf') or source_url ~ '^https://')
);

comment on table public.product_sources is 'Where a product was discovered and when that source was last checked.';

create index product_sources_status_idx on public.product_sources (status);

-- ---------------------------------------------------------------------------------------------------
create trigger insurers_set_updated_at before update on public.insurers
  for each row execute function public.product_catalog_set_updated_at();
create trigger products_set_updated_at before update on public.products
  for each row execute function public.product_catalog_set_updated_at();
create trigger product_versions_set_updated_at before update on public.product_versions
  for each row execute function public.product_catalog_set_updated_at();
create trigger product_documents_set_updated_at before update on public.product_documents
  for each row execute function public.product_catalog_set_updated_at();
create trigger product_sources_set_updated_at before update on public.product_sources
  for each row execute function public.product_catalog_set_updated_at();

alter table public.insurers enable row level security;
alter table public.products enable row level security;
alter table public.product_versions enable row level security;
alter table public.product_documents enable row level security;
alter table public.product_sources enable row level security;

-- Supabase grants anon / authenticated full table privileges by default. RLS already hides every row,
-- but TRUNCATE is not subject to RLS, so remove the grants outright.
revoke all on table
  public.insurers, public.products, public.product_versions, public.product_documents, public.product_sources
  from anon, authenticated;
