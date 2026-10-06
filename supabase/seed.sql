-- Development-only seed. `supabase db reset` runs this against a local database; `supabase db push`
-- does not. Do not run it against the production project. Idempotent.
insert into public.insurers (slug, name_en, name_zh_hk, official_website)
values ('manulife-hk', 'Manulife Hong Kong', '宏利香港', 'https://www.manulife.com.hk')
on conflict (slug) do nothing;
