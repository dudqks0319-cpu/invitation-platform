-- Published content and payment rights are written only by authenticated server routes.
-- Keep owner RLS for reading/deleting and direct draft edits from existing clients.
create or replace function public.guard_invitation_client_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (select auth.role()) = 'service_role'
     or current_user in ('postgres', 'supabase_admin') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.status <> 'draft'
       or new.published_at is not null
       or new.paid_payload_snapshot is not null
       or new.repurchase_required then
      raise exception 'Invitation publication requires server verification'
        using errcode = '42501';
    end if;
  else
    if old.status <> 'draft' or new.status <> 'draft'
       or new.published_at is distinct from old.published_at
       or new.paid_payload_snapshot is distinct from old.paid_payload_snapshot
       or new.repurchase_required is distinct from old.repurchase_required then
      raise exception 'Invitation publication requires server verification'
        using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists invitations_guard_client_write on public.invitations;
create trigger invitations_guard_client_write
before insert or update on public.invitations
for each row execute function public.guard_invitation_client_write();
