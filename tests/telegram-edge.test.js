import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createEdgeHandler, deriveWebhookSecret, digestText, reminderText } from '../supabase/functions/_shared/telegram-edge.js';

const token = '123456:' + 'T'.repeat(30); // Deliberately fake, never sent over the network.
const setupSecret = 'setup-fixture-' + 'Z'.repeat(40);
const url = 'https://project.supabase.co/functions/v1/telegram-bot';
const values = { TELEGRAM_BOT_TOKEN: token, SUPABASE_URL: 'https://project.supabase.co', TELEGRAM_SETUP_SECRET: setupSecret, TELEGRAM_MINI_APP_URL: 'https://example.com/app/', TELEGRAM_BOT_USERNAME: 'urgutservis_bot' };
const update = { update_id: 12, message: { text: '/start', from: { id: 123, is_bot: false }, chat: { id: 123, type: 'private' } } };
const json = data => new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
function fixture(overrides = {}, reply) {
  const calls = [];
  const handler = createEdgeHandler({ env: name => ({ ...values, ...overrides })[name], fetcher: async (target, options) => {
    const method = new URL(target).pathname.split('/').at(-1);
    calls.push({ target, method, body: JSON.parse(options.body), redirect: options.redirect });
    if (reply) return reply(method);
    const result = method === 'getMe' ? { is_bot: true, username: 'urgutservis_bot' } : method === 'getWebhookInfo' ? { url, pending_update_count: 0 } : true;
    return json({ ok: true, result });
  } });
  return { handler, calls };
}
function request(body, headers = {}, requestUrl = url) {
  return new Request(requestUrl, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
}
const adminHeaders = { 'x-avto-setup-secret': setupSecret };

async function signedInitData(user = { id: 456, first_name: 'Ali', username: 'ali' }, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: 'query-id', user: JSON.stringify(user) });
  const dataCheckString = [...params].sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => `${key}=${value}`).join('\n');
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode('WebAppData'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const secret = await crypto.subtle.sign('HMAC', key, encoder.encode(token));
  const checkKey = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', checkKey, encoder.encode(dataCheckString)));
  params.set('hash', Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join(''));
  return params.toString();
}

test('Edge GET reports local configuration without contacting Telegram or exposing a token', async () => {
  const { handler, calls } = fixture();
  const result = await handler(new Request(url));
  assert.equal(result.status, 200);
  const body = await result.text();
  assert.equal(JSON.parse(body).setupEnabled, true); assert.equal(calls.length, 0);
  assert.ok(!body.includes(token) && !body.includes(setupSecret));
  assert.equal((await fixture({ TELEGRAM_BOT_TOKEN: '' }).handler(new Request(url))).status, 503);
});

test('Edge setup requires its own secret; anonymous, JWT-looking and webhook requests cannot configure the bot', async () => {
  const { handler, calls } = fixture();
  for (const headers of [{}, { authorization: 'Bearer fake.service_role.jwt' }, { 'x-avto-setup-secret': 'wrong' }, { 'x-telegram-bot-api-secret-token': setupSecret }]) assert.equal((await handler(request({ action: 'configure' }, headers))).status, 401);
  const disabled = fixture({ TELEGRAM_SETUP_SECRET: '' });
  assert.equal((await disabled.handler(request({ action: 'configure' }, adminHeaders))).status, 401);
  assert.equal(calls.length, 0); assert.equal(disabled.calls.length, 0);
});

test('setup check uses only read-only Telegram calls and returns no raw delivery errors', async () => {
  const { handler, calls } = fixture({}, method => json({ ok: true, result: method === 'getMe' ? { is_bot: true, username: 'urgutservis_bot' } : { url, pending_update_count: 2, last_error_message: `private ${token}` } }));
  const response = await handler(request({ action: 'check' }, adminHeaders));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.webhookMatches, true); assert.equal(data.deliveryErrorPresent, true);
  assert.ok(!JSON.stringify(data).includes(token));
  assert.deepEqual(calls.map(call => call.method), ['getMe', 'getWebhookInfo']);
});

test('configuration uses server URLs and a derived webhook secret, never caller-supplied destinations', async () => {
  const { handler, calls } = fixture();
  const response = await handler(request({ action: 'configure', url: 'https://evil.test', token: 'attacker', drop_pending_updates: true }, adminHeaders, url + '?target=evil'));
  assert.equal(response.status, 200);
  assert.deepEqual(calls.map(call => call.method), ['getMe', 'setMyCommands', 'setChatMenuButton', 'setWebhook']);
  const webhook = calls.at(-1).body;
  assert.equal(webhook.url, url); assert.equal(webhook.drop_pending_updates, false);
  assert.equal(webhook.secret_token, await deriveWebhookSecret(token, url));
  assert.notEqual(webhook.secret_token, token); assert.notEqual(webhook.secret_token, setupSecret);
  assert.equal(calls[2].body.menu_button.web_app.url, values.TELEGRAM_MINI_APP_URL);
  assert.ok(calls.every(call => call.target.startsWith('https://api.telegram.org/bot') && call.redirect === 'error'));
  const result = await response.text(); assert.ok(!result.includes(token) && !result.includes(webhook.secret_token));
});

test('wrong bot identity prevents every configuration mutation', async () => {
  const { handler, calls } = fixture({}, () => json({ ok: true, result: { is_bot: true, username: 'another_bot' } }));
  const response = await handler(request({ action: 'configure' }, adminHeaders));
  assert.equal(response.status, 409); assert.deepEqual(calls.map(call => call.method), ['getMe']);
});

test('missing frontend URL is honest: no Mini App menu or fabricated button', async () => {
  const { handler, calls } = fixture({ TELEGRAM_MINI_APP_URL: '' });
  const configured = await (await handler(request({ action: 'configure' }, adminHeaders))).json();
  assert.equal(configured.miniAppConfigured, false);
  assert.ok(!calls.some(call => call.method === 'setChatMenuButton'));
  const secret = await deriveWebhookSecret(token, url);
  const response = await handler(request(update, { 'x-telegram-bot-api-secret-token': secret }));
  const data = await response.json();
  assert.equal(data.reply_markup, undefined); assert.match(data.text, /tayyorlanmoqda/);
});

test('Edge webhook accepts only its derived secret and supported private updates', async () => {
  const { handler, calls } = fixture();
  const secret = await deriveWebhookSecret(token, url);
  assert.equal((await handler(request(update, { 'x-telegram-bot-api-secret-token': 'wrong' }))).status, 401);
  const response = await handler(request(update, { 'x-telegram-bot-api-secret-token': secret }));
  assert.equal(response.status, 200); assert.equal((await response.json()).reply_markup.inline_keyboard[0][0].web_app.url, values.TELEGRAM_MINI_APP_URL);
  const group = { ...update, message: { ...update.message, chat: { type: 'group', id: -123 } } };
  assert.deepEqual(await (await handler(request(group, { 'x-telegram-bot-api-secret-token': secret }))).json(), { ok: true });
  assert.equal(calls.length, 0);
  const rotated = fixture({ TELEGRAM_BOT_TOKEN: token + 'R' });
  assert.equal((await rotated.handler(request(update, { 'x-telegram-bot-api-secret-token': secret }))).status, 401);
});

test('Edge bounds JSON bodies and rejects invalid paths, methods and setup actions', async () => {
  const { handler, calls } = fixture();
  assert.equal((await handler(new Request(url + '/unexpected'))).status, 404);
  assert.equal((await handler(new Request(url, { method: 'DELETE' }))).status, 405);
  assert.equal((await handler(request('{}', { ...adminHeaders, 'content-type': 'text/plain' }))).status, 415);
  assert.equal((await handler(request('{', adminHeaders))).status, 400);
  assert.equal((await handler(request('x'.repeat(4097), adminHeaders))).status, 413);
  assert.equal((await handler(request({ action: 'sendMessage' }, adminHeaders))).status, 400);
  const secret = await deriveWebhookSecret(token, url);
  assert.equal((await handler(request('{}', { 'x-telegram-bot-api-secret-token': secret }))).status, 400);
  assert.equal((await handler(request('x'.repeat(65537), { 'x-telegram-bot-api-secret-token': secret }))).status, 413);
  assert.equal(calls.length, 0);
});

