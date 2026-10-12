-- Read-only check for #85 (brochure features of Manulife Bright Care PRO and ManuTerm). Writes nothing.
--
--   npx supabase@2.117.0 db query --linked -f scripts/product_ingestion/verify/feature_readonly_check.sql
--
-- Run it yourself with your own authorised CLI login (the project linked to insurance-ai-dev). It compares the
-- database with the local staged records the dry run used: which fact ids exist, their content and status, their
-- latest machine verification, the documents' SHA-256 and the published versions. The four draft ids are expected NOT
-- to exist yet.

begin transaction read only;

-- 1. Versions and documents: the dry run assumed these labels and SHA-256 values.
select p.slug, v.version_label, v.status as version_status, v.publish_basis, d.source_url, d.sha256, d.active
from public.products p
join public.product_versions v on v.product_id = p.id
join public.product_documents d on d.product_id = p.id
where p.slug in ('manulife-bright-care-pro', 'manuterm')
order by p.slug, v.version_label, d.source_url;
-- expected: MKTPP170C (07/2026) published, sha256 20191a9d8205ad3b6a7ddd3475675c0bd0f014b37348de9d0f73f061b977bf80
--           MKTPP41C (02/2026) published,  sha256 5301917031946f223942ff62ca2b2aff10bdc284b8a62ce456171086c3a24a0d

-- 2. Every fact the dry run judged (existing ids) and the four drafts (expected absent).
with ids(id, note) as (values
  ('eb9fa304-d070-5bf7-b6ee-9e554366b647', 'BCP covered_condition_count total'),
  ('0c6d650b-57d3-5b82-a576-2d38473c1efb', 'BCP covered_condition_count major'),
  ('257f0ddc-4716-5539-be0c-688467a28dd7', 'BCP covered_condition_count early'),
  ('2c168d93-3c6b-5a41-8ac6-f59c91bdffb1', 'BCP covered_condition_count juvenile'),
  ('39eb6a32-b2de-54a0-9a51-a6be06604ead', 'BCP claim_benefit juvenile eligibility (policy confirmation)'),
  ('1d0cc32f-0acd-54cb-851b-f6d0a4ec8c30', 'BCP premium_waiver after major CI claim'),
  ('aaaa2d82-d834-5133-88b1-19803c24fd8c', 'BCP death_benefit (policy confirmation)'),
  ('4ec9b330-00a6-5238-b896-d45e37f35ce9', 'BCP premium_guarantee level'),
  ('e0a2ee46-a106-531d-8458-65a749669c9e', 'BCP inflation_protection_option benefit'),
  ('f32e0f9d-536f-5a25-a4ad-37f3ed03dee4', 'BCP inflation_protection_option eligibility'),
  ('a2fdfe17-6753-50c4-a21b-2e5d72e59349', 'BCP termination_conditions inflation (policy confirmation)'),
  ('aadd9d1e-7c7e-5145-a441-3778d539c98f', 'BCP non_guaranteed_bonus'),
  ('0477fe14-6554-5462-aa86-60d3100196ae', 'BCP early_surrender_risk'),
  ('c6f47ff6-a7a2-5c57-816b-35fed00c1a41', 'BCP product_nature'),
  ('0617770d-52b3-5730-9456-2eac009ba3f3', 'BCP guaranteed_cash_value'),
  ('0b223036-885c-5e3b-b68c-9436cbff66a2', 'MT conversion_options'),
  ('00987fe9-197c-55e4-a351-5dd30d01e3f7', 'MT level_premium_period'),
  ('112195ea-f9a4-517b-8122-672ec33bea0b', 'MT premium_guarantee period'),
  ('bf62df4e-3ac7-5e37-9420-fee22d10297d', 'MT premium_adjustment'),
  ('8cfe1776-59e5-5a7a-a82b-2c9fb84789fd', 'MT guaranteed_cash_value none'),
  ('7d3624d8-60e8-5f79-9e8c-49f6ad3de992', 'MT product_nature'),
  ('67a45560-04e0-54ab-a6a1-b0e315e1c762', 'DRAFT BCP premium_guarantee exception (expected absent)'),
  ('40837ff1-eb66-5e38-a29e-92ba3ac75b7f', 'DRAFT BCP inflation_protection_option terms (expected absent)'),
  ('47306f82-e8f6-5194-b785-b30d27940186', 'DRAFT MT conversion_options terms (expected absent)'),
  ('ce8c9957-8263-5509-ba4e-336ca2ac0a2d', 'DRAFT MT premium_adjustment basis (expected absent)')
)
select i.note, i.id, f.id is not null as exists_in_db, v.version_label, f.fact_type, f.fact_aspect, f.conditions_jsonb, f.value_jsonb,
       f.review_status, u.basis, u.gate_use, u.source_usable, u.usable,
       s.result as latest_machine_result, s.policy_version, s.verifier_version, s.valid as machine_record_valid,
       (select json_agg(json_build_object('page', e.page_number, 'document_sha256', d.sha256, 'active', d.active) order by e.page_number)
          from public.product_fact_evidence e join public.product_documents d on d.id = e.product_document_id
         where e.product_fact_id = f.id) as evidence
from ids i
left join public.product_facts f on f.id = i.id::uuid
left join public.product_versions v on v.id = f.product_version_id
left join public.product_fact_usability u on u.product_fact_id = f.id
left join public.product_fact_machine_status s on s.product_fact_id = f.id
order by i.note;

rollback;
