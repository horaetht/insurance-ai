-- Agent profiles (#49): the database foundation for internal agent accounts.
--
-- public.agent_profiles is the ONLY authorization source of truth for role (agent / manager / admin) and status
-- (active / disabled). auth.users.user_metadata, auth.users.app_metadata and JWT role claims are never used for an
-- authorization decision. One profile per Supabase Auth user; the email stays in auth.users and is not copied here.
-- No customer data lives in either table.
--
-- Nothing here is reachable from the browser: RLS is enabled with no policies, anon / authenticated have no table or
-- function privileges, and every mutation goes through a service_role-only function (SECURITY INVOKER, empty
-- search_path), like the Product Facts review functions (#33):
--
--   agent_profile_bootstrap_admin({user_id, display_name, reason?})                     first admin, only while empty
--   agent_profile_create({actor_id, user_id, display_name, role, reason?})              new profile, status active
--   agent_profile_set_role({actor_id, user_id, role, reason?})
--   agent_profile_set_status({actor_id, user_id, status, reason?})                      reason required to disable
--   agent_profile_set_display_name({actor_id, user_id, display_name, reason?})
--
-- Each returns {profile, event_seq}. Refusals are P0001 'agent_profile:<code>':
--   invalid_request, actor_not_authorized, already_bootstrapped, profile_exists, not_found, invalid_state,
--   no_change, self_change, last_admin, reason_required.
-- A user_id with no auth.users row fails with the foreign key error (23503); the server layer reports it.
--
-- Rules, enforced by the database (triggers and constraints), not only by the functions:
--   * the actor of every change is an active admin, both when the event is written and at commit; only the bootstrap
--     'created' event has no actor
--   * bootstrap: a profile with created_by NULL can only be inserted while agent_profiles is empty, must be an active
--     admin, and at most one such row can ever exist (unique index). Profiles are never deleted or truncated, so once
--     the first profile exists bootstrap fails permanently
--   * the last active admin cannot be disabled or demoted; an admin cannot change their own role or status
--   * a disabled profile's role cannot change (enable it first); its display name can
--   * disabling records disabled_at (transaction time) and disabled_by (the actor); enabling clears both. Who
--     disabled whom, and when, stays in agent_profile_events
--   * user_id, created_at and created_by never change; every user / profile foreign key is ON DELETE RESTRICT, so an
--     auth.users row with a profile cannot be hard-deleted
--
-- Audit consistency (same idea as #46), checked at commit by deferred constraint triggers, in both directions. Each
-- profile's events form a complete chain from its creation, per field:
--   role          'created'.new_value, then each 'role_changed' old_value → new_value
--   status        'active' at creation (enforced), then each 'disabled' / 'enabled' old_value → new_value
--   display_name  'created'.initial_display_name, then each 'display_name_changed' old_value → new_value
--   1. agent_profiles → events. Inserting a profile needs exactly one 'created' event carrying its role, display
--      name and creator, and each change of role, status or display_name needs exactly one event with the same old
--      and new value, written in the same transaction (for 'created' and 'disabled' also the same actor).
--   2. events → agent_profiles. An event must continue the chain: its old_value is the value recorded by the
--      previous event of the same field, the profile row was written in this transaction, and the profile now holds
--      the event's new_value. The previous event is committed history unless the same transaction wrote it, so an
--      event can only record a change this transaction really made; an extra, duplicated or invented event fails.
--      Its actor must still be an active admin at commit.
-- "Same transaction" compares a row's xmin with the current transaction id. A lone UPDATE or a lone event INSERT
-- through the Data API (one request, one transaction) is refused at commit. A change inside a subtransaction (a
-- savepoint or a PL/pgSQL exception block) is refused too: this fails closed, and none of the functions use one.
-- Changing the same field twice in one transaction is refused as well (its first event no longer matches the
-- profile); the functions make one change per call.
--
-- Event order: seq is assigned by the database, under the advisory lock below, from agent_profile_events_seq_seq; an
-- INSERT that supplies seq is refused. The lock is held until commit, so seq order is commit order and "the previous
-- event" is well defined.
--
-- Concurrency: every profile change and every event insert takes one transaction-level advisory lock first, so
-- bootstrap and last-admin checks cannot race under READ COMMITTED (the Data API default): after waiting for the
-- lock they see the other transaction's committed change. The last-admin check also locks the other active admins
-- FOR UPDATE, and the commit-time actor check locks the actor FOR SHARE: under REPEATABLE READ or SERIALIZABLE, a
-- concurrent change to those rows raises a serialization failure (40001) instead of passing on a stale snapshot.
-- Bootstrap is also protected by the unique index at any isolation level.

create table public.agent_profiles (
  user_id uuid primary key references auth.users (id) on delete restrict,
  display_name text not null check (
    display_name = btrim(display_name) and char_length(display_name) between 1 and 100 and display_name !~ '[[:cntrl:]]'
  ),
  role text not null default 'agent' check (role in ('agent', 'manager', 'admin')),
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_at timestamptz not null default now(),
  -- NULL only for the bootstrap admin.
  created_by uuid references public.agent_profiles (user_id) on delete restrict,
  updated_at timestamptz not null default now(),
  disabled_at timestamptz,
  disabled_by uuid references public.agent_profiles (user_id) on delete restrict,
  check ((status = 'disabled') = (disabled_at is not null)),
  check ((disabled_at is null) = (disabled_by is null)),
  check (created_by is distinct from user_id),
  check (disabled_by is distinct from user_id),
  check (updated_at >= created_at)
);

comment on table public.agent_profiles is
  'One row per agent account (one Supabase Auth user). The only source of truth for role and status. Never deleted: disable instead.';

-- At most one bootstrap profile, ever.
create unique index agent_profiles_single_bootstrap on public.agent_profiles ((created_by is null)) where created_by is null;
create index agent_profiles_created_by_idx on public.agent_profiles (created_by);
create index agent_profiles_disabled_by_idx on public.agent_profiles (disabled_by);

-- Assigned by agent_profile_events_guard only (never by the caller), so seq order is commit order.
create sequence public.agent_profile_events_seq_seq as bigint;

create table public.agent_profile_events (
  id uuid primary key default gen_random_uuid(),
  -- Write order (= commit order). Events of one transaction share created_at, so order by seq, never by id.
  seq bigint not null unique,
  user_id uuid not null references public.agent_profiles (user_id) on delete restrict,
  action text not null check (action in ('created', 'role_changed', 'disabled', 'enabled', 'display_name_changed')),
  -- NULL only for the bootstrap admin's 'created' event.
  actor_id uuid references public.agent_profiles (user_id) on delete restrict,
  old_value text,
  new_value text,
  -- 'created' only: the display name the profile was created with (its role is new_value; its status is 'active').
  initial_display_name text check (
    initial_display_name is null or (initial_display_name = btrim(initial_display_name)
      and char_length(initial_display_name) between 1 and 100 and initial_display_name !~ '[[:cntrl:]]')
  ),
  reason text check (reason is null or (reason = btrim(reason) and char_length(reason) between 1 and 500)),
  created_at timestamptz not null default now(),
  check (actor_id is not null or action = 'created'),
  check ((action = 'created') = (initial_display_name is not null)),
  check (coalesce(case action
    when 'created' then old_value is null and new_value in ('agent', 'manager', 'admin')
    when 'role_changed' then old_value in ('agent', 'manager', 'admin') and new_value in ('agent', 'manager', 'admin')
      and old_value <> new_value
    when 'disabled' then old_value = 'active' and new_value = 'disabled'
    when 'enabled' then old_value = 'disabled' and new_value = 'active'
    when 'display_name_changed' then old_value is not null and new_value is not null and old_value <> new_value
  end, false)),
  check (action <> 'disabled' or reason is not null),
  -- Nobody changes their own role or status.
  check (action not in ('role_changed', 'disabled', 'enabled') or actor_id <> user_id)
);

comment on table public.agent_profile_events is
  'Append-only audit log of agent_profiles changes. Rows are never updated or deleted.';

alter sequence public.agent_profile_events_seq_seq owned by public.agent_profile_events.seq;

create unique index agent_profile_events_one_created on public.agent_profile_events (user_id) where action = 'created';
create index agent_profile_events_user_idx on public.agent_profile_events (user_id, seq);
create index agent_profile_events_actor_idx on public.agent_profile_events (actor_id);

-- ---------------------------------------------------------------------------------------------------
-- Integrity triggers.

-- One lock for every profile change (functions and direct writes alike).
create function public.agent_profile_serialize()
returns void
language sql
volatile
set search_path = ''
as $$
  select pg_advisory_xact_lock(hashtextextended('public.agent_profiles', 0));
$$;

create function public.agent_profiles_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_others integer;
begin
  if tg_op = 'DELETE' then
    raise exception 'agent_profiles: profiles are never deleted; disable the profile instead' using errcode = '23514';
  end if;
  perform public.agent_profile_serialize();

  if tg_op = 'INSERT' then
    if new.status <> 'active' or new.disabled_at is not null or new.disabled_by is not null then
      raise exception 'agent_profiles: a new profile starts active' using errcode = '23514';
    end if;
    if new.created_by is null then
      if new.role <> 'admin' then
        raise exception 'agent_profiles: the bootstrap profile must be an admin' using errcode = '23514';
      end if;
      if exists (select 1 from public.agent_profiles) then
        raise exception 'agent_profiles: bootstrap is only possible while there are no profiles' using errcode = '23514';
      end if;
    elsif not exists (
      select 1 from public.agent_profiles a where a.user_id = new.created_by and a.role = 'admin' and a.status = 'active'
    ) then
      raise exception 'agent_profiles: created_by must be an active admin' using errcode = '23514';
    end if;
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  if new.user_id <> old.user_id or new.created_at <> old.created_at or new.created_by is distinct from old.created_by then
    raise exception 'agent_profiles: user_id, created_at and created_by never change' using errcode = '23514';
  end if;
  if new.role <> old.role and (old.status <> 'active' or new.status <> 'active') then
    raise exception 'agent_profiles: the role of a disabled profile cannot change; enable it first' using errcode = '23514';
  end if;
  if new.status = old.status then
    if (new.disabled_at, new.disabled_by) is distinct from (old.disabled_at, old.disabled_by) then
      raise exception 'agent_profiles: disabled_at and disabled_by change only with status' using errcode = '23514';
    end if;
  elsif new.status = 'disabled' then
    if not exists (
      select 1 from public.agent_profiles a where a.user_id = new.disabled_by and a.role = 'admin' and a.status = 'active'
    ) then
      raise exception 'agent_profiles: disabled_by must be an active admin' using errcode = '23514';
    end if;
    new.disabled_at := now();
  else
    new.disabled_at := null;
    new.disabled_by := null;
  end if;
  if old.role = 'admin' and old.status = 'active' and (new.role <> 'admin' or new.status <> 'active') then
    -- Lock the other active admins (in key order) before counting them. READ COMMITTED: waits for a concurrent
    -- change to them and re-checks the row. REPEATABLE READ / SERIALIZABLE: a concurrent committed change raises a
    -- serialization failure, so two transactions can never each remove "the other" admin.
    select count(*) into v_others from (
      select a.user_id from public.agent_profiles a
      where a.user_id <> old.user_id and a.role = 'admin' and a.status = 'active'
      order by a.user_id
      for update
    ) others;
    if v_others = 0 then
      raise exception 'agent_profiles: the last active admin cannot be disabled or demoted' using errcode = '23514';
    end if;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create function public.agent_profile_events_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op <> 'INSERT' then
    raise exception 'agent_profile_events is append-only' using errcode = '23514';
  end if;
  if new.seq is not null then
    raise exception 'agent_profile_events: seq is assigned by the database' using errcode = '23514';
  end if;
  -- Same lock as profile changes, held to commit: events are numbered in commit order.
  perform public.agent_profile_serialize();
  new.seq := nextval('public.agent_profile_events_seq_seq');
  if new.actor_id is null then
    if new.action <> 'created' or not exists (
      select 1 from public.agent_profiles p where p.user_id = new.user_id and p.created_by is null
    ) then
      raise exception 'agent_profile_events: only the bootstrap ''created'' event has no actor' using errcode = '23514';
    end if;
  elsif not exists (
    select 1 from public.agent_profiles a where a.user_id = new.actor_id and a.role = 'admin' and a.status = 'active'
  ) then
    raise exception 'agent_profile_events: the actor must be an active admin' using errcode = '23514';
  end if;
  new.created_at := now();
  return new;
end;
$$;

create function public.agent_profiles_no_truncate()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception '% is never truncated', tg_table_name using errcode = '23514';
end;
$$;

-- Direction 1: a profile insert or change needs its event(s) in the same transaction.
create function public.agent_profiles_audit()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_xid bigint := pg_current_xact_id()::text::bigint % 4294967296;
  v_required jsonb := '[]'::jsonb;
  v_item jsonb;
  v_count integer;
begin
  if tg_op = 'INSERT' then
    v_required := jsonb_build_array(jsonb_build_object(
      'action', 'created', 'old', null, 'new', new.role, 'check_actor', true, 'actor', new.created_by,
      'initial', new.display_name));
  else
    if new.role <> old.role then
      v_required := v_required || jsonb_build_object('action', 'role_changed', 'old', old.role, 'new', new.role, 'check_actor', false);
    end if;
    if new.status <> old.status then
      v_required := v_required || jsonb_build_object(
        'action', case new.status when 'disabled' then 'disabled' else 'enabled' end, 'old', old.status, 'new', new.status,
        'check_actor', new.status = 'disabled', 'actor', new.disabled_by);
    end if;
    if new.display_name <> old.display_name then
      v_required := v_required || jsonb_build_object(
        'action', 'display_name_changed', 'old', old.display_name, 'new', new.display_name, 'check_actor', false);
    end if;
  end if;

  for v_item in select value from jsonb_array_elements(v_required) loop
    select count(*) into v_count
    from public.agent_profile_events e
    where e.user_id = new.user_id
      and e.action = v_item ->> 'action'
      and e.old_value is not distinct from v_item ->> 'old'
      and e.new_value is not distinct from v_item ->> 'new'
      and (not (v_item ->> 'check_actor')::boolean or e.actor_id is not distinct from (v_item ->> 'actor')::uuid)
      and e.initial_display_name is not distinct from v_item ->> 'initial'
      and e.xmin::text::bigint = v_xid;
    if v_count <> 1 then
      raise exception 'agent_profiles: % of profile % needs exactly one matching ''%'' event in the same transaction (found %); use the agent_profile_* functions',
        case when tg_op = 'INSERT' then 'the insert' else 'a change' end, new.user_id, v_item ->> 'action', v_count
        using errcode = '23514';
    end if;
  end loop;
  return null;
end;
$$;

-- Direction 2: an event must continue its field's chain and record a change made in the same transaction.
create function public.agent_profile_events_match_profile()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_xid bigint := pg_current_xact_id()::text::bigint % 4294967296;
  v_profile public.agent_profiles;
  v_written bigint;
  v_prior public.agent_profile_events;
  v_prior_value text;
  v_ok boolean;
begin
  -- The actor must still be an active admin when the change commits. FOR SHARE holds off a concurrent disable or
  -- demotion until this transaction ends (and fails with 40001 under REPEATABLE READ if one already committed).
  if new.actor_id is not null then
    perform 1 from public.agent_profiles a
      where a.user_id = new.actor_id and a.role = 'admin' and a.status = 'active'
      for share;
    if not found then
      raise exception 'agent_profile_events: the actor of the ''%'' event for profile % is no longer an active admin at commit',
        new.action, new.user_id
        using errcode = '23514';
    end if;
  end if;

  select * into v_profile from public.agent_profiles p where p.user_id = new.user_id;
  select p.xmin::text::bigint into v_written from public.agent_profiles p where p.user_id = new.user_id;

  if new.action = 'created' then
    -- One 'created' event per profile ever (unique index), first in its chain; it comes with the insert, whose
    -- values agent_profiles_audit checks.
    v_ok := v_written = v_xid and v_profile.created_by is not distinct from new.actor_id
      and not exists (select 1 from public.agent_profile_events e where e.user_id = new.user_id and e.seq < new.seq);
  else
    -- The previous event of the same field. Every field's chain starts at 'created'.
    select * into v_prior
    from public.agent_profile_events e
    where e.user_id = new.user_id and e.seq < new.seq
      and e.action = any (case new.action
        when 'role_changed' then array['created', 'role_changed']
        when 'display_name_changed' then array['created', 'display_name_changed']
        else array['created', 'disabled', 'enabled']
      end)
    order by e.seq desc
    limit 1;
    v_prior_value := case
      when v_prior.action is null then null
      when new.action = 'role_changed' then v_prior.new_value
      when new.action = 'display_name_changed' then
        case v_prior.action when 'created' then v_prior.initial_display_name else v_prior.new_value end
      else case v_prior.action when 'created' then 'active' else v_prior.new_value end
    end;
    v_ok := v_written = v_xid and new.old_value = v_prior_value and case new.action
      when 'role_changed' then v_profile.role = new.new_value
      when 'disabled' then v_profile.status = 'disabled' and v_profile.disabled_by = new.actor_id
      when 'enabled' then v_profile.status = 'active'
      when 'display_name_changed' then v_profile.display_name = new.new_value
      else false
    end;
  end if;
  if not coalesce(v_ok, false) then
    raise exception 'agent_profile_events: ''%'' event for profile % does not continue its chain with a change made in the same transaction; use the agent_profile_* functions',
      new.action, new.user_id
      using errcode = '23514';
  end if;
  return null;
end;
$$;

create trigger agent_profiles_guard before insert or update or delete on public.agent_profiles
  for each row execute function public.agent_profiles_guard();
create trigger agent_profiles_no_truncate before truncate on public.agent_profiles
  for each statement execute function public.agent_profiles_no_truncate();
create trigger agent_profile_events_guard before insert or update or delete on public.agent_profile_events
  for each row execute function public.agent_profile_events_guard();
create trigger agent_profile_events_no_truncate before truncate on public.agent_profile_events
  for each statement execute function public.agent_profiles_no_truncate();

-- Deferred to commit, so a function may write the profile and its event in either order.
create constraint trigger agent_profiles_audit_insert
  after insert on public.agent_profiles
  deferrable initially deferred
  for each row execute function public.agent_profiles_audit();
create constraint trigger agent_profiles_audit_update
  after update of role, status, display_name on public.agent_profiles
  deferrable initially deferred
  for each row
  when (old.role is distinct from new.role or old.status is distinct from new.status or old.display_name is distinct from new.display_name)
  execute function public.agent_profiles_audit();
create constraint trigger agent_profile_events_match_profile
  after insert on public.agent_profile_events
  deferrable initially deferred
  for each row execute function public.agent_profile_events_match_profile();

-- ---------------------------------------------------------------------------------------------------
-- Request helpers.

create function public.agent_profile_fail(p_code text, p_detail text)
returns void
language plpgsql
set search_path = ''
as $$
begin
  raise exception using errcode = 'P0001', message = 'agent_profile:' || p_code, detail = coalesce(p_detail, '');
end;
$$;

create function public.agent_profile_check_keys(p_request jsonb, p_allowed text[])
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_key text;
begin
  if jsonb_typeof(p_request) is distinct from 'object' then
    perform public.agent_profile_fail('invalid_request', 'request must be an object');
  end if;
  for v_key in select jsonb_object_keys(p_request) loop
    if not v_key = any (p_allowed) then
      perform public.agent_profile_fail('invalid_request', 'unknown field ' || v_key);
    end if;
  end loop;
end;
$$;

create function public.agent_profile_uuid(p_request jsonb, p_key text)
returns uuid
language plpgsql
set search_path = ''
as $$
begin
  if jsonb_typeof(p_request -> p_key) is distinct from 'string'
     or (p_request ->> p_key) !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform public.agent_profile_fail('invalid_request', p_key || ' must be a lowercase uuid');
  end if;
  return (p_request ->> p_key)::uuid;
end;
$$;

-- Trimmed text, or NULL when absent / null / blank. Longer than p_max, or not text: invalid_request.
create function public.agent_profile_text(p_request jsonb, p_key text, p_max integer)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_text text;
begin
  if p_request ? p_key and jsonb_typeof(p_request -> p_key) not in ('string', 'null') then
    perform public.agent_profile_fail('invalid_request', p_key || ' must be text');
  end if;
  v_text := nullif(btrim(p_request ->> p_key), '');
  if v_text is not null and (char_length(v_text) > p_max or v_text ~ '[[:cntrl:]]') then
    perform public.agent_profile_fail('invalid_request', p_key || ' must be up to ' || p_max || ' characters without control characters');
  end if;
  return v_text;
end;
$$;

create function public.agent_profile_display_name(p_request jsonb)
returns text
language plpgsql
set search_path = ''
as $$
declare
  v_name text := public.agent_profile_text(p_request, 'display_name', 100);
begin
  if v_name is null then
    perform public.agent_profile_fail('invalid_request', 'display_name is required');
  end if;
  return v_name;
end;
$$;

create function public.agent_profile_require_admin(p_actor uuid)
returns void
language plpgsql
set search_path = ''
as $$
begin
  if not exists (select 1 from public.agent_profiles a where a.user_id = p_actor and a.role = 'admin' and a.status = 'active') then
    perform public.agent_profile_fail('actor_not_authorized', null);
  end if;
end;
$$;

-- Locks the profile for the rest of the transaction.
create function public.agent_profile_lock(p_user uuid)
returns public.agent_profiles
language plpgsql
set search_path = ''
as $$
declare
  v_profile public.agent_profiles;
begin
  select * into v_profile from public.agent_profiles where user_id = p_user for update;
  if not found then
    perform public.agent_profile_fail('not_found', p_user::text);
  end if;
  return v_profile;
end;
$$;

create function public.agent_profile_other_active_admin(p_user uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (select 1 from public.agent_profiles a where a.user_id <> p_user and a.role = 'admin' and a.status = 'active');
$$;

create function public.agent_profile_result(p_user uuid, p_seq bigint)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'profile', jsonb_build_object(
      'user_id', p.user_id, 'display_name', p.display_name, 'role', p.role, 'status', p.status,
      'created_at', p.created_at, 'created_by', p.created_by, 'updated_at', p.updated_at,
      'disabled_at', p.disabled_at, 'disabled_by', p.disabled_by),
    'event_seq', p_seq)
  from public.agent_profiles p where p.user_id = p_user;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Mutations. Each takes the lock, validates the actor, changes the profile and appends its event.

create function public.agent_profile_bootstrap_admin(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_user uuid;
  v_name text;
  v_reason text;
  v_seq bigint;
begin
  perform public.agent_profile_check_keys(p_request, array['user_id', 'display_name', 'reason']);
  v_user := public.agent_profile_uuid(p_request, 'user_id');
  v_name := public.agent_profile_display_name(p_request);
  v_reason := public.agent_profile_text(p_request, 'reason', 500);
  perform public.agent_profile_serialize();
  if exists (select 1 from public.agent_profiles) then
    perform public.agent_profile_fail('already_bootstrapped', null);
  end if;
  insert into public.agent_profiles (user_id, display_name, role) values (v_user, v_name, 'admin');
  insert into public.agent_profile_events (user_id, action, actor_id, new_value, initial_display_name, reason)
    values (v_user, 'created', null, 'admin', v_name, v_reason)
    returning seq into v_seq;
  return public.agent_profile_result(v_user, v_seq);
end;
$$;

create function public.agent_profile_create(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_actor uuid;
  v_user uuid;
  v_name text;
  v_role text;
  v_reason text;
  v_seq bigint;
begin
  perform public.agent_profile_check_keys(p_request, array['actor_id', 'user_id', 'display_name', 'role', 'reason']);
  v_actor := public.agent_profile_uuid(p_request, 'actor_id');
  v_user := public.agent_profile_uuid(p_request, 'user_id');
  v_name := public.agent_profile_display_name(p_request);
  v_role := p_request ->> 'role';
  if jsonb_typeof(p_request -> 'role') is distinct from 'string' or v_role not in ('agent', 'manager', 'admin') then
    perform public.agent_profile_fail('invalid_request', 'role must be agent, manager or admin');
  end if;
  v_reason := public.agent_profile_text(p_request, 'reason', 500);
  perform public.agent_profile_serialize();
  perform public.agent_profile_require_admin(v_actor);
  if exists (select 1 from public.agent_profiles where user_id = v_user) then
    perform public.agent_profile_fail('profile_exists', v_user::text);
  end if;
  insert into public.agent_profiles (user_id, display_name, role, created_by) values (v_user, v_name, v_role, v_actor);
  insert into public.agent_profile_events (user_id, action, actor_id, new_value, initial_display_name, reason)
    values (v_user, 'created', v_actor, v_role, v_name, v_reason)
    returning seq into v_seq;
  return public.agent_profile_result(v_user, v_seq);
end;
$$;

create function public.agent_profile_set_role(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_actor uuid;
  v_role text;
  v_reason text;
  v_profile public.agent_profiles;
  v_seq bigint;
begin
  perform public.agent_profile_check_keys(p_request, array['actor_id', 'user_id', 'role', 'reason']);
  v_actor := public.agent_profile_uuid(p_request, 'actor_id');
  v_role := p_request ->> 'role';
  if jsonb_typeof(p_request -> 'role') is distinct from 'string' or v_role not in ('agent', 'manager', 'admin') then
    perform public.agent_profile_fail('invalid_request', 'role must be agent, manager or admin');
  end if;
  v_reason := public.agent_profile_text(p_request, 'reason', 500);
  perform public.agent_profile_serialize();
  perform public.agent_profile_require_admin(v_actor);
  v_profile := public.agent_profile_lock(public.agent_profile_uuid(p_request, 'user_id'));
  if v_profile.role = v_role then
    perform public.agent_profile_fail('no_change', null);
  end if;
  if v_profile.role = 'admin' and v_profile.status = 'active' and not public.agent_profile_other_active_admin(v_profile.user_id) then
    perform public.agent_profile_fail('last_admin', null);
  end if;
  if v_profile.user_id = v_actor then
    perform public.agent_profile_fail('self_change', null);
  end if;
  if v_profile.status <> 'active' then
    perform public.agent_profile_fail('invalid_state', v_profile.status);
  end if;
  update public.agent_profiles set role = v_role where user_id = v_profile.user_id;
  insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value, reason)
    values (v_profile.user_id, 'role_changed', v_actor, v_profile.role, v_role, v_reason)
    returning seq into v_seq;
  return public.agent_profile_result(v_profile.user_id, v_seq);
end;
$$;

create function public.agent_profile_set_status(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_actor uuid;
  v_status text;
  v_reason text;
  v_profile public.agent_profiles;
  v_seq bigint;
begin
  perform public.agent_profile_check_keys(p_request, array['actor_id', 'user_id', 'status', 'reason']);
  v_actor := public.agent_profile_uuid(p_request, 'actor_id');
  v_status := p_request ->> 'status';
  if jsonb_typeof(p_request -> 'status') is distinct from 'string' or v_status not in ('active', 'disabled') then
    perform public.agent_profile_fail('invalid_request', 'status must be active or disabled');
  end if;
  v_reason := public.agent_profile_text(p_request, 'reason', 500);
  perform public.agent_profile_serialize();
  perform public.agent_profile_require_admin(v_actor);
  v_profile := public.agent_profile_lock(public.agent_profile_uuid(p_request, 'user_id'));
  if v_profile.status = v_status then
    perform public.agent_profile_fail('no_change', null);
  end if;
  if v_status = 'disabled' and v_profile.role = 'admin' and not public.agent_profile_other_active_admin(v_profile.user_id) then
    perform public.agent_profile_fail('last_admin', null);
  end if;
  if v_profile.user_id = v_actor then
    perform public.agent_profile_fail('self_change', null);
  end if;
  if v_status = 'disabled' and v_reason is null then
    perform public.agent_profile_fail('reason_required', null);
  end if;
  if v_status = 'disabled' then
    update public.agent_profiles set status = 'disabled', disabled_at = now(), disabled_by = v_actor
      where user_id = v_profile.user_id;
  else
    update public.agent_profiles set status = 'active', disabled_at = null, disabled_by = null
      where user_id = v_profile.user_id;
  end if;
  insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value, reason)
    values (v_profile.user_id, case v_status when 'disabled' then 'disabled' else 'enabled' end, v_actor,
            v_profile.status, v_status, v_reason)
    returning seq into v_seq;
  return public.agent_profile_result(v_profile.user_id, v_seq);
end;
$$;

create function public.agent_profile_set_display_name(p_request jsonb)
returns jsonb
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_actor uuid;
  v_name text;
  v_reason text;
  v_profile public.agent_profiles;
  v_seq bigint;
begin
  perform public.agent_profile_check_keys(p_request, array['actor_id', 'user_id', 'display_name', 'reason']);
  v_actor := public.agent_profile_uuid(p_request, 'actor_id');
  v_name := public.agent_profile_display_name(p_request);
  v_reason := public.agent_profile_text(p_request, 'reason', 500);
  perform public.agent_profile_serialize();
  perform public.agent_profile_require_admin(v_actor);
  v_profile := public.agent_profile_lock(public.agent_profile_uuid(p_request, 'user_id'));
  if v_profile.display_name = v_name then
    perform public.agent_profile_fail('no_change', null);
  end if;
  update public.agent_profiles set display_name = v_name where user_id = v_profile.user_id;
  insert into public.agent_profile_events (user_id, action, actor_id, old_value, new_value, reason)
    values (v_profile.user_id, 'display_name_changed', v_actor, v_profile.display_name, v_name, v_reason)
    returning seq into v_seq;
  return public.agent_profile_result(v_profile.user_id, v_seq);
end;
$$;

-- ---------------------------------------------------------------------------------------------------
-- Access. Browser roles get nothing. service_role may read both tables, INSERT / UPDATE profiles (the functions run
-- as the caller) and INSERT events; it can never DELETE or TRUNCATE either table or UPDATE an event.

alter table public.agent_profiles enable row level security;
alter table public.agent_profile_events enable row level security;
revoke all on table public.agent_profiles, public.agent_profile_events from public, anon, authenticated;
grant select, insert, update on table public.agent_profiles to service_role;
grant select, insert on table public.agent_profile_events to service_role;
revoke delete, truncate, references, trigger on table public.agent_profiles from service_role;
revoke update, delete, truncate, references, trigger on table public.agent_profile_events from service_role;
-- Supabase defaults may grant every new sequence to the API roles. Only agent_profile_events_guard uses this one: it
-- runs as the inserting role (service_role), which needs USAGE for nextval and nothing else (no setval, no SELECT).
revoke all on sequence public.agent_profile_events_seq_seq from public, anon, authenticated, service_role;
grant usage on sequence public.agent_profile_events_seq_seq to service_role;

-- PostgreSQL grants EXECUTE to PUBLIC, and Supabase defaults may grant it to the API roles: server only.
revoke all on function
  public.agent_profile_serialize(), public.agent_profile_fail(text, text),
  public.agent_profile_check_keys(jsonb, text[]), public.agent_profile_uuid(jsonb, text),
  public.agent_profile_text(jsonb, text, integer), public.agent_profile_display_name(jsonb),
  public.agent_profile_require_admin(uuid), public.agent_profile_lock(uuid),
  public.agent_profile_other_active_admin(uuid), public.agent_profile_result(uuid, bigint),
  public.agent_profile_bootstrap_admin(jsonb), public.agent_profile_create(jsonb),
  public.agent_profile_set_role(jsonb), public.agent_profile_set_status(jsonb),
  public.agent_profile_set_display_name(jsonb)
  from public, anon, authenticated;
grant execute on function
  public.agent_profile_serialize(), public.agent_profile_fail(text, text),
  public.agent_profile_check_keys(jsonb, text[]), public.agent_profile_uuid(jsonb, text),
  public.agent_profile_text(jsonb, text, integer), public.agent_profile_display_name(jsonb),
  public.agent_profile_require_admin(uuid), public.agent_profile_lock(uuid),
  public.agent_profile_other_active_admin(uuid), public.agent_profile_result(uuid, bigint),
  public.agent_profile_bootstrap_admin(jsonb), public.agent_profile_create(jsonb),
  public.agent_profile_set_role(jsonb), public.agent_profile_set_status(jsonb),
  public.agent_profile_set_display_name(jsonb)
  to service_role;

-- Trigger functions: nobody calls them directly.
revoke all on function
  public.agent_profiles_guard(), public.agent_profile_events_guard(), public.agent_profiles_no_truncate(),
  public.agent_profiles_audit(), public.agent_profile_events_match_profile()
  from public, anon, authenticated, service_role;
