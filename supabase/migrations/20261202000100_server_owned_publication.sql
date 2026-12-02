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
