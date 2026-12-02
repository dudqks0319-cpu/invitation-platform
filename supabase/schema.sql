create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.invitations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  slug text not null unique,
  title text not null,
  category text not null,
  template_id text not null,
  status text not null default 'draft' check (status in ('draft', 'payment_pending', 'paid', 'published', 'refund_pending', 'refunded', 'payment_failed')),
  payload jsonb not null default '{}'::jsonb,
  repurchase_required boolean not null default false,
  paid_payload_snapshot jsonb,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  invitation_id uuid not null references public.invitations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null default 'kakaopay' check (provider in ('kakaopay', 'naverpay', 'credit_card', 'bank_transfer', 'apple_iap', 'google_play')),
  status text not null default 'payment_pending' check (status in ('payment_pending', 'paid', 'refund_pending', 'refunded', 'payment_failed')),
  amount integer not null,
  currency text not null default 'KRW',
  buyer_name text not null,
  buyer_email text not null,
  buyer_phone text not null,
  provider_tid text,
  provider_order_id text not null unique,
  ready_payload jsonb,
  approved_at timestamptz,
  cancelled_at timestamptz,
  refund_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.payments
  add column if not exists approve_nonce text,
  add column if not exists nonce_used_at timestamptz;

create unique index if not exists idx_payments_approve_nonce
  on public.payments(approve_nonce)
  where approve_nonce is not null;