test('Telegram API failures do not leak request URLs or credentials', async () => {
  for (const reply of [() => { throw new Error(`Request failed: https://api.telegram.org/bot${token}/getMe`); }, () => json({ ok: false, description: `private ${token}` }), () => new Response('not-json')]) {
    const { handler } = fixture({}, reply);
    const response = await handler(request({ action: 'configure' }, adminHeaders));
    assert.equal(response.status, 502);
    const body = await response.text(); assert.ok(!body.includes(token) && !body.includes('https://'));
  }
});

test('only the Supabase dashboard origin receives setup CORS permissions', async () => {
  const { handler } = fixture();
  const allowed = await handler(new Request(url, { method: 'OPTIONS', headers: { origin: 'https://supabase.com' } }));
  assert.equal(allowed.status, 204); assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://supabase.com');
  const denied = await handler(new Request(url, { method: 'OPTIONS', headers: { origin: 'https://evil.test' } }));
  assert.equal(denied.status, 403); assert.equal(denied.headers.get('access-control-allow-origin'), null);
});

test('Mini App sessions verify Telegram initData before a server-side profile upsert', async () => {
  const requests = [];
  const { handler } = fixture({ SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' }, async (method) => {
    // This fixture callback only sees Telegram calls; database calls are handled below.
    return json({ ok: true, result: method === 'getMe' ? { is_bot: true, username: 'urgutservis_bot' } : true });
  });
  const databaseHandler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    requests.push({ target, options });
    if (new URL(target).pathname.endsWith('/telegram_profiles')) return new Response('', { status: 201, headers: { 'content-type': 'application/json' } });
    if (new URL(target).pathname.endsWith('/customers') || new URL(target).pathname.endsWith('/service_staff')) return json([]);
    throw new Error('unexpected target');
  } });
  const initData = await signedInitData();
  const response = await databaseHandler(request({ action: 'miniapp-session', initData }, { origin: 'https://example.com' }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, account: 'unlinked', role: 'user', profile: { firstName: 'Ali', lastName: '', username: 'ali' }, customer: null });
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://example.com');
  assert.equal(requests.length, 3);
  assert.match(requests[0].target, /telegram_profiles\?on_conflict=telegram_user_id$/);
  assert.match(requests[1].target, /customers\?telegram_user_id=eq\.456/);
  assert.match(requests[2].target, /service_staff\?telegram_user_id=eq\.456/);
  assert.equal(requests[0].options.headers.authorization, 'Bearer service-role-test-key');
  assert.ok(handler);
});

test('Mini App requests reject altered, expired and unsigned initData before database access', async () => {
  let calls = 0;
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async () => { calls++; return json([]); } });
  const valid = await signedInitData();
  for (const initData of [valid.replace('Ali', 'Vali'), await signedInitData({ id: 9, first_name: 'Old' }, Math.floor(Date.now() / 1000) - 90_000), 'auth_date=1&hash=bad']) {
    assert.equal((await handler(request({ action: 'miniapp-session', initData }))).status, 401);
  }
  assert.equal(calls, 0);
});

test('admin dashboard requires the Telegram profile to be explicitly assigned an admin role', async () => {
  const calls = [];
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    const url = new URL(target); calls.push({ url, options });
    if (url.pathname.endsWith('/telegram_profiles')) return new Response('', { status: 201 });
    if (url.pathname.endsWith('/service_staff')) return json([{ role: 'admin' }]);
    if (url.pathname.endsWith('/customers') && url.searchParams.has('order')) return json([{ id: 'f3aa03a9-8e87-462b-9581-985f4399af6f', first_name: 'Ali', last_name: 'Valiyev', phone: '+998901234567' }]);
    if (url.pathname.endsWith('/customers')) return json([]);
    throw new Error('unexpected target');
  } });
  const response = await handler(request({ action: 'admin-dashboard', initData: await signedInitData() }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).customers[0].first_name, 'Ali');
  assert.equal(calls.length, 4);
});

test('admin vehicle routes validate the selected customer before any database mutation', async () => {
  const calls = [];
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async target => {
    const url = new URL(target); calls.push(url.pathname);
    if (url.pathname.endsWith('/telegram_profiles')) return new Response('', { status: 201 });
    if (url.pathname.endsWith('/service_staff')) return json([{ role: 'admin' }]);
    if (url.pathname.endsWith('/customers')) return json([]);
    throw new Error('vehicles must not be requested');
  } });
  const response = await handler(request({ action: 'admin-create-vehicle', initData: await signedInitData(), customerId: 'not-a-uuid', vehicle: { model: 'Cobalt', plate: '01 A 123 BC' } }));
  assert.equal(response.status, 400);
  // The Telegram profile can be verified and updated, but invalid input never reaches vehicles.
  assert.deepEqual(calls, ['/rest/v1/telegram_profiles', '/rest/v1/customers', '/rest/v1/service_staff']);
});

test('generated dashboard entry registers a working handler using the Deno adapter', async () => {
  const previous = globalThis.Deno; let registered;
  globalThis.Deno = { env: { get: name => values[name] }, serve: handler => { registered = handler; } };
  try {
    const source = await readFile(new URL('../supabase/dashboard/telegram-bot.ts', import.meta.url), 'utf8');
    await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
    assert.equal(typeof registered, 'function');
    assert.equal((await registered(new Request(url))).status, 200);
    assert.equal((await registered(request(update))).status, 401);
  } finally { if (previous === undefined) delete globalThis.Deno; else globalThis.Deno = previous; }
  const config = await readFile(new URL('../supabase/config.toml', import.meta.url), 'utf8');
  assert.match(config, /\[functions\.telegram-bot\]\s*verify_jwt = false/);
});

// In-memory PostgREST stand-in for the linking and profile tests. It records every
// request so tests can assert exactly which writes happened.
function fakeDatabase({ admin = false, customers = [] } = {}) {
  const state = { customers: customers.map(row => ({ ...row })), requests: [] };
  const digits = phone => { const d = (phone || '').replace(/\D/g, ''); return /^\d{9}$/.test(d) ? `998${d}` : d; };
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    const url = new URL(target); const method = options.method; const body = options.body ? JSON.parse(options.body) : null;
    state.requests.push({ path: url.pathname, search: url.search, method, body });
    if (url.pathname.endsWith('/telegram_profiles')) return new Response('', { status: 201 });
    if (url.pathname.endsWith('/service_staff')) return json(admin ? [{ role: 'admin' }] : []);
    if (url.pathname.endsWith('/customers')) {
      const filters = [...url.searchParams].filter(([key]) => !['select', 'limit', 'order', 'on_conflict'].includes(key));
      const matches = row => filters.every(([key, value]) => {
        const actual = key === 'phone_normalized' ? digits(row.phone) : row[key];
        if (value === 'is.null') return actual === null || actual === undefined;
        return String(actual) === value.replace(/^eq\./, '');
      });
      if (method === 'GET') return json(state.customers.filter(matches).slice(0, Number(url.searchParams.get('limit')) || undefined).map(row => ({ ...row, phone_normalized: digits(row.phone) })));
      if (method === 'POST') { const created = body.map(row => ({ id: `00000000-0000-4000-8000-00000000000${state.customers.length + 1}`, telegram_user_id: null, last_name: '', ...row })); state.customers.push(...created); return json(created); }
      if (method === 'PATCH') { const changed = state.customers.filter(matches); changed.forEach(row => Object.assign(row, body)); return json(changed); }
    }
    throw new Error(`unexpected ${method} ${url.pathname}`);
  } });
  return { handler, state };
}
const contactUpdate = (contact, from = { id: 456, is_bot: false, first_name: 'Ali' }) => ({ update_id: 99, message: { message_id: 5, from, chat: { id: from.id, type: 'private' }, contact } });
const writes = state => state.requests.filter(item => item.method !== 'GET' && !item.path.endsWith('/telegram_profiles'));

