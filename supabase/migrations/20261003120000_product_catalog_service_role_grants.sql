-- Product Catalog (#26): grant the server-side role explicitly instead of relying on project defaults.
--
-- 20261002120000 relied on Supabase's default privileges for service_role. A project created without
-- "automatically expose new tables" has no such defaults, so the same migration left service_role with
-- no access there while it worked elsewhere: development and production could behave differently.
-- These grants make access identical in every project. Browser roles (anon, authenticated) stay revoked;
-- TRUNCATE is not granted. service_role bypasses RLS and is for trusted server code only.

grant select, insert, update, delete on table
  public.insurers, public.products, public.product_versions, public.product_documents, public.product_sources
  to service_role;
