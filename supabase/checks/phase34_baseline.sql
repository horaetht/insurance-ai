-- Phase 34 Development baseline (read-only). Each value is sha256 over the table's full rows as canonical jsonb text
-- (to_jsonb(row)::text), joined by newlines in a fixed order. Run with:
--   supabase db query --linked -f supabase/checks/phase34_baseline.sql
-- The expected values are recorded in docs/PHASE_34_REPORT.md. Any write to these tables changes them.
with t(name, rows, digest) as (
  select 'insurers', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.id), ''), 'UTF8')), 'hex') from public.insurers x
  union all select 'products', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.id), ''), 'UTF8')), 'hex') from public.products x
  union all select 'product_versions', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.id), ''), 'UTF8')), 'hex') from public.product_versions x
  union all select 'product_documents', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.id), ''), 'UTF8')), 'hex') from public.product_documents x
  union all select 'product_sources', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.id), ''), 'UTF8')), 'hex') from public.product_sources x
  union all select 'product_fact_types', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.fact_type, x.category), ''), 'UTF8')), 'hex') from public.product_fact_types x
  union all select 'product_condition_keys', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.condition_key), ''), 'UTF8')), 'hex') from public.product_condition_keys x
  union all select 'product_facts', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.id), ''), 'UTF8')), 'hex') from public.product_facts x
  union all select 'product_fact_evidence', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.id), ''), 'UTF8')), 'hex') from public.product_fact_evidence x
  union all select 'product_fact_review_events', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.seq), ''), 'UTF8')), 'hex') from public.product_fact_review_events x
  union all select 'product_fact_authority_events', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.seq), ''), 'UTF8')), 'hex') from public.product_fact_authority_events x
  union all select 'product_fact_relations', count(*), encode(sha256(convert_to(coalesce(string_agg(to_jsonb(x)::text, E'\n' order by x.id), ''), 'UTF8')), 'hex') from public.product_fact_relations x
)
select name, rows, digest from t;
