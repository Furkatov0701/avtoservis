-- Service owner and a fast "current state" of every service.
-- 1. Exactly one administrator is the owner. Only the owner removes admins,
--    and nobody can remove the owner. The first administrator becomes the owner.
-- 2. latest_service_records keeps only the newest record of each vehicle and
--    service, with its car and customer, so the server no longer downloads the
--    whole history to find what is due.
-- Existing rows are not deleted.
begin;

alter table public.service_staff
  add column if not exists is_owner boolean not null default false;
create unique index if not exists service_staff_single_owner on public.service_staff (is_owner) where is_owner;

update public.service_staff set is_owner = true
where telegram_user_id = (
    select telegram_user_id from public.service_staff order by created_at asc, telegram_user_id asc limit 1
  )
  and not exists (select 1 from public.service_staff where is_owner);

create or replace view public.latest_service_records with (security_invoker = true) as
select distinct on (r.vehicle_id, r.service_type)
  r.id, r.vehicle_id, r.service_type, r.performed_on, r.next_due_on, r.created_at,
  v.make as vehicle_make, v.model as vehicle_model, v.plate as vehicle_plate,
  c.id as customer_id, c.first_name as customer_first_name, c.last_name as customer_last_name,
  c.phone as customer_phone, c.telegram_user_id as customer_telegram_user_id,
  c.reminders_enabled as customer_reminders_enabled
from public.service_records r
join public.vehicles v on v.id = r.vehicle_id
join public.customers c on c.id = v.customer_id
order by r.vehicle_id, r.service_type, r.performed_on desc, r.created_at desc;

revoke all on table public.latest_service_records from anon, authenticated;
grant select on table public.latest_service_records to service_role;

commit;

-- Check: the owner's name must be yours.
select s.is_owner, coalesce(c.first_name, p.first_name) as first_name, coalesce(c.last_name, p.last_name) as last_name
from public.service_staff s
left join public.telegram_profiles p on p.telegram_user_id = s.telegram_user_id
left join public.customers c on c.telegram_user_id = s.telegram_user_id
order by s.is_owner desc, s.created_at;
