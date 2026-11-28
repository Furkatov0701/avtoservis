-- Telegram service reminders and in-app admin management.
-- Adds opt-out switches, a log that makes every reminder go out at most once,
-- and a random secret that only the daily database job and the Edge Function know.
-- Existing rows are kept; new switches start enabled.
begin;

alter table public.customers
  add column if not exists reminders_enabled boolean not null default true;

alter table public.service_staff
  add column if not exists digest_enabled boolean not null default true;

-- One row per reminder: a record is reminded once a week before and once a day
-- before its due date. Editing the due date (due_on) allows new reminders.
create table if not exists public.service_reminders (
  record_id uuid not null references public.service_records(id) on delete cascade,
  stage text not null check (stage in ('week', 'day')),
  due_on date not null,
  delivered boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (record_id, stage, due_on)
);

-- One daily summary per administrator per day.
create table if not exists public.staff_digests (
  telegram_user_id bigint not null references public.service_staff(telegram_user_id) on delete cascade,
  sent_on date not null,
  delivered boolean not null default false,
  primary key (telegram_user_id, sent_on)
);

-- Server-only secrets. The value is generated here and never typed by a person.
create table if not exists public.avto_internal_secrets (
  name text primary key,
  value text not null check (char_length(value) >= 48)
);
insert into public.avto_internal_secrets (name, value)
  values ('reminder_cron', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
  on conflict (name) do nothing;

alter table public.service_reminders enable row level security;
alter table public.staff_digests enable row level security;
alter table public.avto_internal_secrets enable row level security;
revoke all on table public.service_reminders, public.staff_digests, public.avto_internal_secrets from anon, authenticated;
grant all on table public.service_reminders, public.staff_digests, public.avto_internal_secrets to service_role;

commit;
