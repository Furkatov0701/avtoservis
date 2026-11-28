-- Daily Telegram reminders: every day at 09:00 Tashkent time (04:00 UTC) the
-- database asks the telegram-bot Edge Function to send due reminders.
-- Run once in Supabase -> SQL Editor, after 202611280001_reminders_and_staff.sql.
-- The secret is read from avto_internal_secrets at run time; nobody copies it.
-- Running this file again replaces the job instead of adding a second one.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

select cron.schedule(
  'avto-reminders',
  '0 4 * * *',
  $job$
  select net.http_post(
    url := 'https://lewojwhdkbarktjhyrbi.supabase.co/functions/v1/telegram-bot',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-avto-cron-secret', (select value from public.avto_internal_secrets where name = 'reminder_cron')
    ),
    body := '{"action":"send-reminders"}'::jsonb,
    timeout_milliseconds := 120000
  );
  $job$
);

select jobname, schedule, active from cron.job where jobname = 'avto-reminders';
