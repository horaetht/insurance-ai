-- #76: one usable-source rule for readiness, both publish functions and the catalogue loader.
--
-- Before: product_fact_usability.basis = 'human_review' ignored the evidence documents, so a human-approved fact whose
-- only evidence document was retired still counted as usable for readiness (and so for publishing), while the loader
-- dropped it for having no checkable source. Machine records already lapse when a recorded document changes
-- (product_fact_machine_documents_current); a human approval had no such check.
--
-- Now a fact is usable only when it has a basis (valid human approval or valid machine verification), a usable source
-- and a gate result other than 'blocked'. The usable-source rule is the loader's citation rule (citationsOf in
-- web/server/productCatalog.ts): an evidence row with a page and text, on an active document of the same product, whose
-- https source URL is on the insurer's official domain (or a subdomain) and which has a SHA-256.

-- isOfficialUrl in web/src/domain/catalog.ts: https, no user info, host equal to the website's host without "www."
-- or a subdomain of it. Null (not official) when either URL cannot be read.
create function public.product_official_url(p_url text, p_website text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  with h as (
    select lower(substring(p_url from '^https://([^/:?#@\s]+)(?:[:/?#]|$)')) as url_host,
           regexp_replace(lower(substring(p_website from '^https://([^/:?#@\s]+)(?:[:/?#]|$)')), '^www\.', '') as official
  )
  select coalesce(url_host = official or right(url_host, char_length(official) + 1) = '.' || official, false) from h
$$;

create function public.product_fact_has_usable_source(p_fact_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.product_facts f
    join public.product_versions v on v.id = f.product_version_id
    join public.products p on p.id = v.product_id
    join public.insurers i on i.id = p.insurer_id
    join public.product_fact_evidence e on e.product_fact_id = f.id
    join public.product_documents d on d.id = e.product_document_id
    where f.id = p_fact_id
      and d.active
      and d.product_id = v.product_id
      and d.sha256 ~ '^[0-9a-f]{64}$'
      and e.page_number >= 1
      and btrim(e.evidence_text) <> ''
      and public.product_official_url(d.source_url, i.official_website))
$$;

-- Same columns in the same order, three appended: source_usable, gate_use (the gate as if decided: what the fact may
-- be used for once it has a basis) and usable (basis, usable source and a gate other than blocked).
create or replace view public.product_fact_usability with (security_invoker = true) as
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
    end as basis,
    public.product_fact_has_usable_source(f.id) as source_usable,
    public.product_fact_recommendation_gate('approved', t.recommendation_use, t.requires_human_review,
                                            t.requires_policy_confirmation, f.source_authority) as gate_use,
    ((f.review_status = 'approved' and w.product_fact_id is null) or coalesce(s.valid and s.result = 'verified', false))
      and public.product_fact_has_usable_source(f.id)
      and public.product_fact_recommendation_gate('approved', t.recommendation_use, t.requires_human_review,
                                                  t.requires_policy_confirmation, f.source_authority) <> 'blocked' as usable
  from public.product_facts f
  join public.product_fact_types t on t.fact_type = f.fact_type and t.category = f.category
  left join public.product_fact_approval_withdrawals w on w.product_fact_id = f.id
  left join public.product_fact_machine_status s on s.product_fact_id = f.id
  where f.review_status in ('needs_review', 'approved');

-- Readiness counts usable facts: an entry age the loader can use as a filter, hard conditions that are not usable for
-- any reason (no basis, no usable source, gate blocked) as open, and conflicts where either side is usable.
create or replace function public.product_version_readiness(p_product_version_id uuid)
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
  v_unsourced int;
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
  select count(*) filter (where u.fact_type = 'entry_age' and u.usable and u.gate_use = 'hard_filter_candidate'),
         count(*) filter (where not u.usable and not u.machine_refuted),
         count(*) filter (where u.machine_refuted),
         count(*) filter (where u.basis is not null and not u.source_usable)
    into v_entry_age, v_open, v_refuted, v_unsourced
    from public.product_fact_usability u
    where u.product_version_id = p_product_version_id and u.recommendation_use = 'hard_filter';
  select count(*) into v_conflicts
    from public.product_fact_relations r
    join public.product_fact_usability a on a.product_fact_id = r.source_fact_id
    join public.product_fact_usability b on b.product_fact_id = r.target_fact_id
    where r.relation_type = 'conflicts' and r.product_version_id = p_product_version_id
      and (a.usable or b.usable);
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
    'decided_without_usable_source', v_unsourced,
    'unresolved_conflicts', v_conflicts, 'product_check', case when v_check is null then 'missing' when not v_check.valid then 'stale' else v_check.result end,
    'blockers', to_jsonb(v_blockers), 'eligible', cardinality(v_blockers) = 0);
end;
$$;

revoke all on function public.product_official_url(text, text), public.product_fact_has_usable_source(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.product_official_url(text, text), public.product_fact_has_usable_source(uuid) to service_role;