test('a shared contact links only the sender’s own Uzbek number to the matching unlinked customer card', async () => {
  const secret = await deriveWebhookSecret(token, url);
  const headers = { 'x-telegram-bot-api-secret-token': secret };
  const card = { id: 'f3aa03a9-8e87-462b-9581-985f4399af6f', first_name: 'Ali', last_name: 'Valiyev', phone: '+998 (90) 123-45-67', telegram_user_id: null };
  // Someone else's contact never touches the database.
  const foreign = fakeDatabase({ customers: [card] });
  const rejected = await (await foreign.handler(request(contactUpdate({ user_id: 777, phone_number: '998901234567' }), headers))).json();
  assert.match(rejected.text, /o‘zingizning/); assert.equal(foreign.state.requests.length, 0);
  // Non-Uzbek numbers are refused before any database access.
  const abroad = fakeDatabase({ customers: [card] });
  assert.match((await (await abroad.handler(request(contactUpdate({ user_id: 456, phone_number: '+7 999 123 45 67' }), headers))).json()).text, /\+998/);
  assert.equal(abroad.state.requests.length, 0);
  // A forged contact without the webhook secret is rejected.
  assert.equal((await foreign.handler(request(contactUpdate({ user_id: 456, phone_number: '998901234567' })))).status, 401);
  // The real owner links the admin-created card atomically.
  const own = fakeDatabase({ customers: [card] });
  const linked = await (await own.handler(request(contactUpdate({ user_id: 456, phone_number: '+998901234567' }), headers))).json();
  assert.match(linked.text, /tasdiqlandi/); assert.equal(linked.reply_markup.inline_keyboard[0][0].web_app.url, values.TELEGRAM_MINI_APP_URL);
  assert.equal(own.state.customers[0].telegram_user_id, 456);
  const [patch] = writes(own.state);
  assert.equal(patch.method, 'PATCH'); assert.match(patch.search, /telegram_user_id=is\.null/); assert.deepEqual(patch.body, { telegram_user_id: 456 });
});

test('contact linking never takes over a card claimed by another Telegram account and creates a card for new customers', async () => {
  const secret = await deriveWebhookSecret(token, url);
  const headers = { 'x-telegram-bot-api-secret-token': secret };
  const claimed = fakeDatabase({ customers: [{ id: 'f3aa03a9-8e87-462b-9581-985f4399af6f', first_name: 'Vali', phone: '+998901234567', telegram_user_id: 111 }] });
  assert.match((await (await claimed.handler(request(contactUpdate({ user_id: 456, phone_number: '998901234567' }), headers))).json()).text, /administratoriga/);
  assert.equal(writes(claimed.state).length, 0); assert.equal(claimed.state.customers[0].telegram_user_id, 111);
  const fresh = fakeDatabase();
  const reply = await (await fresh.handler(request(contactUpdate({ user_id: 456, phone_number: '998935554433' }, { id: 456, is_bot: false, first_name: 'Sardor', last_name: 'Karimov' }), headers))).json();
  assert.match(reply.text, /tasdiqlandi/);
  assert.deepEqual(writes(fresh.state).map(item => item.body), [[{ telegram_user_id: 456, first_name: 'Sardor', last_name: 'Karimov', phone: '+998935554433' }]]);
  // A linked customer may replace their own number, but not with a number on another card.
  const moving = fakeDatabase({ customers: [{ id: 'a1aa03a9-8e87-462b-9581-985f4399af6f', first_name: 'Sardor', phone: '+998935554433', telegram_user_id: 456 }, { id: 'b2aa03a9-8e87-462b-9581-985f4399af6f', first_name: 'Vali', phone: '+998901234567', telegram_user_id: null }] });
  assert.match((await (await moving.handler(request(contactUpdate({ user_id: 456, phone_number: '998901234567' }), headers))).json()).text, /administratoriga/);
  assert.equal(writes(moving.state).length, 0);
  assert.match((await (await moving.handler(request(contactUpdate({ user_id: 456, phone_number: '998977776655' }), headers))).json()).text, /yangilandi/);
  assert.equal(moving.state.customers[0].phone, '+998977776655');
  // Database failures still answer 200 so Telegram does not retry forever.
  const offline = createEdgeHandler({ env: name => values[name], fetcher: async () => { throw new Error('no database'); } });
  const failed = await offline(request(contactUpdate({ user_id: 456, phone_number: '998901234567' }), headers));
  assert.equal(failed.status, 200); assert.match((await failed.json()).text, /qayta urinib/);
});

test('admins must give a valid unique phone when adding a customer; it is stored in one canonical format', async () => {
  const initData = await signedInitData();
  const db = fakeDatabase({ admin: true, customers: [{ id: 'f3aa03a9-8e87-462b-9581-985f4399af6f', first_name: 'Ali', phone: '90 123 45 67', telegram_user_id: null }] });
  for (const customer of [{ firstName: 'Vali' }, { firstName: 'Vali', phone: '12345' }, { firstName: '', phone: '+998931112233' }]) {
    assert.equal((await db.handler(request({ action: 'admin-create-customer', initData, customer }))).status, 400);
  }
  const duplicate = await db.handler(request({ action: 'admin-create-customer', initData, customer: { firstName: 'Vali', phone: '+998 (90) 123-45-67' } }));
  assert.equal(duplicate.status, 409); assert.equal((await duplicate.json()).error, 'customer_exists');
  const created = await (await db.handler(request({ action: 'admin-create-customer', initData, customer: { firstName: ' Vali ', lastName: 'Aliyev', phone: '93 111 22 33' } }))).json();
  assert.deepEqual({ ...created.customer, id: undefined }, { id: undefined, firstName: 'Vali', lastName: 'Aliyev', phone: '+998931112233', remindersEnabled: true });
  const list = await (await db.handler(request({ action: 'admin-dashboard', initData }))).json();
  assert.ok(list.customers.every(customer => typeof customer.linked === 'boolean' && !('telegram_user_id' in customer)));
  // Customers cannot use admin actions.
  const user = fakeDatabase();
  assert.equal((await user.handler(request({ action: 'admin-create-customer', initData, customer: { firstName: 'X', phone: '+998931112233' } }))).status, 403);
});

test('customers edit only their own name; the verified phone cannot be changed from the Mini App', async () => {
  const initData = await signedInitData();
  const unlinked = fakeDatabase();
  assert.equal((await unlinked.handler(request({ action: 'customer-update-profile', initData, profile: { firstName: 'Ali' } }))).status, 403);
  const db = fakeDatabase({ customers: [{ id: 'f3aa03a9-8e87-462b-9581-985f4399af6f', first_name: 'Ali', last_name: '', phone: '+998901234567', telegram_user_id: 456 }, { id: 'b2aa03a9-8e87-462b-9581-985f4399af6f', first_name: 'Other', phone: '+998931112233', telegram_user_id: 999 }] });
  assert.equal((await db.handler(request({ action: 'customer-update-profile', initData, profile: { firstName: '  ' } }))).status, 400);
  const response = await (await db.handler(request({ action: 'customer-update-profile', initData, profile: { firstName: 'Alisher', lastName: 'Valiyev', phone: '+998000000000' }, customerId: 'b2aa03a9-8e87-462b-9581-985f4399af6f' }))).json();
  assert.equal(response.customer.firstName, 'Alisher'); assert.equal(response.customer.phone, '+998901234567');
  assert.equal(db.state.customers[1].first_name, 'Other');
  const [patch] = writes(db.state);
  assert.match(patch.search, /id=eq\.f3aa03a9/); assert.deepEqual(patch.body, { first_name: 'Alisher', last_name: 'Valiyev' });
});

