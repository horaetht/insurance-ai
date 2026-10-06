-- Product Catalog (#26): TRUNCATE is explicitly revoked from service_role because Supabase project
-- defaults may grant it automatically (found on insurance-ai-dev after 20261003120000). TRUNCATE skips
-- row-level checks and triggers; the server role needs only SELECT / INSERT / UPDATE / DELETE, which
-- stay granted. anon / authenticated are unchanged (already revoked in 20261002120000).

revoke truncate on table
  public.insurers,
  public.products,
  public.product_versions,
  public.product_documents,
  public.product_sources
from service_role;
