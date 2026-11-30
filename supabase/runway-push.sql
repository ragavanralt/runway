-- Runway push notifications (Supabase / Postgres). Run once in Supabase → SQL Editor. Safe to run again.
-- Uses its own rw_ tables, separate from Form's fm_ tables in the same project.
-- Phones register a Web Push subscription plus a short list of upcoming messages with rw_push_save.
-- Every 10 minutes pg_cron calls the "runway-push" Edge Function, which reads what's due through rw_push_batch
-- (guarded by a shared secret made here) and records what it sent with rw_push_mark.
-- Nothing secret is pasted in: the cron secret is generated below and the VAPID key pair is made by the function on its first run.

create extension if not exists pgcrypto with schema extensions;
create table if not exists rw_push (
  id uuid primary key default gen_random_uuid(),
  secret text not null,
  sub jsonb not null,
  events jsonb not null default '[]',
  sent jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists rw_push_keys (k text primary key, v text not null);
alter table rw_push enable row level security;
alter table rw_push_keys enable row level security;
revoke all on rw_push, rw_push_keys from anon, authenticated;

-- Register, update or (p_sub null) remove this phone. Returns its id and secret, which the phone keeps.
create or replace function rw_push_save(p_id uuid, p_secret text, p_sub jsonb, p_events jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r rw_push;
begin
  if p_id is not null then select * into r from rw_push where id = p_id and secret = p_secret; end if;
  if p_sub is null then
    if r.id is not null then delete from rw_push where id = r.id; end if;
    return jsonb_build_object('ok', true, 'off', true);
  end if;
  if coalesce(p_sub->>'endpoint', '') !~ '^https://' or coalesce(p_sub->'keys'->>'p256dh', '') = '' or coalesce(p_sub->'keys'->>'auth', '') = '' then
    return jsonb_build_object('ok', false, 'error', 'bad_sub');
  end if;
  if jsonb_typeof(coalesce(p_events, '[]')) <> 'array' or length(coalesce(p_events, '[]')::text) > 8000 then return jsonb_build_object('ok', false, 'error', 'too_big'); end if;
  if r.id is null then
    insert into rw_push (secret, sub, events) values (encode(gen_random_bytes(18), 'hex'), p_sub, coalesce(p_events, '[]')) returning * into r;
  else
    update rw_push set sub = p_sub, events = coalesce(p_events, events), updated_at = now() where id = r.id returning * into r;
  end if;
  return jsonb_build_object('ok', true, 'id', r.id, 'secret', r.secret);
end $$;

-- Everything the sender needs, in one call. Only works with the cron secret.
create or replace function rw_push_batch(p_secret text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  if p_secret is null or p_secret is distinct from (select v from rw_push_keys where k = 'cron') then return jsonb_build_object('ok', false, 'error', 'auth'); end if;
  return jsonb_build_object('ok', true,
    'keys', (select jsonb_object_agg(k, v) from rw_push_keys where k in ('public', 'private', 'subject')),
    'devices', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'sub', p.sub, 'events', p.events, 'sent', p.sent)) from rw_push p), '[]'));
end $$;

-- Record what was sent (so nothing repeats), or drop a phone whose subscription is gone.
create or replace function rw_push_mark(p_secret text, p_id uuid, p_sent jsonb, p_gone boolean) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  if p_secret is null or p_secret is distinct from (select v from rw_push_keys where k = 'cron') then return jsonb_build_object('ok', false, 'error', 'auth'); end if;
  if p_gone then delete from rw_push where id = p_id; else update rw_push set sent = coalesce(p_sent, sent) where id = p_id; end if;
  return jsonb_build_object('ok', true);
end $$;

insert into rw_push_keys (k, v) values ('cron', encode(extensions.gen_random_bytes(24), 'hex')), ('subject', 'https://ragavanralt.github.io/runway') on conflict (k) do nothing;

-- The public half of the signing key, for phones to subscribe with (null until the sender has run once).
create or replace function rw_push_vapid() returns jsonb language sql security definer set search_path = public, extensions as $$
  select jsonb_build_object('ok', true, 'key', (select v from rw_push_keys where k = 'public'))
$$;
-- Store a freshly made VAPID pair. Needs the cron secret, and never replaces an existing pair.
create or replace function rw_push_setkeys(p_secret text, p_public text, p_private text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
begin
  if p_secret is null or p_secret is distinct from (select v from rw_push_keys where k = 'cron') then return jsonb_build_object('ok', false, 'error', 'auth'); end if;
  if exists (select 1 from rw_push_keys where k = 'public') then return jsonb_build_object('ok', true, 'kept', true); end if;
  insert into rw_push_keys (k, v) values ('public', p_public), ('private', p_private);
  return jsonb_build_object('ok', true);
end $$;

-- Every 10 minutes, call the runway-push function with the cron secret (read at run time, never pasted).
create extension if not exists pg_net;
create extension if not exists pg_cron;
select cron.schedule('runway-push', '*/10 * * * *', $job$
  select net.http_post(
    url := 'https://qhekfoxcbpbtpzukzxxg.supabase.co/functions/v1/runway-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron', (select v from public.rw_push_keys where k = 'cron')),
    body := '{}'::jsonb
  );
$job$);

-- "Send a test" from Runway's Setup: checks the phone's own secret, then asks the function to push to just that phone.
create or replace function rw_push_test(p_id uuid, p_secret text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare r rw_push;
begin
  select * into r from rw_push where id = p_id and secret = p_secret;
  if r.id is null then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  if (r.sent->>'test') is not null and (r.sent->>'test')::bigint > (extract(epoch from now()) * 1000)::bigint - 30000 then return jsonb_build_object('ok', false, 'error', 'too_soon'); end if;
  update rw_push set sent = sent || jsonb_build_object('test', (extract(epoch from now()) * 1000)::bigint) where id = r.id;
  perform net.http_post(
    url := 'https://qhekfoxcbpbtpzukzxxg.supabase.co/functions/v1/runway-push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron', (select v from public.rw_push_keys where k = 'cron')),
    body := jsonb_build_object('only', r.id, 'test', true));
  return jsonb_build_object('ok', true);
end $$;

revoke all on function rw_push_batch(text), rw_push_mark(text, uuid, jsonb, boolean), rw_push_setkeys(text, text, text) from public;
grant execute on function rw_push_vapid(), rw_push_save(uuid, text, jsonb, jsonb), rw_push_test(uuid, text) to anon;
grant execute on function rw_push_batch(text), rw_push_mark(text, uuid, jsonb, boolean), rw_push_setkeys(text, text, text) to anon;
