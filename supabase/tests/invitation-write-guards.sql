-- Run only on a disposable/local Supabase database after applying the schema.
-- Every fixture is rolled back. A failed assertion stops the script.
begin;
insert into auth.users(id, email) values
  ('00000000-0000-4000-8000-000000000001', 'invitation-guard-test@example.invalid');
insert into public.invitations(id,user_id,slug,title,category,template_id)
values ('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','guard-test','Test','wedding','wedding-classic');

set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"00000000-0000-4000-8000-000000000001"}', true);

-- Ordinary owners can save their drafts.
update public.invitations set payload='{"title":"Draft edit"}'
where id='00000000-0000-4000-8000-000000000002';
do $$
begin
  if not exists(select 1 from public.invitations where id='00000000-0000-4000-8000-000000000002' and payload->>'title'='Draft edit') then
    raise exception 'Draft save unexpectedly blocked';
  end if;
  begin
    update public.invitations set status='published' where id='00000000-0000-4000-8000-000000000002';
    raise exception 'Direct publish unexpectedly allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.invitations set paid_payload_snapshot='{"mainImageUrl":"https://example.invalid/photo.jpg"}' where id='00000000-0000-4000-8000-000000000002';
    raise exception 'Client payment snapshot unexpectedly allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    insert into public.invitations(user_id,slug,title,category,template_id,status)
    values ('00000000-0000-4000-8000-000000000001','guard-insert','Test','wedding','wedding-classic','published');
    raise exception 'Published insert unexpectedly allowed';
  exception when insufficient_privilege then null;
  end;
end $$;

-- The server can publish after verifying payment/free eligibility.
reset role;
set local role service_role;
select set_config('request.jwt.claims', '{"role":"service_role"}', true);
update public.invitations set status='published',published_at=now(),paid_payload_snapshot=payload
where id='00000000-0000-4000-8000-000000000002';

set local role authenticated;
select set_config('request.jwt.claims', '{"role":"authenticated","sub":"00000000-0000-4000-8000-000000000001"}', true);
do $$
begin
  if not exists(select 1 from public.invitations where id='00000000-0000-4000-8000-000000000002' and status='published') then
    raise exception 'Server publication unexpectedly blocked';
  end if;
  begin
    update public.invitations set payload='{"mainImageUrl":"https://example.invalid/unpaid.jpg"}' where id='00000000-0000-4000-8000-000000000002';
    raise exception 'Direct published payload edit unexpectedly allowed';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.invitations set status='draft' where id='00000000-0000-4000-8000-000000000002';
    raise exception 'Direct protected status edit unexpectedly allowed';
  exception when insufficient_privilege then null;
  end;
end $$;
rollback;
