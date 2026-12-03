import { replyForUpdate } from './bot-replies.js';
import { verifyMiniAppInitData } from './miniapp-auth.js';

const FUNCTION_NAME = 'telegram-bot';
const DASHBOARD_ORIGIN = 'https://supabase.com';
const encoder = new TextEncoder();

function validSetupSecret(value) {
  return typeof value === 'string' && /^[\x21-\x7e]{32,256}$/.test(value);
}

function configFromEnv(env) {
  const token = env('TELEGRAM_BOT_TOKEN') || '';
  if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error('bot_token_missing');
  let project;
  try { project = new URL(env('SUPABASE_URL') || ''); } catch { throw new Error('project_url_missing'); }
  if (project.protocol !== 'https:' || project.username || project.password || project.search || project.hash || project.pathname !== '/') throw new Error('invalid_project_url');
  const username = (env('TELEGRAM_BOT_USERNAME') || 'urgutservis_bot').replace(/^@/, '');
  if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(username) || !/bot$/i.test(username)) throw new Error('invalid_bot_username');
  let miniAppUrl = null;
  const configuredUrl = (env('TELEGRAM_MINI_APP_URL') || '').trim();
  if (configuredUrl) {
    let url;
    try { url = new URL(configuredUrl); } catch { throw new Error('invalid_mini_app_url'); }
    if (url.protocol !== 'https:' || url.username || url.password || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('invalid_mini_app_url');
    miniAppUrl = url.href;
  }
  return {
    token, username, miniAppUrl, miniAppOrigin: miniAppUrl ? new URL(miniAppUrl).origin : null,
    setupSecret: env('TELEGRAM_SETUP_SECRET') || '', serviceRoleKey: env('SUPABASE_SERVICE_ROLE_KEY') || '',
    projectUrl: project.href, webhookUrl: new URL(`/functions/v1/${FUNCTION_NAME}`, project).href,
  };
}

export async function deriveWebhookSecret(token, webhookUrl) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`avto-webhook-v1:${webhookUrl}`)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function matchesSecret(received, expected) {
  if (typeof received !== 'string' || !expected || received.length > 256) return false;
  const [left, right] = await Promise.all([received, expected].map(value => crypto.subtle.digest('SHA-256', encoder.encode(value))));
  const a = new Uint8Array(left), b = new Uint8Array(right);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

async function readJson(request, limit) {
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) throw { status: 415, code: 'json_required' };
  if (Number(request.headers.get('content-length')) > limit) throw { status: 413, code: 'body_too_large' };
  const reader = request.body?.getReader();
  if (!reader) throw { status: 400, code: 'invalid_json' };
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); throw { status: 413, code: 'body_too_large' }; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    if (error?.code === 'body_too_large') throw error;
    throw { status: 400, code: 'invalid_json' };
  } finally { reader.releaseLock(); }
}

