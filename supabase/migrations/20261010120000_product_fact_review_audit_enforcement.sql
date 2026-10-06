-- Review decisions are always audited (#46).
--
-- service_role may UPDATE product_facts (the review functions run as the caller, SECURITY INVOKER), and
-- product_facts_guard (#31) only checks that a status change is a legal one. So a direct UPDATE through the Data
-- API could approve, reject or supersede a fact without writing product_fact_review_events. This migration ties the
-- two together in the database, in both directions, checked at commit:
--
--   1. product_facts → events. A review_status change, and the insert of a replacement fact (supersedes_fact_id),
--      needs exactly one matching product_fact_review_events row written in the same transaction:
--        needs_review → approved     'approve'            reviewer_id = reviewed_by
--        needs_review → rejected     'reject'             reviewer_id = reviewed_by
--        needs_review → superseded   'supersede'          reviewer_id = reviewed_by, related_fact_id = replacement
--        approved     → superseded   'supersede'          related_fact_id = replacement (the approver stays on the row)
--        insert with supersedes_fact_id  'create_replacement'  related_fact_id = the original
--   2. events → product_facts. A review event can only be written in the transaction that made the matching change:
--      the fact row was written in this transaction and is now in the state the event records.
--
-- "Same transaction" compares a row's xmin with the current transaction id. The Data API runs one request per
-- transaction, so a lone UPDATE (or a lone event INSERT) can never satisfy its counterpart: it is refused at commit.
-- The review functions write both in one call and pass unchanged. A change made inside a subtransaction (a savepoint or
-- a PL/pgSQL exception block) carries a subtransaction id and is refused too: this fails closed, and none of the review
-- functions use one. A superseded fact therefore always has a replacement; the note-only supersession that #31
-- allowed had no review function and no audit event, and is no longer possible.
--
-- Only triggers and their functions are created. No table, row, grant or existing function changes; the Product Facts
-- writer and the contractual confirmation (#34.2, source_authority only) never change review_status or write review
-- events, so they are unaffected.

create function public.product_facts_review_audit()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_xid bigint := pg_current_xact_id()::text::bigint % 4294967296;
  v_action text;
  v_reviewer uuid;
  v_related uuid;
  v_count integer;
begin
  if tg_op = 'INSERT' then
    v_action := 'create_replacement';
    v_related := new.supersedes_fact_id;
  else
    case new.review_status
      when 'approved' then
        v_action := 'approve';
        v_reviewer := new.reviewed_by;
      when 'rejected' then
        v_action := 'reject';
        v_reviewer := new.reviewed_by;
      when 'superseded' then
        v_action := 'supersede';
        select r.id into v_related from public.product_facts r where r.supersedes_fact_id = new.id;
        if old.review_status = 'needs_review' then
          v_reviewer := new.reviewed_by;
        end if;
      else
        raise exception 'product_facts: review_status cannot change to %', new.review_status using errcode = '23514';
    end case;
  end if;

  select count(*) into v_count
  from public.product_fact_review_events e
  where e.product_fact_id = new.id
    and e.action = v_action
    and e.xmin::text::bigint = v_xid
    and (v_reviewer is null or e.reviewer_id = v_reviewer)
    and e.related_fact_id is not distinct from v_related;
  if v_count <> 1 then
    raise exception 'product_facts: % of fact % needs exactly one matching ''%'' review event in the same transaction (found %); use the product_fact_review_* functions',
      case when tg_op = 'INSERT' then 'the replacement insert' else old.review_status || ' → ' || new.review_status end,
      new.id, v_action, v_count
      using errcode = '23514';
  end if;
  return null;
end;
$$;

create function public.product_fact_review_events_match_fact()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_xid bigint := pg_current_xact_id()::text::bigint % 4294967296;
  v_written bigint;
  v_status text;
  v_reviewed_by uuid;
  v_supersedes uuid;
  v_ok boolean;
begin
  select f.xmin::text::bigint, f.review_status, f.reviewed_by, f.supersedes_fact_id
    into v_written, v_status, v_reviewed_by, v_supersedes
  from public.product_facts f where f.id = new.product_fact_id;
  v_ok := v_written = v_xid and case new.action
    when 'approve' then v_status in ('approved', 'superseded') and v_reviewed_by = new.reviewer_id
    when 'reject' then v_status = 'rejected' and v_reviewed_by = new.reviewer_id
    when 'supersede' then v_status = 'superseded' and exists (
      select 1 from public.product_facts r where r.id = new.related_fact_id and r.supersedes_fact_id = new.product_fact_id)
    when 'create_replacement' then v_supersedes = new.related_fact_id
    else false
  end;
  if not coalesce(v_ok, false) then
    raise exception 'product_fact_review_events: ''%'' event for fact % does not match a review change made in the same transaction; use the product_fact_review_* functions',
      new.action, new.product_fact_id
      using errcode = '23514';
  end if;
  return null;
end;
$$;

-- Deferred to commit, so each review function may write the fact and its event in either order.
create constraint trigger product_facts_review_audit_status
  after update of review_status on public.product_facts
  deferrable initially deferred
  for each row when (old.review_status is distinct from new.review_status)
  execute function public.product_facts_review_audit();
create constraint trigger product_facts_review_audit_replacement
  after insert on public.product_facts
  deferrable initially deferred
  for each row when (new.supersedes_fact_id is not null)
  execute function public.product_facts_review_audit();
create constraint trigger product_fact_review_events_match_fact
  after insert on public.product_fact_review_events
  deferrable initially deferred
  for each row execute function public.product_fact_review_events_match_fact();

-- Trigger functions: nobody calls them directly (default privileges may have granted EXECUTE to the API roles).
revoke all on function public.product_facts_review_audit(), public.product_fact_review_events_match_fact()
  from public, anon, authenticated, service_role;