test('tire records store each wheel’s next date and reject invalid wheel data', async () => {
  const initData = await signedInitData();
  const vehicleId = 'c3aa03a9-8e87-462b-9581-985f4399af6f';
  const inserted = [];
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    const path = new URL(target).pathname;
    if (path.endsWith('/telegram_profiles')) return new Response('', { status: 201 });
    if (path.endsWith('/service_staff')) return json([{ role: 'admin' }]);
    if (path.endsWith('/customers')) return json([]);
    if (path.endsWith('/vehicles')) return json([{ id: vehicleId, customer_id: 'f3aa03a9-8e87-462b-9581-985f4399af6f', make: 'Chevrolet', model: 'Malibu 2', plate: '30UUU111' }]);
    if (path.endsWith('/service_records')) { const rows = JSON.parse(options.body); inserted.push(rows[0]); return json(rows); }
    throw new Error('unexpected target');
  } });
  const save = record => handler(request({ action: 'admin-create-service-record', initData, vehicleId, record }));
  for (const tirePositions of [[], 'x', { front_left: '2026-13-40' }, { front_left: '2026-04-01' }]) {
    assert.equal((await save({ serviceType: 'tires', performedOn: '2026-05-01', tirePositions })).status, 400);
  }
  assert.equal(inserted.length, 0);
  assert.equal((await save({ serviceType: 'tires', performedOn: '2026-05-01', tirePositions: { front_left: '2026-09-25', rear_right: '2026-09-20', extra: '2026-01-01' } })).status, 200);
  assert.deepEqual(inserted[0].tire_positions, { front_left: '2026-09-25', front_right: null, rear_left: null, rear_right: '2026-09-20' });
  assert.equal(inserted[0].next_due_on, '2026-09-20');
  assert.equal((await save({ serviceType: 'tint', performedOn: '2026-05-01', nextDueOn: '2026-11-10', tirePositions: { front_left: '2026-09-25' } })).status, 200);
  assert.equal(inserted[1].tire_positions, null); assert.equal(inserted[1].next_due_on, '2026-11-10');
});

// Stand-in for the latest_service_records view (the real view is checked against PostgreSQL in rls.test.js):
// newest record per vehicle and service, due-date filters, flat car and customer columns, paging.
function fakeLatestView(records, url) {
  const latest = new Map();
  for (const r of [...records].sort((a, b) => b.performed_on.localeCompare(a.performed_on) || String(b.created_at || '').localeCompare(String(a.created_at || '')))) {
    if (!latest.has(`${r.vehicle_id}:${r.service_type}`)) latest.set(`${r.vehicle_id}:${r.service_type}`, r);
  }
  const filters = url.searchParams.getAll('next_due_on');
  const rows = [...latest.values()].filter(r => filters.every(f => r.next_due_on && (f.startsWith('gte.') ? r.next_due_on >= f.slice(4) : r.next_due_on <= f.slice(4))))
    .sort((a, b) => a.next_due_on.localeCompare(b.next_due_on) || a.id.localeCompare(b.id))
    .map(r => { const v = r.vehicles || {}; const c = v.customers || {}; return { id: r.id, vehicle_id: r.vehicle_id, service_type: r.service_type, performed_on: r.performed_on, next_due_on: r.next_due_on, vehicle_make: v.make, vehicle_model: v.model, vehicle_plate: v.plate, customer_id: c.id, customer_first_name: c.first_name, customer_last_name: c.last_name, customer_phone: c.phone, customer_telegram_user_id: c.telegram_user_id ?? null, customer_reminders_enabled: c.reminders_enabled ?? true }; });
  const offset = Number(url.searchParams.get('offset')) || 0;
  return rows.slice(offset, offset + (Number(url.searchParams.get('limit')) || rows.length));
}

test('admin overview counts only the latest record per vehicle and service and is admin-only', async () => {
  const initData = await signedInitData();
  const day = offset => new Date(Date.now() + 5 * 3600 * 1000 + offset * 86400000).toISOString().slice(0, 10);
  const owner = { id: 'f3aa03a9-8e87-462b-9581-985f4399af6f', first_name: 'Ali', last_name: 'Valiyev', phone: '+998901234567' };
  const vehicle = { id: 'c3aa03a9-8e87-462b-9581-985f4399af6f', model: 'Malibu 2', make: 'Chevrolet', plate: '30UUU111', customers: owner };
  const records = [
    { id: 'r1', vehicle_id: vehicle.id, service_type: 'engine_oil', performed_on: day(-30), next_due_on: day(-8), vehicles: vehicle },
    { id: 'r2', vehicle_id: vehicle.id, service_type: 'tires', performed_on: day(-10), next_due_on: day(5), vehicles: vehicle },
    { id: 'r3', vehicle_id: vehicle.id, service_type: 'tint', performed_on: day(-5), next_due_on: day(60), vehicles: vehicle },
    // Superseded: an older oil record that was overdue must not be counted again.
    { id: 'r0', vehicle_id: vehicle.id, service_type: 'engine_oil', performed_on: day(-200), next_due_on: day(-100), vehicles: vehicle },
  ];
  const seen = [];
  const handler = admin => createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    const url = new URL(target); const path = url.pathname;
    seen.push(`${options.method} ${path}${url.searchParams.has('telegram_user_id') ? ' (actor)' : ''}`);
    if (path.endsWith('/telegram_profiles')) return new Response('', { status: 201 });
    if (path.endsWith('/service_staff')) return json(admin ? [{ role: 'admin' }] : []);
    if (path.endsWith('/customers') && options.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-range': '0-0/2' } });
    if (path.endsWith('/customers')) return json([]);
    if (path.endsWith('/latest_service_records')) return json(fakeLatestView(records, url));
    throw new Error('unexpected target');
  } });
  assert.equal((await handler(false)(request({ action: 'admin-overview', initData }))).status, 403);
  const data = await (await handler(true)(request({ action: 'admin-overview', initData }))).json();
  assert.deepEqual(data.stats, { customers: 2, thisWeek: 1, overdue: 1 });
  assert.deepEqual(data.due.map(item => [item.id, item.days]), [['r1', -8], ['r2', 5]]);
  assert.equal(data.due[0].customer.first_name, 'Ali');
  // The customer count is a HEAD request: no customer rows are downloaded.
  assert.equal(seen.includes('GET /rest/v1/customers'), false);
  assert.equal(seen.includes('HEAD /rest/v1/customers'), true);
});

test('long lists are read page by page, because Supabase returns at most 1000 rows per request', async () => {
  const initData = await signedInitData();
  const all = Array.from({ length: 2345 }, (_, i) => ({ id: `id-${String(i).padStart(5, '0')}`, first_name: 'M', last_name: '', phone: '', telegram_user_id: null, created_at: '2026-01-01' }));
  const pages = [];
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    const url = new URL(target); const path = url.pathname;
    if (path.endsWith('/telegram_profiles')) return new Response('', { status: 201 });
    if (path.endsWith('/service_staff')) return json([{ role: 'admin' }]);
    if (url.searchParams.has('telegram_user_id')) return json([]);
    const limit = Math.min(Number(url.searchParams.get('limit')) || 1000, 1000); const offset = Number(url.searchParams.get('offset')) || 0;
    pages.push(offset);
    return json(all.slice(offset, offset + limit));
  } });
  const data = await (await handler(request({ action: 'admin-dashboard', initData }))).json();
  assert.equal(data.customers.length, 2345);
  assert.deepEqual(pages, [0, 1000, 2000]);
  assert.equal(new Set(data.customers.map(row => row.id)).size, 2345);
});

function adminRecordFixture(existingRecord) {
  const writes = [];
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    const url = new URL(target); const path = url.pathname;
    if (path.endsWith('/telegram_profiles')) return new Response('', { status: 201 });
    if (path.endsWith('/service_staff')) return json([{ role: 'admin' }]);
    if (path.endsWith('/customers')) return json([]);
    if (path.endsWith('/vehicles') && options.method === 'GET') return json([{ id: 'c3aa03a9-8e87-462b-9581-985f4399af6f', customer_id: 'f3aa03a9-8e87-462b-9581-985f4399af6f', make: 'Chevrolet', model: 'Tico', plate: '30A123BC' }]);
    if (path.endsWith('/vehicles')) { const rows = JSON.parse(options.body); writes.push({ method: 'POST', table: 'vehicles', body: rows[0] }); return json(rows.map(row => ({ id: 'd4aa03a9-8e87-462b-9581-985f4399af6f', ...row }))); }
    if (path.endsWith('/service_records') && options.method === 'GET') return json(existingRecord ? [existingRecord] : []);
    if (path.endsWith('/service_records')) { const body = options.body ? JSON.parse(options.body) : null; writes.push({ method: options.method, search: url.search, body }); return options.method === 'DELETE' ? new Response(null, { status: 204 }) : json([{ id: existingRecord?.id || 'new', ...(Array.isArray(body) ? body[0] : body) }]); }
    throw new Error(`unexpected ${options.method} ${path}`);
  } });
  return { handler, writes };
}