async function telegramApi(config, method, payload, fetcher) {
  const supported = ['getMe', 'getWebhookInfo', 'setMyCommands', 'setChatMenuButton', 'setWebhook', 'sendMessage'];
  if (!supported.includes(method)) throw { status: 500, code: 'unsupported_method' };
  let response;
  try {
    response = await fetcher(`https://api.telegram.org/bot${config.token}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(8000), redirect: 'error',
    });
  } catch { throw { status: 502, code: 'telegram_connection_failed', stage: method, retryable: true }; }
  let result;
  try { result = await response.json(); } catch { throw { status: 502, code: 'telegram_invalid_response', stage: method, retryable: true }; }
  // Never return Telegram's raw error text or a URL containing the bot token.
  // 429 (too many requests) and 5xx are temporary; 400/403 (blocked bot, no chat) are final.
  if (!response.ok || result?.ok !== true) throw { status: 502, code: 'telegram_request_failed', stage: method, retryable: response.status === 429 || response.status >= 500 };
  return result.result;
}

async function setup(config, body, fetcher) {
  if (!body || !['check', 'configure'].includes(body.action)) throw { status: 400, code: 'invalid_action' };
  const bot = await telegramApi(config, 'getMe', {}, fetcher);
  if (bot?.is_bot !== true || typeof bot.username !== 'string' || bot.username.toLowerCase() !== config.username.toLowerCase()) throw { status: 409, code: 'bot_username_mismatch' };
  if (body.action === 'check') {
    const info = await telegramApi(config, 'getWebhookInfo', {}, fetcher);
    return { ok: true, bot: `@${bot.username}`, webhookMatches: info?.url === config.webhookUrl, pendingUpdates: Number(info?.pending_update_count) || 0, deliveryErrorPresent: Boolean(info?.last_error_message), miniAppConfigured: Boolean(config.miniAppUrl) };
  }
  const secret = await deriveWebhookSecret(config.token, config.webhookUrl);
  await telegramApi(config, 'setMyCommands', { commands: [{ command: 'start', description: 'Avto kabinetni ochish' }, { command: 'help', description: 'Foydalanish bo‘yicha yordam' }] }, fetcher);
  // Until a Telegram-mode frontend is deployed, do not link users to demo accounts.
  if (config.miniAppUrl) await telegramApi(config, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Kabinet', web_app: { url: config.miniAppUrl } } }, fetcher);
  await telegramApi(config, 'setWebhook', { url: config.webhookUrl, secret_token: secret, allowed_updates: ['message'], drop_pending_updates: false }, fetcher);
  return { ok: true, bot: `@${bot.username}`, webhookConfigured: true, miniAppConfigured: Boolean(config.miniAppUrl) };
}

async function databaseFetch(config, path, options, fetcher) {
  if (!config.serviceRoleKey) throw { status: 503, code: 'server_database_required' };
  let response;
  try {
    response = await fetcher(new URL(path, config.projectUrl).href, {
      ...options,
      headers: { apikey: config.serviceRoleKey, authorization: `Bearer ${config.serviceRoleKey}`, ...(options.headers || {}) },
      signal: AbortSignal.timeout(8000), redirect: 'error',
    });
  } catch { throw { status: 502, code: 'database_connection_failed' }; }
  if (!response.ok) throw { status: 502, code: 'database_request_failed' };
  return response;
}

// Supabase returns at most 1000 rows per request, so long lists are read page by page.
// The path must already contain an order with a unique last column, so pages never overlap.
const PAGE_ROWS = 1000;
async function databaseAll(config, path, fetcher, maxRows = 50000) {
  const rows = [];
  for (let offset = 0; offset < maxRows; offset += PAGE_ROWS) {
    const page = await databaseRequest(config, `${path}&limit=${PAGE_ROWS}&offset=${offset}`, { method: 'GET', headers: readHeaders }, fetcher);
    if (!Array.isArray(page)) break;
    rows.push(...page);
    if (page.length < PAGE_ROWS) break;
  }
  return rows;
}

// Counts rows without downloading them ("Content-Range: 0-0/123").
async function databaseCount(config, path, fetcher) {
  const response = await databaseFetch(config, path, { method: 'HEAD', headers: { prefer: 'count=exact' } }, fetcher);
  const total = Number((response.headers.get('content-range') || '').split('/')[1]);
  if (!Number.isSafeInteger(total) || total < 0) throw { status: 502, code: 'database_invalid_response' };
  return total;
}

async function databaseRequest(config, path, options, fetcher) {
  const response = await databaseFetch(config, path, options, fetcher);
  let body;
  try { body = await response.text(); } catch { throw { status: 502, code: 'database_invalid_response' }; }
  if (!body) return null;
  try { return JSON.parse(body); } catch { throw { status: 502, code: 'database_invalid_response' }; }
}

function firstRow(value) {
  return Array.isArray(value) ? value[0] || null : null;
}

function cleanText(value, maximum) {
  return typeof value === 'string' ? value.trim().slice(0, maximum) : '';
}

function validUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

const serviceTypes = new Set(['tires', 'engine_oil', 'antifreeze', 'tint']);
const tirePositionKeys = ['front_left', 'front_right', 'rear_left', 'rear_right'];
const readHeaders = { accept: 'application/json' };
const writeJson = { 'content-type': 'application/json', prefer: 'return=representation' };
const minimalJson = { 'content-type': 'application/json', prefer: 'return=minimal' };
const upsertJson = { 'content-type': 'application/json', prefer: 'resolution=merge-duplicates,return=minimal' };
// Inserts only rows that do not exist yet and returns exactly those: a safe "claim".
const claimJson = { 'content-type': 'application/json', prefer: 'resolution=ignore-duplicates,return=representation' };

// Uzbek mobile numbers only. Returns the 12 digits used for matching
// (customers.phone_normalized) and the canonical value stored in customers.phone.
export function normalizeUzPhone(value) {
  const digits = typeof value === 'string' ? value.replace(/\D/g, '') : '';
  const full = /^\d{9}$/.test(digits) ? `998${digits}` : digits;
  return /^998\d{9}$/.test(full) ? { digits: full, phone: `+${full}` } : null;
}

// "chevrolet malibu" -> "Chevrolet Malibu": first letter of every word upper-cased, the rest kept as typed (BMW stays BMW).
export function titleCase(value) {
  return typeof value === 'string' ? value.replace(/(^|[\s-])(\S)/g, (_, gap, letter) => gap + letter.toUpperCase()) : '';
}

// Uzbek plate: two-digit region + six letters/digits, stored without spaces ("30A123BC").
export function normalizePlate(value) {
  const plate = typeof value === 'string' ? value.toUpperCase().replace(/[^0-9A-Z]/g, '') : '';
  return /^\d{2}[0-9A-Z]{6}$/.test(plate) ? plate : null;
}

export const MIN_PRODUCTION_YEAR = 1980;
const odometerServices = new Set(['tires', 'engine_oil']);

function customerView(row) {
  return { id: row.id, firstName: row.first_name, lastName: row.last_name, phone: row.phone, remindersEnabled: row.reminders_enabled !== false };
}

async function miniAppActor(config, body, fetcher) {
  const telegram = await verifyMiniAppInitData(body?.initData, config.token);
  const profile = {
    telegram_user_id: telegram.telegramUserId,
    first_name: telegram.firstName,
    last_name: telegram.lastName,
    username: telegram.username,
    language_code: telegram.languageCode,
  };
  const id = encodeURIComponent(String(telegram.telegramUserId));
  // The three requests are independent: run them together instead of one after another.
  const [, customers, staff] = await Promise.all([
    databaseRequest(config, '/rest/v1/telegram_profiles?on_conflict=telegram_user_id', { method: 'POST', headers: upsertJson, body: JSON.stringify([profile]) }, fetcher),
    databaseRequest(config, `/rest/v1/customers?telegram_user_id=eq.${id}&select=id,first_name,last_name,phone,reminders_enabled&limit=1`, { method: 'GET', headers: readHeaders }, fetcher),
    databaseRequest(config, `/rest/v1/service_staff?telegram_user_id=eq.${id}&select=role,digest_enabled,is_owner&limit=1`, { method: 'GET', headers: readHeaders }, fetcher),
  ]);
  const customer = firstRow(customers);
  const staffRow = firstRow(staff);
  const role = staffRow?.role === 'admin' ? 'admin' : 'user';
  return { telegram, customer, role, isOwner: role === 'admin' && staffRow.is_owner === true, digestEnabled: role === 'admin' ? staffRow.digest_enabled !== false : null };
}

async function miniAppSession(config, body, fetcher) {
  const { telegram, customer, role, digestEnabled } = await miniAppActor(config, body, fetcher);
  return {
    ok: true,
    account: customer ? 'ready' : 'unlinked',
    role,
    ...(role === 'admin' ? { digestEnabled } : {}),
    profile: { firstName: telegram.firstName, lastName: telegram.lastName, username: telegram.username },
    customer: customer ? customerView(customer) : null,
  };
}

async function customerUpdateProfile(config, body, fetcher) {
  const actor = await miniAppActor(config, body, fetcher);
  if (!actor.customer) throw { status: 403, code: 'customer_required' };
  const firstName = titleCase(cleanText(body?.profile?.firstName, 80));
  const lastName = titleCase(cleanText(body?.profile?.lastName, 80));
  if (!firstName) throw { status: 400, code: 'invalid_profile' };
  // The phone number is not editable here: it changes only through a verified Telegram contact.
  const rows = await databaseRequest(config, `/rest/v1/customers?id=eq.${encodeURIComponent(actor.customer.id)}`, {
    method: 'PATCH', headers: writeJson, body: JSON.stringify({ first_name: firstName, last_name: lastName }),
  }, fetcher);
  const customer = firstRow(rows);
  if (!customer) throw { status: 502, code: 'database_invalid_response' };
  return { ok: true, customer: customerView(customer) };
}

async function requireAdmin(config, body, fetcher) {
  const actor = await miniAppActor(config, body, fetcher);
  if (actor.role !== 'admin') throw { status: 403, code: 'admin_required' };
  return actor;
}

async function adminDashboard(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const customers = await databaseAll(config, '/rest/v1/customers?select=id,first_name,last_name,phone,telegram_user_id,created_at&order=created_at.desc,id.desc', fetcher);
  // Telegram user ids stay on the server; the admin only needs to know whether the customer is linked.
  const list = (Array.isArray(customers) ? customers : []).map(({ telegram_user_id: telegramUserId, ...customer }) => ({ ...customer, linked: telegramUserId !== null && telegramUserId !== undefined }));
  return { ok: true, customers: list };
}

async function adminCreateCustomer(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const firstName = titleCase(cleanText(body?.customer?.firstName, 80));
  const lastName = titleCase(cleanText(body?.customer?.lastName, 80));
  const phone = normalizeUzPhone(cleanText(body?.customer?.phone, 32));
  // The phone number is required: it is how the customer's Telegram account is linked later.
  if (!firstName || !phone) throw { status: 400, code: 'invalid_customer' };
  const existing = await databaseRequest(config, `/rest/v1/customers?phone_normalized=eq.${phone.digits}&select=id&limit=1`, { method: 'GET', headers: readHeaders }, fetcher);
  if (firstRow(existing)) throw { status: 409, code: 'customer_exists' };
  const rows = await databaseRequest(config, '/rest/v1/customers', {
    method: 'POST', headers: writeJson,
    body: JSON.stringify([{ first_name: firstName, last_name: lastName, phone: phone.phone }]),
  }, fetcher);
  const customer = firstRow(rows);
  if (!customer) throw { status: 502, code: 'database_invalid_response' };
  return { ok: true, customer: customerView(customer) };
}

function customerIdFilter(customerId) {
  if (!validUuid(customerId)) throw { status: 400, code: 'invalid_customer' };
  return `id=eq.${encodeURIComponent(customerId)}`;
}

// Corrects a mistyped name or phone. The phone stays unique; a linked Telegram account is kept.
async function adminUpdateCustomer(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const filter = customerIdFilter(body?.customerId);
  const firstName = titleCase(cleanText(body?.customer?.firstName, 80));
  const lastName = titleCase(cleanText(body?.customer?.lastName, 80));
  const phone = normalizeUzPhone(cleanText(body?.customer?.phone, 32));
  if (!firstName || !phone) throw { status: 400, code: 'invalid_customer' };
  const other = await databaseRequest(config, `/rest/v1/customers?phone_normalized=eq.${phone.digits}&id=neq.${encodeURIComponent(body.customerId)}&select=id&limit=1`, { method: 'GET', headers: readHeaders }, fetcher);
  if (firstRow(other)) throw { status: 409, code: 'customer_exists' };
  const customer = firstRow(await databaseRequest(config, `/rest/v1/customers?${filter}`, {
    method: 'PATCH', headers: writeJson, body: JSON.stringify({ first_name: firstName, last_name: lastName, phone: phone.phone }),
  }, fetcher));
  if (!customer) throw { status: 404, code: 'customer_not_found' };
  return { ok: true, customer: { ...customerView(customer), linked: customer.telegram_user_id !== null && customer.telegram_user_id !== undefined } };
}

// Removes the customer card with its vehicles and service history (database cascade).
// The Telegram profile itself stays, so the person can register again later.
async function adminDeleteCustomer(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const filter = customerIdFilter(body?.customerId);
  const customer = firstRow(await databaseRequest(config, `/rest/v1/customers?${filter}`, { method: 'DELETE', headers: writeJson }, fetcher));
  if (!customer) throw { status: 404, code: 'customer_not_found' };
  return { ok: true, deleted: customer.id };
}

async function adminVehicles(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const customerId = body?.customerId;
  // Without a customer the admin sees every vehicle with its owner's name.
  if (customerId !== undefined && customerId !== null && !validUuid(customerId)) throw { status: 400, code: 'invalid_vehicle' };
  const filter = customerId ? `customer_id=eq.${encodeURIComponent(customerId)}&` : '';
  const vehicles = await databaseAll(config, `/rest/v1/vehicles?${filter}select=id,customer_id,make,model,plate,production_year,created_at,customers(first_name,last_name),service_records(id,service_type,performed_on,next_due_on,odometer_km,created_at)&order=created_at.desc,id.desc`, fetcher);
  return { ok: true, vehicles };
}

// Today in Uzbekistan (UTC+5, no daylight saving), as YYYY-MM-DD.
function serviceToday(now = Date.now()) {
  return new Date(now + 5 * 3600 * 1000).toISOString().slice(0, 10);
}

function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

function shiftDay(iso, days) {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

// The database view keeps only the newest record of each vehicle and service, already
// joined with its car and customer. Only records due up to `to` (and from `from`) are read.
const LATEST_COLUMNS = 'id,vehicle_id,service_type,performed_on,next_due_on,vehicle_make,vehicle_model,vehicle_plate,customer_id,customer_first_name,customer_last_name,customer_phone,customer_telegram_user_id,customer_reminders_enabled';
async function latestDue(config, fetcher, today, from, to) {
  const lower = from === null ? '' : `next_due_on=gte.${shiftDay(today, from)}&`;
  const rows = await databaseAll(config, `/rest/v1/latest_service_records?${lower}next_due_on=lte.${shiftDay(today, to)}&select=${LATEST_COLUMNS}&order=next_due_on.asc,id.asc`, fetcher);
  return rows.filter(row => validDate(row.next_due_on)).map(row => ({
    days: daysBetween(today, row.next_due_on),
    record: {
      id: row.id, vehicle_id: row.vehicle_id, service_type: row.service_type, performed_on: row.performed_on, next_due_on: row.next_due_on,
      vehicles: { id: row.vehicle_id, make: row.vehicle_make, model: row.vehicle_model, plate: row.vehicle_plate, customers: {
        id: row.customer_id, first_name: row.customer_first_name, last_name: row.customer_last_name, phone: row.customer_phone,
        telegram_user_id: row.customer_telegram_user_id, reminders_enabled: row.customer_reminders_enabled,
      } },
    },
  }));
}

// Admin home: customer count and the services that are overdue or due within 7 days.
// Only the most recent record of each vehicle and service counts; older ones are history.
async function adminOverview(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const today = serviceToday();
  const [customers, latest] = await Promise.all([
    databaseCount(config, '/rest/v1/customers?select=id', fetcher),
    latestDue(config, fetcher, today, null, 7),
  ]);
  const due = latest
    .sort((a, b) => a.days - b.days)
    .map(({ record, days }) => ({
      id: record.id, serviceType: record.service_type, nextDueOn: record.next_due_on, days,
      vehicle: record.vehicles ? { id: record.vehicles.id, model: record.vehicles.model, make: record.vehicles.make, plate: record.vehicles.plate } : null,
      customer: record.vehicles?.customers ? { id: record.vehicles.customers.id, first_name: record.vehicles.customers.first_name, last_name: record.vehicles.customers.last_name, phone: record.vehicles.customers.phone } : null,
    }));
  return {
    ok: true, today,
    stats: { customers, thisWeek: due.filter(item => item.days >= 0).length, overdue: due.filter(item => item.days < 0).length },
    due: due.slice(0, 50),
  };
}

// Validates the editable part of a vehicle. Shared by create and both update actions.
function parseVehicleInput(input) {
  const make = titleCase(cleanText(input?.make, 80));
  const model = titleCase(cleanText(input?.model, 100));
  const plate = normalizePlate(cleanText(input?.plate, 24));
  const suppliedYear = cleanText(String(input?.productionYear ?? ''), 4);
  const productionYear = suppliedYear ? Number(suppliedYear) : null;
  const maxYear = Number(serviceToday().slice(0, 4)) + 1;
  if (!model || !plate || (productionYear !== null && (!Number.isInteger(productionYear) || productionYear < MIN_PRODUCTION_YEAR || productionYear > maxYear))) throw { status: 400, code: 'invalid_vehicle' };
  return { make, model, plate, production_year: productionYear };
}

function vehicleView(vehicle) {
  return { id: vehicle.id, make: vehicle.make, model: vehicle.model, plate: vehicle.plate, productionYear: vehicle.production_year };
}

async function adminCreateVehicle(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const customerId = body?.customerId;
  if (!validUuid(customerId)) throw { status: 400, code: 'invalid_vehicle' };
  const fields = parseVehicleInput(body?.vehicle);
  const rows = await databaseRequest(config, '/rest/v1/vehicles', {
    method: 'POST', headers: writeJson,
    body: JSON.stringify([{ customer_id: customerId, ...fields }]),
  }, fetcher);
  const vehicle = firstRow(rows);
  if (!vehicle) throw { status: 502, code: 'database_invalid_response' };
  return { ok: true, vehicle: vehicleView(vehicle) };
}

function vehicleFilter(vehicleId, customerId) {
  if (!validUuid(vehicleId)) throw { status: 400, code: 'invalid_vehicle' };
  return `id=eq.${encodeURIComponent(vehicleId)}${customerId ? `&customer_id=eq.${encodeURIComponent(customerId)}` : ''}`;
}

// Corrects a mistyped vehicle. The owner never changes here.
async function adminUpdateVehicle(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const filter = vehicleFilter(body?.vehicleId);
  const fields = parseVehicleInput(body?.vehicle);
  const vehicle = firstRow(await databaseRequest(config, `/rest/v1/vehicles?${filter}`, { method: 'PATCH', headers: writeJson, body: JSON.stringify(fields) }, fetcher));
  if (!vehicle) throw { status: 404, code: 'vehicle_not_found' };
  return { ok: true, vehicle: vehicleView(vehicle) };
}

// The admin may remove a vehicle together with its service history.
async function adminDeleteVehicle(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const filter = vehicleFilter(body?.vehicleId);
  const vehicle = firstRow(await databaseRequest(config, `/rest/v1/vehicles?${filter}`, { method: 'DELETE', headers: writeJson }, fetcher));
  if (!vehicle) throw { status: 404, code: 'vehicle_not_found' };
  return { ok: true, deleted: vehicle.id };
}

// Customers correct only their own vehicles: the customer_id filter makes any other id "not found".
async function customerUpdateVehicle(config, body, fetcher) {
  const actor = await miniAppActor(config, body, fetcher);
  if (!actor.customer) throw { status: 403, code: 'customer_required' };
  const filter = vehicleFilter(body?.vehicleId, actor.customer.id);
  const fields = parseVehicleInput(body?.vehicle);
  const vehicle = firstRow(await databaseRequest(config, `/rest/v1/vehicles?${filter}`, { method: 'PATCH', headers: writeJson, body: JSON.stringify(fields) }, fetcher));
  if (!vehicle) throw { status: 404, code: 'vehicle_not_found' };
  return { ok: true, vehicle: vehicleView(vehicle) };
}

// A customer may remove only an own vehicle without service history, so the
// service's records are never lost from the customer side.
async function customerDeleteVehicle(config, body, fetcher) {
  const actor = await miniAppActor(config, body, fetcher);
  if (!actor.customer) throw { status: 403, code: 'customer_required' };
  const filter = vehicleFilter(body?.vehicleId, actor.customer.id);
  const found = firstRow(await databaseRequest(config, `/rest/v1/vehicles?${filter}&select=id,service_records(id)&limit=1`, { method: 'GET', headers: readHeaders }, fetcher));
  if (!found) throw { status: 404, code: 'vehicle_not_found' };
  if (Array.isArray(found.service_records) && found.service_records.length) throw { status: 409, code: 'vehicle_has_records' };
  const vehicle = firstRow(await databaseRequest(config, `/rest/v1/vehicles?${filter}`, { method: 'DELETE', headers: writeJson }, fetcher));
  if (!vehicle) throw { status: 404, code: 'vehicle_not_found' };
  return { ok: true, deleted: vehicle.id };
}

async function vehicleForAdmin(config, vehicleId, fetcher) {
  if (!validUuid(vehicleId)) throw { status: 400, code: 'invalid_service_record' };
  const vehicles = await databaseRequest(config, `/rest/v1/vehicles?id=eq.${encodeURIComponent(vehicleId)}&select=id,customer_id,make,model,plate&limit=1`, {
    method: 'GET', headers: readHeaders,
  }, fetcher);
  const vehicle = firstRow(vehicles);
  if (!vehicle) throw { status: 404, code: 'vehicle_not_found' };
  return vehicle;
}

async function adminServiceRecords(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const vehicle = await vehicleForAdmin(config, body?.vehicleId, fetcher);
  const records = await databaseRequest(config, `/rest/v1/service_records?vehicle_id=eq.${encodeURIComponent(vehicle.id)}&select=id,service_type,performed_on,next_due_on,odometer_km,notes,tire_positions,created_at&order=performed_on.desc,created_at.desc`, {
    method: 'GET', headers: readHeaders,
  }, fetcher);
  return { ok: true, vehicle, records: Array.isArray(records) ? records : [] };
}

// Validates the editable part of a service record. Shared by create and update.
function parseRecordInput(serviceType, input) {
  const performedOn = cleanText(input?.performedOn, 10);
  let nextDueOn = cleanText(input?.nextDueOn, 10) || null;
  const notes = cleanText(input?.notes, 2000);
  const odometerText = cleanText(String(input?.odometerKm ?? ''), 12);
  // Kilometres matter only for tires and engine oil; other services never store them.
  const odometerKm = odometerServices.has(serviceType) && odometerText ? Number(odometerText) : null;
  if (!serviceTypes.has(serviceType) || !validDate(performedOn) || (nextDueOn && (!validDate(nextDueOn) || nextDueOn < performedOn)) || (odometerKm !== null && (!Number.isInteger(odometerKm) || odometerKm < 0))) throw { status: 400, code: 'invalid_service_record' };
  // Tires: the next replacement date of each wheel. Other services never store wheel data.
  let tirePositions = null;
  if (serviceType === 'tires' && input?.tirePositions !== undefined && input.tirePositions !== null) {
    const supplied = input.tirePositions;
    if (typeof supplied !== 'object' || Array.isArray(supplied)) throw { status: 400, code: 'invalid_service_record' };
    const wheels = Object.fromEntries(tirePositionKeys.map(key => [key, cleanText(supplied[key] ?? '', 10) || null]));
    if (Object.values(wheels).some(date => date && (!validDate(date) || date < performedOn))) throw { status: 400, code: 'invalid_service_record' };
    const dates = Object.values(wheels).filter(Boolean).sort();
    if (dates.length) {
      tirePositions = wheels;
      // The service is due when the first wheel is due.
      nextDueOn = dates[0];
    }
  }
  const sentence = notes ? notes[0].toUpperCase() + notes.slice(1) : '';
  return { performed_on: performedOn, next_due_on: nextDueOn, odometer_km: odometerKm, notes: sentence, tire_positions: tirePositions };
}

async function adminCreateServiceRecord(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const vehicle = await vehicleForAdmin(config, body?.vehicleId, fetcher);
  const serviceType = cleanText(body?.record?.serviceType, 32);
  const fields = parseRecordInput(serviceType, body?.record);
  const rows = await databaseRequest(config, '/rest/v1/service_records', {
    method: 'POST', headers: writeJson,
    body: JSON.stringify([{ vehicle_id: vehicle.id, service_type: serviceType, ...fields }]),
  }, fetcher);
  const record = firstRow(rows);
  if (!record) throw { status: 502, code: 'database_invalid_response' };
  return { ok: true, record };
}

async function recordForAdmin(config, recordId, fetcher) {
  if (!validUuid(recordId)) throw { status: 400, code: 'invalid_service_record' };
  const record = firstRow(await databaseRequest(config, `/rest/v1/service_records?id=eq.${encodeURIComponent(recordId)}&select=id,vehicle_id,service_type&limit=1`, { method: 'GET', headers: readHeaders }, fetcher));
  if (!record) throw { status: 404, code: 'record_not_found' };
  return record;
}

// Corrects a mistaken record. The service type and vehicle never change.
async function adminUpdateServiceRecord(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const existing = await recordForAdmin(config, body?.recordId, fetcher);
  const fields = parseRecordInput(existing.service_type, body?.record);
  const record = firstRow(await databaseRequest(config, `/rest/v1/service_records?id=eq.${encodeURIComponent(existing.id)}`, {
    method: 'PATCH', headers: writeJson, body: JSON.stringify(fields),
  }, fetcher));
  if (!record) throw { status: 404, code: 'record_not_found' };
  return { ok: true, record };
}

async function adminDeleteServiceRecord(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const existing = await recordForAdmin(config, body?.recordId, fetcher);
  await databaseRequest(config, `/rest/v1/service_records?id=eq.${encodeURIComponent(existing.id)}`, { method: 'DELETE', headers: { prefer: 'return=minimal' } }, fetcher);
  return { ok: true, deleted: existing.id };
}

async function customerVehicles(config, body, fetcher) {
  const actor = await miniAppActor(config, body, fetcher);
  if (!actor.customer) return { ok: true, account: 'unlinked', vehicles: [] };
  const vehicles = await databaseRequest(config, `/rest/v1/vehicles?customer_id=eq.${encodeURIComponent(actor.customer.id)}&select=id,make,model,plate,production_year,service_records(id,service_type,performed_on,next_due_on,odometer_km,notes,tire_positions)&order=created_at.desc`, {
    method: 'GET', headers: readHeaders,
  }, fetcher);
  return { ok: true, account: 'ready', vehicles: Array.isArray(vehicles) ? vehicles : [] };
}

// Customers switch the bot's service reminders on or off for themselves.
async function customerSetReminders(config, body, fetcher) {
  const actor = await miniAppActor(config, body, fetcher);
  if (!actor.customer) throw { status: 403, code: 'customer_required' };
  if (typeof body?.enabled !== 'boolean') throw { status: 400, code: 'invalid_settings' };
  const customer = firstRow(await databaseRequest(config, `/rest/v1/customers?id=eq.${encodeURIComponent(actor.customer.id)}`, {
    method: 'PATCH', headers: writeJson, body: JSON.stringify({ reminders_enabled: body.enabled }),
  }, fetcher));
  if (!customer) throw { status: 502, code: 'database_invalid_response' };
  return { ok: true, customer: customerView(customer) };
}

// Administrators switch their own daily summary on or off.
async function adminSetDigest(config, body, fetcher) {
  const actor = await requireAdmin(config, body, fetcher);
  if (typeof body?.enabled !== 'boolean') throw { status: 400, code: 'invalid_settings' };
  await databaseRequest(config, `/rest/v1/service_staff?telegram_user_id=eq.${encodeURIComponent(String(actor.telegram.telegramUserId))}`, {
    method: 'PATCH', headers: minimalJson, body: JSON.stringify({ digest_enabled: body.enabled }),
  }, fetcher);
  return { ok: true, digestEnabled: body.enabled };
}

// Current administrators. Telegram ids stay on the server: an admin is named by
// the customer card linked to the same Telegram account, when there is one.
async function adminStaff(config, body, fetcher) {
  const actor = await requireAdmin(config, body, fetcher);
  const rows = await databaseAll(config, '/rest/v1/service_staff?select=telegram_user_id,is_owner,created_at,telegram_profiles(first_name,last_name)&order=created_at.asc,telegram_user_id.asc', fetcher);
  const ids = rows.map(row => row.telegram_user_id).filter(Number.isSafeInteger);
  const cards = ids.length ? await databaseRequest(config, `/rest/v1/customers?telegram_user_id=in.(${ids.join(',')})&select=id,first_name,last_name,telegram_user_id`, { method: 'GET', headers: readHeaders }, fetcher) : [];
  const byTelegram = new Map((Array.isArray(cards) ? cards : []).map(card => [card.telegram_user_id, card]));
  return { ok: true, canRevoke: actor.isOwner, staff: rows.map(row => {
    const card = byTelegram.get(row.telegram_user_id);
    const person = card || row.telegram_profiles || {};
    return { customerId: card?.id || null, firstName: person.first_name || '', lastName: person.last_name || '', owner: row.is_owner === true, self: row.telegram_user_id === actor.telegram.telegramUserId };
  }) };
}

async function linkedCustomerForStaff(config, customerId, fetcher) {
  const filter = customerIdFilter(customerId);
  const customer = firstRow(await databaseRequest(config, `/rest/v1/customers?${filter}&select=id,telegram_user_id&limit=1`, { method: 'GET', headers: readHeaders }, fetcher));
  if (!customer) throw { status: 404, code: 'customer_not_found' };
  // Only a customer who opened the bot has a Telegram account that can become an administrator.
  if (!Number.isSafeInteger(customer.telegram_user_id)) throw { status: 409, code: 'customer_not_linked' };
  return customer;
}

// Any administrator may add one; the owner can always remove a wrong choice.
async function adminGrantStaff(config, body, fetcher) {
  await requireAdmin(config, body, fetcher);
  const customer = await linkedCustomerForStaff(config, body?.customerId, fetcher);
  await databaseRequest(config, '/rest/v1/service_staff?on_conflict=telegram_user_id', {
    method: 'POST', headers: { ...minimalJson, prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify([{ telegram_user_id: customer.telegram_user_id, role: 'admin' }]),
  }, fetcher);
  return { ok: true, customerId: customer.id };
}

// Only the owner removes administrators, and the owner can never be removed,
// so an admin added by mistake cannot take the service over.
async function adminRevokeStaff(config, body, fetcher) {
  const actor = await requireAdmin(config, body, fetcher);
  const customer = await linkedCustomerForStaff(config, body?.customerId, fetcher);
  if (customer.telegram_user_id === actor.telegram.telegramUserId) throw { status: 409, code: 'cannot_remove_self' };
  if (!actor.isOwner) throw { status: 403, code: 'owner_required' };
  // The is_owner filter makes the owner untouchable even if two requests race.
  await databaseRequest(config, `/rest/v1/service_staff?telegram_user_id=eq.${customer.telegram_user_id}&is_owner=eq.false`, { method: 'DELETE', headers: { prefer: 'return=minimal' } }, fetcher);
  return { ok: true, customerId: customer.id };
}

const UZ_MONTHS = ['yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun', 'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr'];
const UZ_WEEKDAYS = ['yakshanba', 'dushanba', 'seshanba', 'chorshanba', 'payshanba', 'juma', 'shanba'];
const serviceNames = { tires: 'Balonlar', engine_oil: 'Motor moyi', tint: 'Tonirovka', antifreeze: 'Antifriz' };
const serviceIcons = { tires: '🛞', engine_oil: '🛢', tint: '🪟', antifreeze: '❄️' };
const dayLabel = iso => `${Number(iso.slice(8, 10))}-${UZ_MONTHS[Number(iso.slice(5, 7)) - 1]}`;
const weekdayLabel = iso => UZ_WEEKDAYS[new Date(`${iso}T00:00:00Z`).getUTCDay()];
const daysLabel = days => (days < 0 ? `${-days} kun o‘tdi` : days === 0 ? 'bugun' : days === 1 ? 'ertaga' : `${days} kun qoldi`);
const capital = text => text.charAt(0).toUpperCase() + text.slice(1);
const plateLabel = plate => (typeof plate === 'string' && plate.length > 2 ? `${plate.slice(0, 2)} ${plate.slice(2)}` : plate || '');
const phoneLabel = phone => (/^\+998\d{9}$/.test(phone || '') ? `${phone.slice(0, 4)} ${phone.slice(4, 6)} ${phone.slice(6, 9)} ${phone.slice(9, 11)} ${phone.slice(11)}` : phone || '');
const carLabel = vehicle => [vehicle?.make, vehicle?.model].filter(Boolean).join(' ');
// Messages use Telegram HTML; every value typed by people is escaped.
const html = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const serviceLabel = type => `${serviceIcons[type] || '🔧'} <b>${html(serviceNames[type] || type)}</b>`;
const REMINDER_DAYS = 7;
const DIGEST_PEOPLE = 12;
const DIGEST_OVERDUE_DAYS = 30;

// The customer's message: each car, then each due service with its day and date.
export function reminderText(customer, items) {
  const cars = new Map();
  for (const item of items) {
    const key = item.record.vehicle_id;
    if (!cars.has(key)) cars.set(key, { vehicle: item.record.vehicles || {}, items: [] });
    cars.get(key).items.push(item);
  }
  const blocks = [...cars.values()].map(({ vehicle, items: due }) => {
    const plate = plateLabel(vehicle.plate);
    const head = `🚗 <b>${html(carLabel(vehicle) || 'Mashina')}</b>${plate ? `  ·  <code>${html(plate)}</code>` : ''}`;
    const lines = due.map(item => `${serviceLabel(item.record.service_type)}\n${item.days <= 1 ? '⏰' : '📅'} ${capital(daysLabel(item.days))} — ${dayLabel(item.record.next_due_on)}, ${weekdayLabel(item.record.next_due_on)}`);
    return `${head}\n\n${lines.join('\n\n')}`;
  });
  const urgent = items.some(item => item.days <= 1);
  return [
    `<b>🔔 ${urgent ? 'Xizmat vaqti keldi' : 'Xizmat vaqti yaqinlashdi'}</b>`,
    `Assalomu alaykum, <b>${html(customer.first_name || 'hurmatli mijoz')}</b>!\nMashinangizga tez orada servis kerak bo‘ladi.`,
    blocks.join('\n\n━━━━━━━━━━━━\n\n'),
    'Servisga vaqtida keling — mashinangiz soz bo‘ladi.\nBarcha sanalar kabinetda 👇',
  ].join('\n\n');
}

// The administrators' morning list: one entry per customer, overdue first, with the phone to call.
export function digestText(today, items) {
  const people = new Map();
  for (const item of items) {
    const customer = item.record.vehicles?.customers || {};
    const key = customer.id || customer.phone || item.record.vehicle_id;
    if (!people.has(key)) people.set(key, { customer, items: [] });
    people.get(key).items.push(item);
  }
  const all = [...people.values()].map(person => ({ ...person, worst: Math.min(...person.items.map(item => item.days)) })).sort((a, b) => a.worst - b.worst);
  const late = all.filter(person => person.worst < 0);
  const soon = all.filter(person => person.worst >= 0);
  let number = 0;
  const entry = ({ customer, items: due }) => {
    number++;
    const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ') || 'Mijoz';
    const phone = phoneLabel(customer.phone);
    const lines = due.sort((a, b) => a.days - b.days).map(item => `${serviceIcons[item.record.service_type] || '🔧'} ${html(serviceNames[item.record.service_type] || item.record.service_type)} · ${html(item.record.vehicles?.model || '')} — <b>${daysLabel(item.days)}</b>`);
    return `${number}. <b>${html(name)}</b>\n${phone ? `📞 ${html(phone)}\n` : ''}${lines.join('\n')}`;
  };
  const shownLate = late.slice(0, DIGEST_PEOPLE);
  const shownSoon = soon.slice(0, Math.max(0, DIGEST_PEOPLE - shownLate.length));
  const sections = [];
  if (shownLate.length) sections.push(`<b>🔴 MUDDATI O‘TGAN</b>\n\n${shownLate.map(entry).join('\n\n')}`);
  if (shownSoon.length) sections.push(`<b>🟡 SHU HAFTA</b>\n\n${shownSoon.map(entry).join('\n\n')}`);
  const hidden = all.length - shownLate.length - shownSoon.length;
  const head = `<b>📋 Bugungi qo‘ng‘iroqlar</b>\n${dayLabel(today)}, ${weekdayLabel(today)}\n\n🔴 Muddati o‘tgan — <b>${late.length}</b> ta mijoz\n🟡 Shu hafta — <b>${soon.length}</b> ta mijoz`;
  const tail = hidden > 0 ? `\n\nYana <b>${hidden}</b> ta mijoz — kabinetda 👇` : '';
  return `${[head, ...sections].join('\n\n━━━━━━━━━━━━\n\n')}${tail}`;
}

// 'sent', 'refused' (blocked bot, no chat: final) or 'retry' (network, Telegram busy).
// One quick second attempt covers short hiccups.
async function sendTelegram(config, chatId, text, fetcher) {
  const payload = { chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(config.miniAppUrl ? { reply_markup: { inline_keyboard: [[{ text: 'Kabinetni ochish', web_app: { url: config.miniAppUrl } }]] } } : {}) };
  for (let attempt = 0; attempt < 2; attempt++) {
    try { await telegramApi(config, 'sendMessage', payload, fetcher); return 'sent'; }
    catch (error) { if (!error?.retryable) return 'refused'; }
  }
  return 'retry';
}

// PostgREST filter matching exactly the given reminder rows.
function reminderRows(items) {
  return `or=(${items.map(item => `and(record_id.eq.${item.record.id},stage.eq.${item.stage},due_on.eq.${item.record.next_due_on})`).join(',')})`;
}

// Runs once a day from the database job. Every reminder is claimed in the log
// before it is sent, so repeated or parallel runs never send it twice. A claim
// whose message failed for a temporary reason is released for the next run.
async function sendReminders(config, fetcher, now = Date.now()) {
  const today = serviceToday(now);
  const due = await latestDue(config, fetcher, today, -DIGEST_OVERDUE_DAYS, REMINDER_DAYS);

  // Customers: once a week before (2–7 days left) and once on the last day. A record
  // entered after the morning run with "today" as its date is still reminded next morning.
  const candidates = due.filter(item => item.days >= -1 && item.days <= REMINDER_DAYS)
    .filter(item => { const customer = item.record.vehicles.customers; return Number.isSafeInteger(customer.telegram_user_id) && customer.reminders_enabled !== false; })
    .map(item => ({ ...item, stage: item.days <= 1 ? 'day' : 'week' }));
  let customersSent = 0;
  if (candidates.length) {
    const claimed = await databaseRequest(config, '/rest/v1/service_reminders?on_conflict=record_id,stage,due_on', {
      method: 'POST', headers: claimJson,
      body: JSON.stringify(candidates.map(item => ({ record_id: item.record.id, stage: item.stage, due_on: item.record.next_due_on }))),
    }, fetcher);
    const mine = new Set((Array.isArray(claimed) ? claimed : []).map(row => `${row.record_id}:${row.stage}:${row.due_on}`));
    const byCustomer = new Map();
    for (const item of candidates.filter(entry => mine.has(`${entry.record.id}:${entry.stage}:${entry.record.next_due_on}`))) {
      const customer = item.record.vehicles.customers;
      if (!byCustomer.has(customer.id)) byCustomer.set(customer.id, { customer, items: [] });
      byCustomer.get(customer.id).items.push(item);
    }
    for (const { customer, items } of byCustomer.values()) {
      items.sort((a, b) => a.days - b.days);
      const result = await sendTelegram(config, customer.telegram_user_id, reminderText(customer, items), fetcher);
      const rows = `/rest/v1/service_reminders?${reminderRows(items)}`;
      if (result === 'sent') customersSent++;
      if (result === 'sent') await databaseRequest(config, rows, { method: 'PATCH', headers: minimalJson, body: '{"delivered":true}' }, fetcher).catch(() => {});
      if (result === 'retry') await databaseRequest(config, rows, { method: 'DELETE', headers: { prefer: 'return=minimal' } }, fetcher).catch(() => {});
    }
  }

  // Administrators: one summary a day, only when somebody needs a call.
  const calls = [...due].sort((a, b) => a.days - b.days);
  let adminsSent = 0;
  if (calls.length) {
    const staff = await databaseRequest(config, '/rest/v1/service_staff?digest_enabled=eq.true&select=telegram_user_id&limit=100', { method: 'GET', headers: readHeaders }, fetcher);
    const ids = (Array.isArray(staff) ? staff : []).map(row => row.telegram_user_id).filter(Number.isSafeInteger);
    const claimed = ids.length ? await databaseRequest(config, '/rest/v1/staff_digests?on_conflict=telegram_user_id,sent_on', {
      method: 'POST', headers: claimJson, body: JSON.stringify(ids.map(id => ({ telegram_user_id: id, sent_on: today }))),
    }, fetcher) : [];
    const text = digestText(today, calls);
    for (const row of Array.isArray(claimed) ? claimed : []) {
      const result = await sendTelegram(config, row.telegram_user_id, text, fetcher);
      const target = `/rest/v1/staff_digests?telegram_user_id=eq.${row.telegram_user_id}&sent_on=eq.${today}`;
      if (result === 'sent') adminsSent++;
      if (result === 'sent') await databaseRequest(config, target, { method: 'PATCH', headers: minimalJson, body: '{"delivered":true}' }, fetcher).catch(() => {});
      if (result === 'retry') await databaseRequest(config, target, { method: 'DELETE', headers: { prefer: 'return=minimal' } }, fetcher).catch(() => {});
    }
  }
  return { ok: true, today, customers: customersSent, admins: adminsSent };
}

// The daily job proves itself with a random 64-character secret stored only in the
// database. Malformed values are refused without touching the database, and the
// stored value is cached for five minutes so a flood of guesses costs nothing.
const CRON_SECRET_TTL = 5 * 60 * 1000;
async function cronAuthorized(config, received, fetcher, cache, now = Date.now()) {
  if (typeof received !== 'string' || !/^[0-9a-f]{64}$/.test(received)) return false;
  if (!cache.until || cache.until < now) {
    const row = firstRow(await databaseRequest(config, '/rest/v1/avto_internal_secrets?name=eq.reminder_cron&select=value&limit=1', { method: 'GET', headers: readHeaders }, fetcher));
    cache.value = typeof row?.value === 'string' && row.value.length >= 48 ? row.value : '';
    cache.until = now + CRON_SECRET_TTL;
  }
  return Boolean(cache.value) && matchesSecret(received, cache.value);
}

function contactReply(config, chatId, text, openApp = false) {
  const reply = { method: 'sendMessage', chat_id: chatId, text };
  if (openApp && config.miniAppUrl) reply.reply_markup = { inline_keyboard: [[{ text: 'Kabinetni ochish', web_app: { url: config.miniAppUrl } }]] };
  return reply;
}

// Called only after the webhook secret was verified, so the update really comes
// from Telegram. A contact links an account only when it is the sender's own
// number (contact.user_id === from.id), which Telegram guarantees for the
// "share my phone number" flow used by the Mini App.
async function linkContact(config, update, fetcher) {
  const message = update.message;
  const from = message?.from;
  if (message?.chat?.type !== 'private' || from?.is_bot !== false || !Number.isSafeInteger(from?.id) || from.id <= 0 || message.chat.id !== from.id) return { ok: true };
  const chatId = from.id;
  if (message.contact.user_id !== from.id) return contactReply(config, chatId, 'Iltimos, faqat o‘zingizning telefon raqamingizni ulashing.');
  const phone = normalizeUzPhone(message.contact.phone_number);
  if (!phone) return contactReply(config, chatId, 'Hozircha faqat O‘zbekiston (+998) raqamlari qabul qilinadi.');
  try {
    const firstName = titleCase(cleanText(from.first_name, 80)) || 'Mijoz';
    const lastName = titleCase(cleanText(from.last_name, 80));
    await databaseRequest(config, '/rest/v1/telegram_profiles?on_conflict=telegram_user_id', {
      method: 'POST', headers: upsertJson,
      body: JSON.stringify([{ telegram_user_id: from.id, first_name: firstName, last_name: lastName, username: cleanText(from.username, 32), language_code: cleanText(from.language_code, 16) }]),
    }, fetcher);
    const own = firstRow(await databaseRequest(config, `/rest/v1/customers?telegram_user_id=eq.${from.id}&select=id,phone_normalized&limit=1`, { method: 'GET', headers: readHeaders }, fetcher));
    const matches = await databaseRequest(config, `/rest/v1/customers?phone_normalized=eq.${phone.digits}&select=id,telegram_user_id&limit=2`, { method: 'GET', headers: readHeaders }, fetcher);
    const conflict = () => contactReply(config, chatId, 'Bu raqam boshqa mijoz kartasiga biriktirilgan. Iltimos, servis administratoriga murojaat qiling.');
    const cards = Array.isArray(matches) ? matches : [];
    if (own) {
      // Already linked: the number may change only if no other card uses it.
      if (cards.some(row => row.id !== own.id)) return conflict();
      if (own.phone_normalized !== phone.digits) {
        await databaseRequest(config, `/rest/v1/customers?id=eq.${encodeURIComponent(own.id)}`, { method: 'PATCH', headers: writeJson, body: JSON.stringify({ phone: phone.phone }) }, fetcher);
      }
      return contactReply(config, chatId, 'Telefon raqamingiz yangilandi ✅', true);
    }
    // Not linked yet: refuse claimed cards and ambiguous duplicates; link a single free card.
    if (cards.length > 1 || cards.some(row => row.telegram_user_id !== null && row.telegram_user_id !== undefined)) return conflict();
    const unlinked = cards[0];
    if (unlinked) {
      // The telegram_user_id filter makes the link atomic: a card already claimed is never taken over.
      const linked = firstRow(await databaseRequest(config, `/rest/v1/customers?id=eq.${encodeURIComponent(unlinked.id)}&telegram_user_id=is.null`, { method: 'PATCH', headers: writeJson, body: JSON.stringify({ telegram_user_id: from.id }) }, fetcher));
      if (!linked) return conflict();
    } else {
      await databaseRequest(config, '/rest/v1/customers', { method: 'POST', headers: writeJson, body: JSON.stringify([{ telegram_user_id: from.id, first_name: firstName, last_name: lastName, phone: phone.phone }]) }, fetcher);
    }
    return contactReply(config, chatId, 'Raqamingiz tasdiqlandi ✅ Endi kabinetingizni ochishingiz mumkin.', true);
  } catch {
    // Reply with 200 so Telegram does not retry the same update in a loop.
    return contactReply(config, chatId, 'Hozir raqamni ulab bo‘lmadi. Birozdan so‘ng qayta urinib ko‘ring.');
  }
}

// Every Mini App action. Each one verifies the Telegram identity itself.
const miniAppActions = {
  'miniapp-session': miniAppSession,
  'admin-dashboard': adminDashboard,
  'admin-overview': adminOverview,
  'admin-create-customer': adminCreateCustomer,
  'admin-update-customer': adminUpdateCustomer,
  'admin-delete-customer': adminDeleteCustomer,
  'admin-vehicles': adminVehicles,
  'admin-create-vehicle': adminCreateVehicle,
  'admin-update-vehicle': adminUpdateVehicle,
  'admin-delete-vehicle': adminDeleteVehicle,
  'admin-service-records': adminServiceRecords,
  'admin-create-service-record': adminCreateServiceRecord,
  'admin-update-service-record': adminUpdateServiceRecord,
  'admin-delete-service-record': adminDeleteServiceRecord,
  'admin-set-digest': adminSetDigest,
  'admin-staff': adminStaff,
  'admin-grant-staff': adminGrantStaff,
  'admin-revoke-staff': adminRevokeStaff,
  'customer-vehicles': customerVehicles,
  'customer-update-profile': customerUpdateProfile,
  'customer-update-vehicle': customerUpdateVehicle,
  'customer-delete-vehicle': customerDeleteVehicle,
  'customer-set-reminders': customerSetReminders,
};

export function createEdgeHandler({ env, fetcher = fetch }) {
  const cronSecret = {};
  return async request => {
    const path = new URL(request.url).pathname.replace(/\/$/, '');
    const validPaths = ['', `/${FUNCTION_NAME}`, `/functions/v1/${FUNCTION_NAME}`];
    let config;
    try { config = configFromEnv(env); } catch { return new Response(JSON.stringify({ error: 'server_configuration_required' }), { status: 503, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } }); }
    const origin = request.headers.get('origin');
    const allowedOrigin = origin === DASHBOARD_ORIGIN || origin === config.miniAppOrigin ? origin : null;
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'Origin' };
    if (allowedOrigin) {
      headers['access-control-allow-origin'] = allowedOrigin;
      headers['access-control-allow-headers'] = 'content-type, x-avto-setup-secret';
      headers['access-control-allow-methods'] = 'POST, OPTIONS';
    }
    const send = (status, body) => new Response(JSON.stringify(body), { status, headers });
    if (!validPaths.includes(path)) return send(404, { error: 'not_found' });
    if (request.method === 'OPTIONS') return new Response(null, { status: allowedOrigin ? 204 : 403, headers });
    if (!['GET', 'POST'].includes(request.method)) return send(405, { error: 'method_not_allowed' });
    // Health checks do not invoke Telegram and do not verify that a token is valid.
    if (request.method === 'GET') return send(200, { status: 'ok', service: 'avto-telegram-bot', setupEnabled: validSetupSecret(config.setupSecret), miniAppConfigured: Boolean(config.miniAppUrl) });
    try {
      const setupHeader = request.headers.get('x-avto-setup-secret');
      if (setupHeader !== null) {
        if (!validSetupSecret(config.setupSecret) || !(await matchesSecret(setupHeader, config.setupSecret))) return send(401, { error: 'unauthorized' });
        return send(200, await setup(config, await readJson(request, 4096), fetcher));
      }
      const cronHeader = request.headers.get('x-avto-cron-secret');
      if (cronHeader !== null) {
        if (!(await cronAuthorized(config, cronHeader, fetcher, cronSecret))) return send(401, { error: 'unauthorized' });
        const job = await readJson(request, 4096);
        if (job?.action !== 'send-reminders') return send(400, { error: 'invalid_action' });
        return send(200, await sendReminders(config, fetcher));
      }
      const body = await readJson(request, 65536);
      if (typeof body?.action === 'string' && Object.hasOwn(miniAppActions, body.action)) return send(200, await miniAppActions[body.action](config, body, fetcher));
      const webhookSecret = await deriveWebhookSecret(config.token, config.webhookUrl);
      if (!(await matchesSecret(request.headers.get('x-telegram-bot-api-secret-token'), webhookSecret))) return send(401, { error: 'unauthorized' });
      if (!Number.isSafeInteger(body?.update_id) || body.update_id < 0) return send(400, { error: 'invalid_update' });
      if (body.message?.contact && typeof body.message.contact === 'object') return send(200, await linkContact(config, body, fetcher));
      return send(200, replyForUpdate(body, config) || { ok: true });
    } catch (error) {
      // Every expected failure is thrown as { status, code }; anything else is a bug and stays hidden.
      if (!Number.isInteger(error?.status) || typeof error?.code !== 'string') return send(500, { error: 'internal_error' });
      return send(error.status, { error: error.code, ...(error.stage ? { stage: error.stage } : {}) });
    }
  };
}
