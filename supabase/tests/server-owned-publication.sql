begin;
insert into auth.users values
  ('20000000-0000-4000-8000-000000000001'), ('20000000-0000-4000-8000-000000000002');

set local role authenticated;
set local request.jwt.claims = '{"sub":"20000000-0000-4000-8000-000000000001"}';
insert into public.invitations (user_id, slug, title, category, template_id, status, published_at)
  values (auth.uid(), 'owned-draft', 'Fixture', 'wedding', 'fixture', 'draft', null);
update public.invitations set title = 'Owner edit' where slug = 'owned-draft';
do $$
begin
  if (select title from public.invitations where slug = 'owned-draft') is distinct from 'Owner edit' then
    raise exception 'owner must create and edit their draft';
  end if;
  begin
    update public.invitations set status = 'published' where slug = 'owned-draft';
    raise exception 'direct publish succeeded';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.invitations (user_id, slug, title, category, template_id, status)
      values (auth.uid(), 'direct-insert', 'Denied', 'wedding', 'fixture', 'published');
    raise exception 'direct published insert succeeded';
  exception when insufficient_privilege then null;
  end;
  if has_column_privilege('public.invitations', 'paid_payload_snapshot', 'UPDATE')
    or has_column_privilege('public.invitations', 'repurchase_required', 'UPDATE')
    or has_table_privilege('public.invitations', 'DELETE')
    or has_table_privilege('public.payments', 'INSERT,UPDATE,DELETE')
    or has_function_privilege('public.publish_verified_store_invitation(uuid,uuid,timestamptz,text,text,text,integer,text,text,text,jsonb,jsonb,jsonb)', 'EXECUTE') then
    raise exception 'client gained a server-only permission';
  end if;
end;
$$;

set local request.jwt.claims = '{"sub":"20000000-0000-4000-8000-000000000002"}';
do $$
begin
  if exists (select 1 from public.invitations where slug = 'owned-draft') then
    raise exception 'other owner draft visible';
  end if;
  update public.invitations set payload = '{}' where slug = 'owned-draft';
  if found then raise exception 'other owner draft changed'; end if;
end;
$$;

reset role;
set local role service_role;
do $$
declare i public.invitations;
begin
  select * into i from public.invitations where slug = 'owned-draft';
  begin
    insert into public.payments (invitation_id, user_id, provider, status, amount, buyer_name,
      buyer_email, buyer_phone, provider_order_id, ready_payload)
    values (i.id, i.user_id, 'apple_iap', 'paid', 3300, 'Fixture', 'fixture@example.invalid', '',
      'old-store-fixture', '{"environment":"sandbox"}');
    raise exception 'old service write recorded a test receipt as paid';
  exception when insufficient_privilege then null;
  end;
  if public.publish_verified_store_invitation(i.id, i.user_id, i.updated_at, 'apple_iap',
    'apple_iap:receipt-fixture', 'receipt-fixture', 3300, 'Fixture', 'fixture@example.invalid', '',
    '{"environment":"sandbox"}', '{}', '{}') <> 'invalid_verification'
    or exists (select 1 from public.payments) then
    raise exception 'sandbox transaction wrote operating state';
  end if;
  if public.publish_verified_store_invitation(i.id, i.user_id, i.updated_at - interval '1 second', 'apple_iap',
    'apple_iap:receipt-fixture', 'receipt-fixture', 3300, 'Fixture', 'fixture@example.invalid', '',
    '{"environment":"production"}', '{}', '{}') <> 'invitation_changed' then
    raise exception 'stale draft version was accepted';
  end if;
  if public.publish_verified_store_invitation(i.id, i.user_id, i.updated_at, 'apple_iap',
    'apple_iap:receipt-fixture', 'receipt-fixture', 3300, 'Fixture', 'fixture@example.invalid', '',
    '{"environment":"production"}', '{}', '{}') <> 'published' then
    raise exception 'server could not publish with an accepted receipt';
  end if;
  if (select count(*) from public.payments where purchase_environment = 'production' and status = 'paid') <> 1
    or (select count(*) from public.payment_audit_logs) <> 1 then
    raise exception 'payment and audit trail were not committed together';
  end if;
end;
$$;

reset role;
set local role authenticated;
set local request.jwt.claims = '{"sub":"20000000-0000-4000-8000-000000000001"}';
do $$
begin
  update public.invitations set payload = '{"mainImageUrl":"fixture"}' where slug = 'owned-draft';
  if found then raise exception 'published payload was modified directly'; end if;
end;
$$;
reset role;
set local role anon;
set local request.jwt.claims = '{}';
do $$
begin
  if (select count(*) from public.invitations where slug = 'owned-draft' and status = 'published') <> 1 then
    raise exception 'legitimately published invitation is not public';
  end if;
end;
$$;
reset role;
set local role service_role;
update public.invitations set archived_at = now() where slug = 'owned-draft';
reset role;
set local role anon;
do $$
begin
  if exists (select 1 from public.invitations where slug = 'owned-draft') then
    raise exception 'archived invitation is public';
  end if;
end;
$$;
rollback;