test('vehicles: names are capitalised, plates need a 2-digit region and 6 characters, years start at 1980', async () => {
  const initData = await signedInitData();
  const customerId = 'f3aa03a9-8e87-462b-9581-985f4399af6f';
  const { handler, writes } = adminRecordFixture();
  const create = vehicle => handler(request({ action: 'admin-create-vehicle', initData, customerId, vehicle }));
  for (const vehicle of [
    { make: 'daewoo', model: 'tico', plate: '11 111111111111111' },
    { make: 'daewoo', model: 'tico', plate: '3 A123BC' },
    { make: 'daewoo', model: 'tico', plate: '30 A123BC', productionYear: 1979 },
    { make: 'daewoo', model: 'tico', plate: '30 A123BC', productionYear: new Date().getFullYear() + 2 },
  ]) assert.equal((await create(vehicle)).status, 400);
  assert.equal(writes.length, 0);
  const response = await (await create({ make: 'chevrolet', model: 'malibu 2', plate: '30 a 123 bc', productionYear: 1980 })).json();
  assert.deepEqual(writes[0].body, { customer_id: customerId, make: 'Chevrolet', model: 'Malibu 2', plate: '30A123BC', production_year: 1980 });
  assert.equal(response.vehicle.plate, '30A123BC');
});

test('admins can correct or delete a mistaken record; kilometres are kept only for tires and engine oil', async () => {
  const initData = await signedInitData();
  const recordId = 'e5aa03a9-8e87-462b-9581-985f4399af6f';
  const tires = adminRecordFixture({ id: recordId, vehicle_id: 'c3aa03a9-8e87-462b-9581-985f4399af6f', service_type: 'tires' });
  const update = record => tires.handler(request({ action: 'admin-update-service-record', initData, recordId, record }));
  assert.equal((await update({ performedOn: '2026-11-11', tirePositions: { front_left: '2026-11-01' } })).status, 400);
  assert.equal((await update({ performedOn: '2026-11-11', odometerKm: 9999, notes: 'old ong yangi', tirePositions: { front_left: '2027-05-10', front_right: '2027-03-01', rear_left: '', rear_right: '' } })).status, 200);
  assert.deepEqual(tires.writes.at(-1), { method: 'PATCH', search: `?id=eq.${recordId}`, body: { performed_on: '2026-11-11', next_due_on: '2027-03-01', odometer_km: 9999, notes: 'Old ong yangi', tire_positions: { front_left: '2027-05-10', front_right: '2027-03-01', rear_left: null, rear_right: null } } });
  assert.equal((await tires.handler(request({ action: 'admin-delete-service-record', initData, recordId }))).status, 200);
  assert.equal(tires.writes.at(-1).method, 'DELETE');
  // Tint ignores kilometres even if they are sent.
  const tint = adminRecordFixture({ id: recordId, vehicle_id: 'c3aa03a9-8e87-462b-9581-985f4399af6f', service_type: 'tint' });
  await tint.handler(request({ action: 'admin-update-service-record', initData, recordId, record: { performedOn: '2026-11-11', nextDueOn: '2027-11-11', odometerKm: 85000 } }));
  assert.equal(tint.writes.at(-1).body.odometer_km, null);
  const created = adminRecordFixture();
  await created.handler(request({ action: 'admin-create-service-record', initData, vehicleId: 'c3aa03a9-8e87-462b-9581-985f4399af6f', record: { serviceType: 'antifreeze', performedOn: '2026-11-11', odometerKm: 85000 } }));
  assert.equal(created.writes.at(-1).body[0].odometer_km, null);
  // Unknown records and customers are refused.
  const missing = adminRecordFixture(null);
  assert.equal((await missing.handler(request({ action: 'admin-delete-service-record', initData, recordId }))).status, 404);
  assert.equal((await missing.handler(request({ action: 'admin-delete-service-record', initData, recordId: 'nope' }))).status, 400);
});

// Generic fake for the edit/delete actions: records every write and answers from small tables.
function editFixture({ admin = false, customer = null, vehicles = [], customers = [] } = {}) {
  const writes = [];
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    const url = new URL(target); const path = url.pathname; const params = url.searchParams;
    const body = options.body ? JSON.parse(options.body) : null;
    if (path.endsWith('/telegram_profiles')) return new Response('', { status: 201 });
    if (path.endsWith('/service_staff')) return json(admin ? [{ role: 'admin' }] : []);
    const pick = (rows, owner) => rows.filter(row => (!params.get('id') || (params.get('id').startsWith('eq.') ? `eq.${row.id}` === params.get('id') : `neq.${row.id}` !== params.get('id')))
      && (!owner || !params.get(owner) || `eq.${row[owner]}` === params.get(owner)));
    if (path.endsWith('/customers') && options.method === 'GET') {
      if (params.get('telegram_user_id')) return json(customer ? [customer] : []);
      return json(pick(customers).filter(row => !params.get('phone_normalized') || `eq.${row.phone_normalized}` === params.get('phone_normalized')));
    }
    const table = path.endsWith('/customers') ? customers : path.endsWith('/vehicles') ? vehicles : null;
    if (!table) throw new Error(`unexpected ${options.method} ${path}`);
    const rows = pick(table, 'customer_id');
    if (options.method === 'GET') return json(rows);
    writes.push({ method: options.method, table: path.split('/').at(-1), search: decodeURIComponent(url.search), body });
    return json(rows.map(row => ({ ...row, ...(body || {}) })));
  } });
  return { handler, writes };
}

const ownId = 'a1aa03a9-8e87-462b-9581-985f4399af6f';
const otherId = 'b2aa03a9-8e87-462b-9581-985f4399af6f';
const carId = 'c3aa03a9-8e87-462b-9581-985f4399af6f';

test('admins correct or delete a vehicle; the same plate and year rules apply', async () => {
  const initData = await signedInitData();
  const vehicles = [{ id: carId, customer_id: ownId, make: 'Daewoo', model: 'Tico', plate: '30A123BC', production_year: 2001, service_records: [{ id: 'r1' }] }];
  assert.equal((await editFixture({ vehicles }).handler(request({ action: 'admin-update-vehicle', initData, vehicleId: carId, vehicle: { model: 'Tico', plate: '30A123BC' } }))).status, 403);
  const { handler, writes } = editFixture({ admin: true, vehicles });
  const update = vehicle => handler(request({ action: 'admin-update-vehicle', initData, vehicleId: carId, vehicle }));
  assert.equal((await update({ model: 'Tico', plate: '3A123BC' })).status, 400);
  assert.equal((await update({ model: 'Tico', plate: '30A123BC', productionYear: 1979 })).status, 400);
  assert.equal((await handler(request({ action: 'admin-update-vehicle', initData, vehicleId: 'nope', vehicle: { model: 'Tico', plate: '30A123BC' } }))).status, 400);
  assert.equal(writes.length, 0);
  const data = await (await update({ make: 'chevrolet', model: 'damas', plate: '01 b 777 aa', productionYear: 2015 })).json();
  assert.deepEqual(writes[0], { method: 'PATCH', table: 'vehicles', search: `?id=eq.${carId}`, body: { make: 'Chevrolet', model: 'Damas', plate: '01B777AA', production_year: 2015 } });
  assert.equal(data.vehicle.plate, '01B777AA');
  assert.equal((await handler(request({ action: 'admin-delete-vehicle', initData, vehicleId: carId }))).status, 200);
  assert.deepEqual([writes[1].method, writes[1].search], ['DELETE', `?id=eq.${carId}`]);
  assert.equal((await editFixture({ admin: true }).handler(request({ action: 'admin-delete-vehicle', initData, vehicleId: carId }))).status, 404);
});