create table if not exists public.payment_audit_logs (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.payments(id) on delete cascade,
  action text not null check (action in ('ready', 'approve', 'cancel', 'fail')),
  request_payload jsonb,
  response_payload jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.rsvps (
  id uuid primary key default gen_random_uuid(),
  invitation_id uuid not null references public.invitations(id) on delete cascade,
  guest_name text not null check (char_length(guest_name) between 1 and 40),
  guest_phone text,
  attending boolean not null default true,
  guests integer not null default 1 check (guests between 0 and 20),
  memo text check (memo is null or char_length(memo) <= 300),
  created_at timestamptz not null default now()
);

create table if not exists public.guestbook_entries (
  id uuid primary key default gen_random_uuid(),
  invitation_id uuid not null references public.invitations(id) on delete cascade,
  nickname text not null check (char_length(nickname) between 1 and 30),
  message text not null check (char_length(message) between 1 and 300),
  approved boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.view_logs (
  id bigint generated always as identity primary key,
  invitation_id uuid not null references public.invitations(id) on delete cascade,
  user_agent text,
  created_at timestamptz not null default now()
);

create table if not exists public.rate_limits (
  bucket_key text primary key,
  count integer not null,
  reset_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.invitation_templates (
  id text primary key check (id ~ '^[a-z0-9-]{2,80}$'),
  title text not null check (char_length(title) between 1 and 60),
  category text not null check (category in ('wedding', 'firstBirthday', 'birthday', 'anniversary')),
  subtitle text not null default '' check (char_length(subtitle) <= 100),
  badge text not null default 'NEW' check (char_length(badge) <= 20),
  background_hex text not null default '#FFF9F4' check (background_hex ~ '^#[0-9A-Fa-f]{6}$'),
  accent_hex text not null default '#D8B8AA' check (accent_hex ~ '^#[0-9A-Fa-f]{6}$'),
  typography text not null default 'serif' check (typography in ('serif', 'sans')),
  ornament text not null default 'imageBackground' check (ornament = 'imageBackground'),
  background_image_url text not null check (background_image_url like '/%' or background_image_url like 'https://%'),
  background_image_path text,
  text_area_top numeric not null default 0.28 check (text_area_top between 0.08 and 0.42),
  text_area_bottom numeric not null default 0.24 check (text_area_bottom between 0.08 and 0.42),
  text_area_horizontal numeric not null default 0.14 check (text_area_horizontal between 0.08 and 0.24),
  primary_text_hex text not null default '#2C2A2A' check (primary_text_hex ~ '^#[0-9A-Fa-f]{6}$'),
  secondary_text_hex text not null default '#8B7D73' check (secondary_text_hex ~ '^#[0-9A-Fa-f]{6}$'),
  is_active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create or replace function public.set_timestamp()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create or replace function public.consume_rate_limit(
  bucket_key text,
  max_hits integer,
  window_seconds integer
)
returns table (
  allowed boolean,
  remaining integer,
  reset_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  current_limit public.rate_limits%rowtype;
  next_reset timestamptz := now() + make_interval(secs => window_seconds);
begin
  select *
  into current_limit
  from public.rate_limits
  where rate_limits.bucket_key = consume_rate_limit.bucket_key
  for update;

  if not found or current_limit.reset_at <= now() then
    insert into public.rate_limits (bucket_key, count, reset_at, updated_at)
    values (consume_rate_limit.bucket_key, 1, next_reset, now())
    on conflict (bucket_key)
    do update
      set count = 1,
          reset_at = excluded.reset_at,
          updated_at = now();

    return query
    select true, greatest(max_hits - 1, 0), next_reset;
    return;
  end if;

  if current_limit.count >= max_hits then
    return query
    select false, 0, current_limit.reset_at;
    return;
  end if;

  update public.rate_limits
  set count = current_limit.count + 1,
      updated_at = now()
  where rate_limits.bucket_key = consume_rate_limit.bucket_key;

  return query
  select true, greatest(max_hits - (current_limit.count + 1), 0), current_limit.reset_at;
end;
$$;

drop trigger if exists profiles_set_timestamp on public.profiles;
create trigger profiles_set_timestamp
before update on public.profiles
for each row
execute procedure public.set_timestamp();

drop trigger if exists invitations_set_timestamp on public.invitations;
create trigger invitations_set_timestamp
before update on public.invitations
for each row
execute procedure public.set_timestamp();

drop trigger if exists invitation_templates_set_timestamp on public.invitation_templates;
create trigger invitation_templates_set_timestamp
before update on public.invitation_templates
for each row
execute procedure public.set_timestamp();

alter table public.profiles enable row level security;
alter table public.invitations enable row level security;
alter table public.payments enable row level security;
alter table public.payment_audit_logs enable row level security;
alter table public.rsvps enable row level security;
alter table public.guestbook_entries enable row level security;
alter table public.view_logs enable row level security;
alter table public.rate_limits enable row level security;
alter table public.invitation_templates enable row level security;

drop policy if exists "profiles self access" on public.profiles;
create policy "profiles self access"
on public.profiles
for all
to authenticated
using (auth.uid() = id)
with check (auth.uid() = id);

drop policy if exists "owners manage invitations" on public.invitations;
create policy "owners manage invitations"
on public.invitations
for all
to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

drop policy if exists "public can read published invitations" on public.invitations;
create policy "public can read published invitations"
on public.invitations
for select
to anon, authenticated
using (status = 'published');

drop policy if exists "owners can read payments" on public.payments;
create policy "owners can read payments"
on public.payments
for select
to authenticated
using (auth.uid() = user_id);

drop policy if exists "owners can read payment audit logs" on public.payment_audit_logs;
create policy "owners can read payment audit logs"
on public.payment_audit_logs
for select
to authenticated
using (
  exists (
    select 1
    from public.payments
    where payments.id = payment_audit_logs.payment_id
      and payments.user_id = auth.uid()
  )
);

drop policy if exists "public can create rsvps for published invitations" on public.rsvps;
drop policy if exists "service role writes rsvps" on public.rsvps;

drop policy if exists "owners can read rsvps" on public.rsvps;
create policy "owners can read rsvps"
on public.rsvps
for select
to authenticated
using (
  exists (
    select 1
    from public.invitations
    where invitations.id = rsvps.invitation_id
      and invitations.user_id = auth.uid()
  )
);

drop policy if exists "public can create guestbook for published invitations" on public.guestbook_entries;
drop policy if exists "service role writes guestbook" on public.guestbook_entries;

drop policy if exists "owners can read guestbook entries" on public.guestbook_entries;
create policy "owners can read guestbook entries"
on public.guestbook_entries
for select
to authenticated
using (
  exists (
    select 1
    from public.invitations
    where invitations.id = guestbook_entries.invitation_id
      and invitations.user_id = auth.uid()
  )
);

drop policy if exists "public can read approved guestbook for published invitations" on public.guestbook_entries;
create policy "public can read approved guestbook for published invitations"
on public.guestbook_entries
for select
to anon, authenticated
using (
  approved = true
  and exists (
    select 1
    from public.invitations
    where invitations.id = guestbook_entries.invitation_id
      and invitations.status = 'published'
  )
);

drop policy if exists "owners can moderate guestbook" on public.guestbook_entries;
create policy "owners can moderate guestbook"
on public.guestbook_entries
for update
to authenticated
using (
  exists (
    select 1
    from public.invitations
    where invitations.id = guestbook_entries.invitation_id
      and invitations.user_id = auth.uid()
  )
)
with check (
  exists (
    select 1
    from public.invitations
    where invitations.id = guestbook_entries.invitation_id
      and invitations.user_id = auth.uid()
  )
);

drop policy if exists "public can read active invitation templates" on public.invitation_templates;
create policy "public can read active invitation templates"
on public.invitation_templates
for select
to anon, authenticated
using (is_active = true);

drop policy if exists "public can insert view logs for published invitations" on public.view_logs;
create policy "public can insert view logs for published invitations"
on public.view_logs
for insert
to anon, authenticated
with check (
  exists (
    select 1
    from public.invitations
    where invitations.id = view_logs.invitation_id
      and invitations.status = 'published'
  )
);

drop policy if exists "owners can read view logs" on public.view_logs;
create policy "owners can read view logs"
on public.view_logs
for select
to authenticated
using (
  exists (
    select 1
    from public.invitations
    where invitations.id = view_logs.invitation_id
      and invitations.user_id = auth.uid()
  )
);

create index if not exists idx_invitations_user_id on public.invitations(user_id);
create index if not exists idx_invitations_slug on public.invitations(slug);
create index if not exists idx_invitations_status on public.invitations(status);
create index if not exists idx_payments_invitation_id on public.payments(invitation_id);
create index if not exists idx_payments_user_id on public.payments(user_id);
create index if not exists idx_payments_status on public.payments(status);
create unique index if not exists idx_payments_approve_nonce
  on public.payments(approve_nonce)
  where approve_nonce is not null;
create index if not exists idx_payment_audit_logs_payment_id on public.payment_audit_logs(payment_id);
create index if not exists idx_rsvps_invitation_id on public.rsvps(invitation_id);
create index if not exists idx_guestbook_invitation_id on public.guestbook_entries(invitation_id);
create index if not exists idx_view_logs_invitation_id on public.view_logs(invitation_id);
create index if not exists idx_invitation_templates_category_active
  on public.invitation_templates(category, is_active);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'invitation-assets',
  'invitation-assets',
  true,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "public can read invitation assets" on storage.objects;
drop policy if exists "authenticated users manage own invitation assets" on storage.objects;
create policy "authenticated users manage own invitation assets"
on storage.objects
for all
to authenticated
using (
  bucket_id = 'invitation-assets'
  and (storage.foldername(name))[1] = auth.uid()::text
)
with check (
  bucket_id = 'invitation-assets'
  and (storage.foldername(name))[1] = auth.uid()::text
);

-- Keep fresh installations aligned with the server-owned publication migration.
begin;

alter table public.invitations
  add column if not exists archived_at timestamptz,
  add column if not exists publication_environment text not null default 'production'
    check (publication_environment in ('production', 'sandbox', 'unverified'));

alter table public.payments
  add column if not exists purchase_environment text not null default 'unknown'
    check (purchase_environment in ('production', 'sandbox', 'unknown'));

-- The legacy Apple verification route stored the verified endpoint in this server-written field.
update public.payments
set purchase_environment = lower(ready_payload ->> 'environment')
where provider = 'apple_iap'
  and purchase_environment = 'unknown'
  and lower(ready_payload ->> 'environment') in ('production', 'sandbox');

-- Keep earlier records intact. Do not expose a test or unclassified store entitlement.
update public.invitations as i
set publication_environment = case when exists (
  select 1 from public.payments p
  where p.invitation_id = i.id and p.purchase_environment = 'sandbox'
) then 'sandbox' else 'unverified' end
where i.status = 'published'
  and i.publication_environment = 'production'
  and exists (
    select 1 from public.payments p
    where p.invitation_id = i.id and p.status = 'paid'
      and p.provider in ('apple_iap', 'google_play')
  )
  and not exists (
    select 1 from public.payments p
    where p.invitation_id = i.id and p.user_id = i.user_id
      and p.status = 'paid' and p.purchase_environment = 'production'
  );

drop policy if exists "owners manage invitations" on public.invitations;
drop policy if exists "owners read active invitations" on public.invitations;
drop policy if exists "owners insert drafts" on public.invitations;
drop policy if exists "owners update drafts" on public.invitations;
drop policy if exists "public can read published invitations" on public.invitations;

create policy "owners read active invitations" on public.invitations
for select to authenticated
using (user_id = (select auth.uid()) and archived_at is null);

create policy "owners insert drafts" on public.invitations
for insert to authenticated
with check (user_id = (select auth.uid()) and status = 'draft' and archived_at is null);

create policy "owners update drafts" on public.invitations
for update to authenticated
using (user_id = (select auth.uid()) and status = 'draft' and archived_at is null)
with check (user_id = (select auth.uid()) and status = 'draft' and archived_at is null);

create policy "public can read published invitations" on public.invitations
for select to anon, authenticated
using (status = 'published' and publication_environment = 'production' and archived_at is null);

revoke all on public.invitations, public.payments, public.payment_audit_logs
from public, anon, authenticated;
grant select on public.invitations to anon, authenticated;
grant select on public.payments, public.payment_audit_logs to authenticated;
-- Allow legacy clients to supply draft defaults. The trigger rejects any change to them.
grant insert (user_id, slug, title, category, template_id, payload, status, published_at)
  on public.invitations to authenticated;
grant update (user_id, slug, title, category, template_id, payload, status, published_at)
  on public.invitations to authenticated;
grant all on public.invitations, public.payments, public.payment_audit_logs to service_role;

create or replace function public.enforce_client_invitation_draft()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;
  end if;

  if new.status <> 'draft' or new.published_at is not null
    or new.repurchase_required or new.paid_payload_snapshot is not null
    or new.archived_at is not null or new.publication_environment <> 'production' then
    raise insufficient_privilege using message = 'Publication is a server operation';
  end if;

  if tg_op = 'UPDATE' and (old.status <> 'draft' or old.archived_at is not null
    or new.user_id is distinct from old.user_id) then
    raise insufficient_privilege using message = 'Only the owner can change a draft';
  end if;

  return new;
end;
$$;

revoke execute on function public.enforce_client_invitation_draft()
from public, anon, authenticated;
drop trigger if exists enforce_client_invitation_draft on public.invitations;
create trigger enforce_client_invitation_draft
before insert or update on public.invitations
for each row execute function public.enforce_client_invitation_draft();

-- Old deployments sharing this database cannot create paid test records.
create or replace function public.enforce_store_payment_environment()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.provider in ('apple_iap', 'google_play') and new.status = 'paid'
    and (tg_op = 'INSERT' or new.status is distinct from old.status
      or new.provider is distinct from old.provider
      or new.purchase_environment is distinct from old.purchase_environment
      or new.ready_payload is distinct from old.ready_payload)
    and (new.purchase_environment <> 'production'
      or new.ready_payload ->> 'environment' is distinct from 'production') then
    raise insufficient_privilege using message = 'Only verified production receipts can be recorded as paid';
  end if;
  return new;
end;
$$;

revoke execute on function public.enforce_store_payment_environment() from public, anon, authenticated;
drop trigger if exists enforce_store_payment_environment on public.payments;
create trigger enforce_store_payment_environment
before insert or update on public.payments
for each row execute function public.enforce_store_payment_environment();

-- One UPSERT serializes each bucket, including the first concurrent requests.
create or replace function public.consume_rate_limit(bucket_key text, max_hits integer, window_seconds integer)
returns table (allowed boolean, remaining integer, reset_at timestamptz)
language sql
set search_path = ''
as $$
  insert into public.rate_limits as limits (bucket_key, count, reset_at, updated_at)
  values (bucket_key, 1, now() + make_interval(secs => window_seconds), now())
  on conflict on constraint rate_limits_pkey do update
    set count = case when limits.reset_at <= now() then 1 else least(limits.count + 1, max_hits + 1) end,
        reset_at = case when limits.reset_at <= now() then excluded.reset_at else limits.reset_at end,
        updated_at = now()
  returning limits.count <= max_hits, greatest(max_hits - limits.count, 0), limits.reset_at
$$;
revoke execute on function public.consume_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.consume_rate_limit(text, integer, integer) to service_role;
grant select, insert, update on public.rate_limits to service_role;

create or replace function public.publish_verified_store_invitation(
  p_invitation_id uuid,
  p_user_id uuid,
  p_updated_at timestamptz,
  p_provider text,
  p_order_id text,
  p_provider_reference text,
  p_amount integer,
  p_buyer_name text,
  p_buyer_email text,
  p_buyer_phone text,
  p_verification jsonb,
  p_published_payload jsonb,
  p_paid_snapshot jsonb
)
returns text
language plpgsql
set search_path = ''
as $$
declare
  target public.invitations;
  existing_payment public.payments;
  payment_id uuid;
  verified_at timestamptz := now();
begin
  -- This function is used only after verification against the production provider endpoint.
  if p_provider not in ('apple_iap', 'google_play') or p_amount is null or p_amount <= 0
    or nullif(p_provider_reference, '') is null
    or p_order_id is distinct from (p_provider || ':' || p_provider_reference)
    or p_verification ->> 'environment' is distinct from 'production' then
    return 'invalid_verification';
  end if;

  select * into target from public.invitations i
    where i.id = p_invitation_id and i.user_id = p_user_id and i.archived_at is null
    for update;
  if not found or target.status not in ('draft', 'published') then
    return 'invitation_unavailable';
  end if;

  if target.updated_at is distinct from p_updated_at then
    return 'invitation_changed';
  end if;

  insert into public.payments (
    invitation_id, user_id, provider, status, amount, currency, buyer_name, buyer_email,
    buyer_phone, provider_tid, provider_order_id, ready_payload, approved_at, purchase_environment
  ) values (
    target.id, p_user_id, p_provider, 'paid', p_amount, 'KRW', p_buyer_name, p_buyer_email,
    p_buyer_phone, p_provider_reference, p_order_id, p_verification, verified_at, 'production'
  ) on conflict (provider_order_id) do nothing
  returning id into payment_id;

  if payment_id is null then
    select * into existing_payment from public.payments p where p.provider_order_id = p_order_id;
    if existing_payment.user_id is distinct from p_user_id
      or existing_payment.invitation_id is distinct from target.id
      or existing_payment.provider is distinct from p_provider
      or existing_payment.status is distinct from 'paid'
      or existing_payment.amount is distinct from p_amount
      or existing_payment.purchase_environment is distinct from 'production' then
      return 'receipt_unavailable';
    end if;
    -- An already recorded receipt never pays for later edits or another invitation.
    if target.status = 'published' and target.publication_environment = 'production'
      and not target.repurchase_required then
      return 'published';
    end if;
    return 'receipt_unavailable';
  end if;

  insert into public.payment_audit_logs (payment_id, action, request_payload, response_payload)
  values (payment_id, 'approve',
    jsonb_build_object('invitationId', target.id, 'provider', p_provider,
      'productId', p_verification ->> 'productId'), p_verification);

  update public.invitations
  set payload = p_published_payload, status = 'published', published_at = verified_at,
      publication_environment = 'production', repurchase_required = false,
      paid_payload_snapshot = p_paid_snapshot
  where id = target.id;
  return 'published';
end;
$$;

revoke execute on function public.publish_verified_store_invitation(
  uuid, uuid, timestamptz, text, text, text, integer, text, text, text, jsonb, jsonb, jsonb
) from public, anon, authenticated;
grant execute on function public.publish_verified_store_invitation(
  uuid, uuid, timestamptz, text, text, text, integer, text, text, text, jsonb, jsonb, jsonb
) to service_role;

commit;
