import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

test('PostgreSQL profile policies isolate accounts and deny client privilege escalation', async () => {
  const db = new PGlite();
  const owner = '00000000-0000-4000-8000-000000000001';
  const other = '00000000-0000-4000-8000-000000000002';
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create table auth.users (id uuid primary key, raw_user_meta_data jsonb, phone_confirmed_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
      grant usage on schema auth, public to authenticated, anon, service_role;
      grant execute on function auth.uid() to authenticated;`);
    await db.exec(await readFile(new URL('../supabase/migrations/202611060001_profiles_and_roles.sql', import.meta.url), 'utf8'));
    await db.query(`insert into auth.users values ($1, '{"first_name":"Ali","last_name":"Valiyev","role":"admin"}', now()), ($2, '{"first_name":"Other"}', now())`, [owner, other]);
    assert.equal((await db.query('select role from profiles where id=$1', [owner])).rows[0].role, 'user');
    async function asUser(sql, params = [], role = 'authenticated') {
      await db.exec('begin');
      try {
        await db.query("select set_config('request.jwt.claim.sub', $1, true)", [owner]);
        await db.exec(`set local role ${role}`);
        return await db.query(sql, params);
      } finally { await db.exec('rollback'); }
    }
    assert.deepEqual((await asUser('select id from profiles')).rows, [{ id: owner }]);
    assert.equal((await asUser('update profiles set first_name=$1 where id=$2 returning first_name', ['Changed', owner])).rows[0].first_name, 'Changed');
    assert.equal((await asUser('update profiles set first_name=$1 where id=$2 returning id', ['Stolen', other])).rows.length, 0);
    for (const query of ["update profiles set role='admin'", "update profiles set id='00000000-0000-4000-8000-000000000003'", 'delete from profiles', 'insert into profiles(id) values (gen_random_uuid())', 'select avto_create_profile()']) await assert.rejects(asUser(query), /permission denied/);
    await assert.rejects(asUser('select * from profiles', [], 'anon'), /permission denied/);
    // The initial admin script only accepts a verified user and can run once.
    const bootstrap = (await readFile(new URL('../supabase/bootstrap-admin.sql', import.meta.url), 'utf8')).replace(/^\\set.*\n/m, '').replace(/:'admin_user_id'/, `'${owner}'`);
    await db.exec(`update auth.users set phone_confirmed_at=null where id='${owner}'`);
    await assert.rejects(db.exec(bootstrap), /verified phone/); await db.exec('rollback');
    await db.exec(`update auth.users set phone_confirmed_at=now() where id='${owner}'`);
    await db.exec(bootstrap);
    assert.equal((await db.query('select role from profiles where id=$1', [owner])).rows[0].role, 'admin');
    await assert.rejects(db.exec(bootstrap), /admin already exists/); await db.exec('rollback');
    // An admin is still an authenticated browser caller, not a database superuser.
    await assert.rejects(asUser("update profiles set role='user'"), /permission denied/);
    assert.deepEqual((await asUser('select id from profiles')).rows, [{ id: owner }]);
  } finally { await db.close(); }
});

test('phone_normalized matches differently typed numbers without changing stored customer data', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    for (const file of ['202611080001_telegram_customers_and_service_records.sql', '202611080002_service_staff.sql', '202611110001_customer_phone_link.sql']) {
      // PGlite has gen_random_uuid() built in but cannot load the pgcrypto extension.
      await db.exec((await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), 'utf8')).replace('create extension if not exists pgcrypto;', ''));
    }
    await db.exec(`insert into customers(first_name, phone) values ('A', '+998 (90) 123-45-67'), ('B', '90 123 45 67'), ('C', '998931112233'), ('D', '')`);
    const rows = (await db.query('select first_name, phone, phone_normalized from customers order by first_name')).rows;
    assert.deepEqual(rows.map(row => row.phone_normalized), ['998901234567', '998901234567', '998931112233', '']);
    assert.equal(rows[0].phone, '+998 (90) 123-45-67');
    await assert.rejects(db.exec(`update customers set phone_normalized = 'x'`), /can only be updated to DEFAULT|generated/);
    await db.exec(`update customers set phone = '+998 97 000 11 22' where first_name = 'D'`);
    assert.equal((await db.query(`select phone_normalized from customers where first_name = 'D'`)).rows[0].phone_normalized, '998970001122');
  } finally { await db.close(); }
});

test('reminder migration: switches default on, reminders are unique per stage and due date, secret is server-only', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    for (const file of ['202611080001_telegram_customers_and_service_records.sql', '202611080002_service_staff.sql', '202611110001_customer_phone_link.sql', '202611280001_reminders_and_staff.sql']) {
      await db.exec((await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), 'utf8')).replace('create extension if not exists pgcrypto;', ''));
    }
    await db.exec(`insert into telegram_profiles(telegram_user_id) values (5);
      insert into customers(first_name, phone, telegram_user_id) values ('A', '+998901234567', 5);
      insert into service_staff(telegram_user_id, role) values (5, 'admin');
      insert into vehicles(customer_id, model, plate) select id, 'Malibu', '30A123BC' from customers;
      insert into service_records(vehicle_id, service_type, performed_on, next_due_on) select id, 'engine_oil', '2026-01-01', '2026-06-01' from vehicles;`);
    assert.equal((await db.query('select reminders_enabled from customers')).rows[0].reminders_enabled, true);
    assert.equal((await db.query('select digest_enabled from service_staff')).rows[0].digest_enabled, true);
    const record = (await db.query('select id from service_records')).rows[0].id;
    await db.query(`insert into service_reminders(record_id, stage, due_on) values ($1, 'week', '2026-06-01')`, [record]);
    await assert.rejects(db.query(`insert into service_reminders(record_id, stage, due_on) values ($1, 'week', '2026-06-01')`, [record]), /duplicate key/);
    await db.query(`insert into service_reminders(record_id, stage, due_on) values ($1, 'week', '2026-07-01')`, [record]);
    await assert.rejects(db.query(`insert into service_reminders(record_id, stage, due_on) values ($1, 'month', '2026-07-01')`, [record]), /check constraint/);
    const secret = (await db.query(`select value from avto_internal_secrets where name = 'reminder_cron'`)).rows[0].value;
    assert.match(secret, /^[0-9a-f]{64}$/);
    // Running the migration again keeps the secret, so the scheduled job keeps working.
    await db.exec(await readFile(new URL('../supabase/migrations/202611280001_reminders_and_staff.sql', import.meta.url), 'utf8'));
    assert.equal((await db.query(`select value from avto_internal_secrets`)).rows[0].value, secret);
    for (const role of ['anon', 'authenticated']) {
      await db.exec('begin');
      try {
        await db.exec(`set local role ${role}`);
        await assert.rejects(db.query('select value from avto_internal_secrets'), /permission denied/);
      } finally { await db.exec('rollback'); }
    }
    // Deleting a record removes its reminder log.
    await db.exec('delete from service_records');
    assert.equal((await db.query('select count(*)::int as n from service_reminders')).rows[0].n, 0);
  } finally { await db.close(); }
});

test('owner migration: one owner (the first admin), latest record per vehicle and service, server-only view', async () => {
  const db = new PGlite();
  try {
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;');
    for (const file of ['202611080001_telegram_customers_and_service_records.sql', '202611080002_service_staff.sql', '202611110001_customer_phone_link.sql', '202611280001_reminders_and_staff.sql', '202612030001_owner_and_latest_records.sql']) {
      if (file.startsWith('202612')) await db.exec(`insert into telegram_profiles(telegram_user_id, first_name) values (7, 'Ega'), (8, 'Ikkinchi');
        insert into service_staff(telegram_user_id, role, created_at) values (8, 'admin', now()), (7, 'admin', now() - interval '1 day');
        insert into customers(first_name, phone, telegram_user_id) values ('Ali', '+998901234567', 7);
        insert into vehicles(customer_id, model, plate) select id, 'Malibu', '30A123BC' from customers;
        insert into service_records(vehicle_id, service_type, performed_on, next_due_on, created_at) select id, 'engine_oil', '2026-01-01', '2026-06-01', now() - interval '1 hour' from vehicles;
        insert into service_records(vehicle_id, service_type, performed_on, next_due_on) select id, 'engine_oil', '2026-06-01', '2026-12-01' from vehicles;
        insert into service_records(vehicle_id, service_type, performed_on, next_due_on) select id, 'tint', '2026-02-01', null from vehicles;`);
      await db.exec((await readFile(new URL(`../supabase/migrations/${file}`, import.meta.url), 'utf8')).replace('create extension if not exists pgcrypto;', ''));
    }
    assert.deepEqual((await db.query('select telegram_user_id from service_staff where is_owner')).rows, [{ telegram_user_id: 7 }]);
    await assert.rejects(db.exec('update service_staff set is_owner = true where telegram_user_id = 8'), /duplicate key/);
    // Running it again keeps the same single owner.
    await db.exec(await readFile(new URL('../supabase/migrations/202612030001_owner_and_latest_records.sql', import.meta.url), 'utf8'));
    assert.equal((await db.query('select count(*)::int as n from service_staff where is_owner')).rows[0].n, 1);
    const latest = (await db.query('select service_type, next_due_on::text as due, vehicle_model, customer_first_name, customer_telegram_user_id, customer_reminders_enabled from latest_service_records order by service_type')).rows;
    assert.deepEqual(latest, [
      { service_type: 'engine_oil', due: '2026-12-01', vehicle_model: 'Malibu', customer_first_name: 'Ali', customer_telegram_user_id: 7, customer_reminders_enabled: true },
      { service_type: 'tint', due: null, vehicle_model: 'Malibu', customer_first_name: 'Ali', customer_telegram_user_id: 7, customer_reminders_enabled: true },
    ]);
    for (const role of ['anon', 'authenticated']) {
      await db.exec('begin');
      try { await db.exec(`set local role ${role}`); await assert.rejects(db.query('select * from latest_service_records'), /permission denied/); }
      finally { await db.exec('rollback'); }
    }
  } finally { await db.close(); }
});