test('customers correct only their own vehicles and delete only ones without service history', async () => {
  const initData = await signedInitData();
  const customer = { id: ownId, first_name: 'Ali', last_name: '', phone: '+998901234567' };
  const own = { id: carId, customer_id: ownId, make: 'Daewoo', model: 'Tico', plate: '30A123BC', production_year: null, service_records: [] };
  const vehicle = { make: 'kia', model: 'k5', plate: '30a123bc' };
  assert.equal((await editFixture({ vehicles: [own] }).handler(request({ action: 'customer-update-vehicle', initData, vehicleId: carId, vehicle }))).status, 403);
  const mine = editFixture({ customer, vehicles: [own] });
  assert.equal((await mine.handler(request({ action: 'customer-update-vehicle', initData, vehicleId: carId, vehicle }))).status, 200);
  assert.deepEqual(mine.writes[0], { method: 'PATCH', table: 'vehicles', search: `?id=eq.${carId}&customer_id=eq.${ownId}`, body: { make: 'Kia', model: 'K5', plate: '30A123BC', production_year: null } });
  // Someone else's vehicle is invisible: the owner filter returns nothing.
  const foreign = editFixture({ customer, vehicles: [{ ...own, customer_id: otherId }] });
  assert.equal((await foreign.handler(request({ action: 'customer-update-vehicle', initData, vehicleId: carId, vehicle }))).status, 404);
  assert.equal((await foreign.handler(request({ action: 'customer-delete-vehicle', initData, vehicleId: carId }))).status, 404);
  assert.equal(foreign.writes.length, 1); // only the refused PATCH, which matched no row
  const withHistory = editFixture({ customer, vehicles: [{ ...own, service_records: [{ id: 'r1' }] }] });
  const refused = await withHistory.handler(request({ action: 'customer-delete-vehicle', initData, vehicleId: carId }));
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'vehicle_has_records');
  assert.equal(withHistory.writes.length, 0);
  assert.equal((await mine.handler(request({ action: 'customer-delete-vehicle', initData, vehicleId: carId }))).status, 200);
  assert.deepEqual([mine.writes[1].method, mine.writes[1].search], ['DELETE', `?id=eq.${carId}&customer_id=eq.${ownId}`]);
});

test('admins correct or delete a customer; phones stay unique and Telegram ids stay on the server', async () => {
  const initData = await signedInitData();
  const customers = [
    { id: ownId, first_name: 'Ali', last_name: 'Valiyev', phone: '+998901234567', phone_normalized: '998901234567', telegram_user_id: 777 },
    { id: otherId, first_name: 'Vali', last_name: '', phone: '+998911111111', phone_normalized: '998911111111', telegram_user_id: null },
  ];
  assert.equal((await editFixture({ customers }).handler(request({ action: 'admin-delete-customer', initData, customerId: ownId }))).status, 403);
  const { handler, writes } = editFixture({ admin: true, customers });
  const update = customer => handler(request({ action: 'admin-update-customer', initData, customerId: ownId, customer }));
  assert.equal((await update({ firstName: '', phone: '+998901234567' })).status, 400);
  assert.equal((await update({ firstName: 'Ali', phone: '12345' })).status, 400);
  const taken = await update({ firstName: 'Ali', phone: '+998 91 111 11 11' });
  assert.equal(taken.status, 409);
  assert.equal(writes.length, 0);
  const data = await (await update({ firstName: 'aziz', lastName: 'karimov', phone: '90 123 45 67' })).json();
  assert.deepEqual(writes[0], { method: 'PATCH', table: 'customers', search: `?id=eq.${ownId}`, body: { first_name: 'Aziz', last_name: 'Karimov', phone: '+998901234567' } });
  assert.deepEqual(data.customer, { id: ownId, firstName: 'Aziz', lastName: 'Karimov', phone: '+998901234567', remindersEnabled: true, linked: true });
  assert.equal(JSON.stringify(data).includes('777'), false);
  assert.equal((await handler(request({ action: 'admin-delete-customer', initData, customerId: otherId }))).status, 200);
  assert.deepEqual([writes[1].method, writes[1].search], ['DELETE', `?id=eq.${otherId}`]);
  assert.equal((await editFixture({ admin: true }).handler(request({ action: 'admin-delete-customer', initData, customerId: ownId }))).status, 404);
  assert.equal((await handler(request({ action: 'admin-delete-customer', initData, customerId: 'x' }))).status, 400);
});

// In-memory stand-in for the reminder tables and Telegram's sendMessage.
function reminderFixture({ records = [], staff = [], secret = 'c'.repeat(64), blocked = [], down = [] } = {}) {
  const state = { reminders: [], digests: [], sent: [], patches: [], deletes: [], secretReads: 0, attempts: 0 };
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    const url = new URL(target); const path = url.pathname; const body = options.body ? JSON.parse(options.body) : null;
    if (url.hostname === 'api.telegram.org') {
      state.attempts++;
      if (blocked.includes(body.chat_id)) return new Response(JSON.stringify({ ok: false }), { status: 403 });
      if (down.includes(body.chat_id)) return new Response(JSON.stringify({ ok: false }), { status: 502 });
      state.sent.push(body); return json({ ok: true, result: { message_id: 1 } });
    }
    if (path.endsWith('/avto_internal_secrets')) { state.secretReads++; return json(secret ? [{ value: secret }] : []); }
    if (path.endsWith('/latest_service_records')) return json(fakeLatestView(records, url));
    if (path.endsWith('/service_staff')) return json(staff.filter(row => row.digest_enabled !== false).map(row => ({ telegram_user_id: row.telegram_user_id })));
    const claim = (table, keyOf) => {
      if (options.method === 'PATCH') { state.patches.push(`${path.split('/').at(-1)}${decodeURIComponent(url.search)}`); return new Response(null, { status: 204 }); }
      if (options.method === 'DELETE') { const query = decodeURIComponent(url.search); state.deletes.push(`${path.split('/').at(-1)}${query}`); table.splice(0, table.length, ...table.filter(row => !query.includes(String(row.record_id ?? row.telegram_user_id)))); return new Response(null, { status: 204 }); }
      const fresh = body.filter(row => !table.some(old => keyOf(old) === keyOf(row)));
      table.push(...fresh); return json(fresh);
    };
    if (path.endsWith('/service_reminders')) return claim(state.reminders, row => `${row.record_id}:${row.stage}:${row.due_on}`);
    if (path.endsWith('/staff_digests')) return claim(state.digests, row => `${row.telegram_user_id}:${row.sent_on}`);
    throw new Error(`unexpected ${options.method} ${path}`);
  } });
  const run = (headers = { 'x-avto-cron-secret': secret }) => handler(request({ action: 'send-reminders' }, headers));
  return { run, state };
}
const tashkentDay = offset => new Date(Date.now() + 5 * 3600 * 1000 + offset * 86400000).toISOString().slice(0, 10);
const owner = (id, extra = {}) => ({ id: `cust-${id}`, first_name: 'Ali', last_name: 'Valiyev', phone: '+998901234567', telegram_user_id: id, reminders_enabled: true, ...extra });
const rec = (id, type, due, customer, vehicleId = 'v1', performed = tashkentDay(-180)) => ({ id, vehicle_id: vehicleId, service_type: type, performed_on: performed, next_due_on: due, created_at: '2026-01-01', vehicles: { make: 'Chevrolet', model: 'Malibu 2', plate: '30A123BC', customers: customer } });

test('reminder job needs the database secret; anyone else is refused before any message', async () => {
  const records = [rec('r1', 'engine_oil', tashkentDay(3), owner(501))];
  const { run, state } = reminderFixture({ records });
  assert.equal((await run({ 'x-avto-cron-secret': 'wrong' })).status, 401);
  assert.equal((await run({})).status, 401); // no header: treated as a webhook without its secret
  assert.equal((await reminderFixture({ records, secret: null }).run({ 'x-avto-cron-secret': '' })).status, 401);
  assert.equal(state.sent.length, 0);
});

test('customers get one message a week before and one the day before; never twice, never when switched off', async () => {
  const ali = owner(501);
  const records = [
    rec('r1', 'engine_oil', tashkentDay(3), ali),
    rec('r2', 'tires', tashkentDay(1), ali),
    rec('old', 'tires', tashkentDay(2), ali, 'v1', tashkentDay(-400)), // older record of the same service: history only
    rec('r3', 'tint', tashkentDay(30), ali), // too far away
    rec('r4', 'antifreeze', tashkentDay(-2), ali), // already overdue: customers are not nagged
    rec('r5', 'engine_oil', tashkentDay(2), owner(502, { reminders_enabled: false }), 'v2'),
    rec('r6', 'engine_oil', tashkentDay(2), owner(null), 'v3'), // never opened the bot
  ];
  const { run, state } = reminderFixture({ records });
  const result = await (await run()).json();
  assert.deepEqual([result.customers, result.admins], [1, 0]);
  assert.equal(state.sent.length, 1);
  assert.equal(state.sent[0].chat_id, 501);
  assert.match(state.sent[0].text, /<b>Balonlar<\/b>\n⏰ Ertaga — /);
  assert.match(state.sent[0].text, /<b>Motor moyi<\/b>\n📅 3 kun qoldi — /);
  assert.match(state.sent[0].text, /Xizmat vaqti keldi/);
  assert.equal(state.sent[0].parse_mode, 'HTML');
  assert.match(state.sent[0].text, /<b>Chevrolet Malibu 2<\/b>  ·  <code>30 A123BC<\/code>/);
  assert.doesNotMatch(state.sent[0].text, /Tonirovka|Antifriz/);
  assert.equal(state.sent[0].text.indexOf('Balonlar') < state.sent[0].text.indexOf('Motor moyi'), true);
  assert.equal(state.sent[0].reply_markup.inline_keyboard[0][0].web_app.url, 'https://example.com/app/');
  assert.deepEqual(state.reminders.map(row => `${row.record_id}:${row.stage}`).sort(), ['r1:week', 'r2:day']);
  // One request marks both reminders of the customer as delivered.
  assert.equal(state.patches.filter(item => item.startsWith('service_reminders')).length, 1);
  assert.match(state.patches[0], /record_id\.eq\.r1,stage\.eq\.week/);
  assert.match(state.patches[0], /record_id\.eq\.r2,stage\.eq\.day/);
  // A second run the same day (or a retried job) sends nothing.
  assert.deepEqual(await (await run()).json().then(data => data.customers), 0);
  assert.equal(state.sent.length, 1);
});

test('the last-day reminder still comes after the week one; a changed due date is reminded again', async () => {
  const ali = owner(501);
  const fixture = reminderFixture({ records: [rec('r1', 'engine_oil', tashkentDay(5), ali)] });
  await fixture.run();
  fixture.state.reminders.push({ record_id: 'r1', stage: 'day', due_on: tashkentDay(1) });
  const moved = reminderFixture({ records: [rec('r1', 'engine_oil', tashkentDay(1), ali)] });
  moved.state.reminders.push(...fixture.state.reminders.filter(row => row.stage === 'week'));
  await moved.run();
  assert.match(moved.state.sent[0].text, /Ertaga/);
  assert.match(fixture.state.sent[0].text, /Xizmat vaqti yaqinlashdi/);
  assert.equal(fixture.state.sent.length, 1);
});

test('a customer who blocked the bot does not stop the others and is not marked delivered', async () => {
  const records = [rec('r1', 'engine_oil', tashkentDay(3), owner(501), 'v1'), rec('r2', 'engine_oil', tashkentDay(3), owner(502), 'v2')];
  const { run, state } = reminderFixture({ records, blocked: [501] });
  const result = await (await run()).json();
  assert.equal(result.customers, 1);
  assert.deepEqual(state.sent.map(item => item.chat_id), [502]);
  assert.equal(state.patches.length, 1);
  assert.match(state.patches[0], /record_id\.eq\.r2/);
  // Blocked is final: the claim stays, nobody retries tomorrow.
  assert.equal(state.deletes.length, 0);
});

test('admins get one morning call list a day, overdue first, with phone numbers; switched-off admins get none', async () => {
  const records = [rec('r1', 'engine_oil', tashkentDay(3), owner(501)), rec('r2', 'tint', tashkentDay(-4), owner(null, { first_name: 'Vali', last_name: '', phone: '+998911112233' }), 'v2')];
  const staff = [{ telegram_user_id: 900 }, { telegram_user_id: 901, digest_enabled: false }];
  const { run, state } = reminderFixture({ records, staff });
  const result = await (await run()).json();
  assert.equal(result.admins, 1);
  const digest = state.sent.find(item => item.chat_id === 900);
  assert.ok(digest);
  assert.equal(state.sent.some(item => item.chat_id === 901), false);
  assert.equal(digest.parse_mode, 'HTML');
  assert.match(digest.text, /Muddati o‘tgan — <b>1<\/b> ta mijoz\n🟡 Shu hafta — <b>1<\/b> ta mijoz/);
  assert.match(digest.text, /MUDDATI O‘TGAN<\/b>\n\n1\. <b>Vali<\/b>\n📞 \+998 91 111 22 33\n🪟 Tonirovka · Malibu 2 — <b>4 kun o‘tdi<\/b>/);
  assert.match(digest.text, /SHU HAFTA<\/b>\n\n2\. <b>Ali Valiyev<\/b>\n📞 \+998 90 123 45 67/);
  await run();
  assert.equal(state.sent.filter(item => item.chat_id === 900).length, 1);
  // Nothing due: no summary at all.
  const quiet = reminderFixture({ records: [rec('r9', 'tint', tashkentDay(60), owner(501))], staff });
  await quiet.run();
  assert.equal(quiet.state.sent.length, 0);
});

// Mini App actions for settings and admin management.
function staffFixture({ admin = true, owner = false, actorId = 456, customers = [], staff = [] } = {}) {
  const state = { customers: customers.map(row => ({ ...row })), staff: staff.map(row => ({ ...row })), writes: [] };
  const handler = createEdgeHandler({ env: name => ({ ...values, SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key' })[name], fetcher: async (target, options) => {
    const url = new URL(target); const path = url.pathname; const params = url.searchParams; const body = options.body ? JSON.parse(options.body) : null;
    if (path.endsWith('/telegram_profiles')) return new Response('', { status: 201 });
    if (options.method !== 'GET') state.writes.push({ method: options.method, table: path.split('/').at(-1), search: decodeURIComponent(url.search), body });
    if (path.endsWith('/service_staff')) {
      if (params.get('telegram_user_id') === `eq.${actorId}` && options.method === 'GET') return json(admin ? [{ role: 'admin', digest_enabled: true, is_owner: owner }] : []);
      if (options.method === 'GET') return json(state.staff.map(row => ({ ...row, telegram_profiles: { first_name: 'Tg', last_name: String(row.telegram_user_id) } })));
      if (options.method === 'POST') { body.forEach(row => { if (!state.staff.some(old => old.telegram_user_id === row.telegram_user_id)) state.staff.push(row); }); return new Response('', { status: 201 }); }
      if (options.method === 'DELETE') { const id = Number(params.get('telegram_user_id').slice(3)); const keepOwner = params.get('is_owner') === 'eq.false'; state.staff = state.staff.filter(row => row.telegram_user_id !== id || (keepOwner && row.is_owner)); return new Response(null, { status: 204 }); }
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/customers')) {
      const tg = params.get('telegram_user_id'); const id = params.get('id');
      let rows = state.customers;
      if (tg?.startsWith('eq.')) rows = rows.filter(row => `eq.${row.telegram_user_id}` === tg);
      if (tg?.startsWith('in.')) { const list = tg.slice(4, -1).split(',').map(Number); rows = rows.filter(row => list.includes(row.telegram_user_id)); }
      if (id) rows = rows.filter(row => `eq.${row.id}` === id);
      if (options.method === 'PATCH') { rows.forEach(row => Object.assign(row, body)); return json(rows); }
      return json(rows);
    }
    throw new Error(`unexpected ${options.method} ${path}`);
  } });
  return { handler, state };
}

test('customers switch their own reminders; admins their own summary; values must be true or false', async () => {
  const initData = await signedInitData();
  const me = { id: ownId, first_name: 'Ali', last_name: '', phone: '+998901234567', telegram_user_id: 456, reminders_enabled: true };
  const { handler, state } = staffFixture({ admin: false, customers: [me, { ...me, id: otherId, telegram_user_id: 777 }] });
  assert.equal((await handler(request({ action: 'customer-set-reminders', initData, enabled: 'no' }))).status, 400);
  const data = await (await handler(request({ action: 'customer-set-reminders', initData, enabled: false }))).json();
  assert.equal(data.customer.remindersEnabled, false);
  assert.deepEqual(state.writes.at(-1), { method: 'PATCH', table: 'customers', search: `?id=eq.${ownId}`, body: { reminders_enabled: false } });
  assert.equal(state.customers[1].reminders_enabled, true);
  const session = await (await handler(request({ action: 'miniapp-session', initData }))).json();
  assert.equal(session.customer.remindersEnabled, false);
  assert.equal('digestEnabled' in session, false);
  assert.equal((await handler(request({ action: 'admin-set-digest', initData, enabled: false }))).status, 403);
  const admin = staffFixture();
  assert.equal((await (await admin.handler(request({ action: 'miniapp-session', initData }))).json()).digestEnabled, true);
  await admin.handler(request({ action: 'admin-set-digest', initData, enabled: false }));
  assert.deepEqual(admin.state.writes.at(-1), { method: 'PATCH', table: 'service_staff', search: '?telegram_user_id=eq.456', body: { digest_enabled: false } });
});

test('admins: any admin adds one; only the owner removes; nobody removes the owner or themselves', async () => {
  const initData = await signedInitData();
  const customers = [
    { id: ownId, first_name: 'Bosh', last_name: 'Admin', telegram_user_id: 456 },
    { id: otherId, first_name: 'Shohruh', last_name: 'I', telegram_user_id: 777 },
    { id: carId, first_name: 'Vali', last_name: '', telegram_user_id: null },
  ];
  const staff = [{ telegram_user_id: 456, created_at: '1', is_owner: true }, { telegram_user_id: 999, created_at: '2', is_owner: false }];
  assert.equal((await staffFixture({ admin: false, customers }).handler(request({ action: 'admin-grant-staff', initData, customerId: otherId }))).status, 403);
  assert.equal((await staffFixture({ admin: false, customers }).handler(request({ action: 'admin-staff', initData }))).status, 403);
  const { handler, state } = staffFixture({ owner: true, customers, staff });
  const list = await (await handler(request({ action: 'admin-staff', initData }))).json();
  assert.equal(list.canRevoke, true);
  assert.deepEqual(list.staff, [{ customerId: ownId, firstName: 'Bosh', lastName: 'Admin', owner: true, self: true }, { customerId: null, firstName: 'Tg', lastName: '999', owner: false, self: false }]);
  assert.equal(JSON.stringify(list).includes('456'), false);
  const unlinked = await handler(request({ action: 'admin-grant-staff', initData, customerId: carId }));
  assert.equal(unlinked.status, 409);
  assert.equal((await unlinked.json()).error, 'customer_not_linked');
  assert.equal((await handler(request({ action: 'admin-grant-staff', initData, customerId: 'x' }))).status, 400);
  assert.equal((await handler(request({ action: 'admin-grant-staff', initData, customerId: otherId }))).status, 200);
  assert.deepEqual(state.writes.at(-1).body, [{ telegram_user_id: 777, role: 'admin' }]);
  const self = await handler(request({ action: 'admin-revoke-staff', initData, customerId: ownId }));
  assert.equal(self.status, 409);
  assert.equal((await self.json()).error, 'cannot_remove_self');
  assert.equal((await handler(request({ action: 'admin-revoke-staff', initData, customerId: otherId }))).status, 200);
  // The delete itself refuses owners, even if a request raced past the checks.
  assert.deepEqual([state.writes.at(-1).method, state.writes.at(-1).search], ['DELETE', '?telegram_user_id=eq.777&is_owner=eq.false']);
  assert.equal(state.staff.some(row => row.telegram_user_id === 777), false);

  // A regular admin can add, but cannot remove anybody — least of all the owner.
  const regular = staffFixture({ owner: false, actorId: 456, customers: [{ ...customers[0], telegram_user_id: 456 }, { ...customers[1], telegram_user_id: 111 }], staff: [{ telegram_user_id: 111, is_owner: true, created_at: '0' }, { telegram_user_id: 456, is_owner: false, created_at: '1' }] });
  assert.equal((await (await regular.handler(request({ action: 'admin-staff', initData }))).json()).canRevoke, false);
  const refused = await regular.handler(request({ action: 'admin-revoke-staff', initData, customerId: otherId }));
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).error, 'owner_required');
  assert.equal(regular.state.staff.some(row => row.telegram_user_id === 111), true);
  assert.equal(regular.state.writes.some(write => write.method === 'DELETE'), false);
});

test('reminder job: a temporary Telegram failure releases the claim so tomorrow retries; the secret is cached and malformed guesses never reach the database', async () => {
  const records = [rec('r1', 'engine_oil', tashkentDay(3), owner(501), 'v1'), rec('r2', 'engine_oil', tashkentDay(3), owner(502), 'v2')];
  const { run, state } = reminderFixture({ records, down: [501] });
  const result = await (await run()).json();
  assert.equal(result.customers, 1);
  assert.equal(state.attempts, 3); // 501 tried twice, 502 once
  assert.equal(state.deletes.length, 1);
  assert.match(state.deletes[0], /record_id\.eq\.r1/);
  assert.deepEqual(state.reminders.map(row => row.record_id), ['r2']);
  // Next run: 501's reminder is claimed again; 502 is not repeated.
  await run();
  assert.equal(state.sent.filter(item => item.chat_id === 502).length, 1);
  for (const guess of ['x', 'C'.repeat(64), 'c'.repeat(63), `${'c'.repeat(64)}0`]) assert.equal((await run({ 'x-avto-cron-secret': guess })).status, 401);
  assert.equal(state.secretReads, 1);
});

test('a service entered after the morning run with "today" as its date is still reminded the next morning', async () => {
  const { run, state } = reminderFixture({ records: [rec('r1', 'tint', tashkentDay(-1), owner(501))] });
  await run();
  assert.equal(state.sent.length, 1);
  assert.match(state.sent[0].text, /1 kun o‘tdi/);
  assert.deepEqual(state.reminders.map(row => row.stage), ['day']);
  const older = reminderFixture({ records: [rec('r1', 'tint', tashkentDay(-2), owner(501))] });
  assert.equal((await (await older.run()).json()).customers, 0);
});

test('bot messages escape names and car details typed by people (Telegram HTML)', () => {
  const customer = { id: 'c', first_name: 'Ali <b>&', last_name: 'V', phone: '+998901234567' };
  const item = { days: 3, record: { vehicle_id: 'v', service_type: 'tint', next_due_on: '2026-12-02', vehicles: { make: 'A&B', model: '<i>X', plate: '30A123BC', customers: customer } } };
  const text = reminderText(customer, [item]);
  assert.match(text, /Ali &lt;b&gt;&amp;/);
  assert.match(text, /A&amp;B &lt;i&gt;X/);
  assert.match(text, /2-dekabr, chorshanba/);
  const digest = digestText('2026-11-29', [item]);
  assert.match(digest, /29-noyabr, yakshanba/);
  assert.match(digest, /<b>Ali &lt;b&gt;&amp; V<\/b>/);
  assert.doesNotMatch(digest.replace(/<\/?(b|code)>/g, ''), /<(?!\/)/);
});
