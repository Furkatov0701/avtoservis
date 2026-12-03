import { test, expect } from '@playwright/test';

// Screens are saved here for a side-by-side check with the approved design.
const SHOTS = process.env.AVTO_SHOTS_DIR || 'test-results/screens';
const Y = new Date().getFullYear();
// Dates relative to today, in the browser's local calendar, so statuses never depend on the run date.
const d = offset => { const t = new Date(); t.setDate(t.getDate() + offset); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };
const ids = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function sdk(page, { contact = 'shared' } = {}) {
  await page.route('https://telegram.org/js/telegram-web-app.js', route => route.fulfill({ contentType: 'application/javascript', body: `
    window.backCallbacks = new Set(); window.contactRequests = 0; window.closeCalls = 0;
    window.Telegram = { WebApp: {
      initData: 'signed-by-test-server', initDataUnsafe: { user: { id: 1, first_name: 'Forged', role: 'admin' } },
      viewportStableHeight: 844, safeAreaInset: {}, contentSafeAreaInset: {},
      isVersionAtLeast: () => true, ready() {}, expand() {}, setHeaderColor() {}, setBackgroundColor() {}, onEvent() {}, offEvent() {},
      requestContact(callback) { window.contactRequests++; setTimeout(() => callback(${contact === 'shared'}), 10); },
      close() { window.closeCalls++; },
      BackButton: { show() { window.backVisible = true; }, hide() { window.backVisible = false; }, onClick: fn => backCallbacks.add(fn), offClick: fn => backCallbacks.delete(fn) }
    }};` }));
}

// Stand-in for the Edge Function. Role and account always come from this "server".
async function api(page, state) {
  const calls = [];
  await page.route('**/functions/v1/telegram-bot', async route => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'content-type': 'application/json' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const body = route.request().postDataJSON();
    calls.push(body);
    const ok = data => route.fulfill({ status: 200, headers, body: JSON.stringify({ ok: true, ...data }) });
    const fail = (status, error) => route.fulfill({ status, headers, body: JSON.stringify({ error }) });
    switch (body.action) {
      case 'miniapp-session': {
        state.onSession?.(state);
        const customer = state.customer || null;
        return ok({ role: state.role, account: customer ? 'ready' : 'unlinked', profile: state.profile, customer, ...(state.role === 'admin' ? { digestEnabled: state.digestEnabled !== false } : {}) });
      }
      case 'customer-set-reminders': {
        if (!state.customer) return fail(403, 'customer_required');
        state.customer.remindersEnabled = body.enabled;
        return ok({ customer: state.customer });
      }
      case 'admin-set-digest': state.digestEnabled = body.enabled; return ok({ digestEnabled: body.enabled });
      case 'admin-staff': return state.role === 'admin' ? ok({ staff: state.staff || [], canRevoke: state.owner !== false }) : fail(403, 'admin_required');
      case 'admin-grant-staff': {
        const customer = state.customers.find(item => item.id === body.customerId);
        if (!customer) return fail(404, 'customer_not_found');
        if (!customer.linked) return fail(409, 'customer_not_linked');
        state.staff.push({ customerId: customer.id, firstName: customer.first_name, lastName: customer.last_name, self: false });
        return ok({ customerId: customer.id });
      }
      case 'admin-revoke-staff': {
        const entry = state.staff.find(item => item.customerId === body.customerId);
        if (entry?.self) return fail(409, 'cannot_remove_self');
        if (state.owner === false) return fail(403, 'owner_required');
        state.staff = state.staff.filter(item => item.customerId !== body.customerId);
        return ok({ customerId: body.customerId });
      }
      case 'admin-dashboard': return state.role === 'admin' ? ok({ customers: state.customers }) : fail(403, 'admin_required');
      case 'admin-overview': {
        if (state.role !== 'admin') return fail(403, 'admin_required');
        const today = Date.parse(`${d(0)}T00:00:00Z`);
        const due = state.vehicles.flatMap(vehicle => ['tires', 'engine_oil', 'antifreeze', 'tint'].map(type => {
          const latest = vehicle.service_records.filter(r => r.service_type === type).sort((a, b) => b.performed_on.localeCompare(a.performed_on))[0];
          if (!latest?.next_due_on) return null;
          const days = Math.round((Date.parse(`${latest.next_due_on}T00:00:00Z`) - today) / 86400000);
          const owner = state.customers.find(c => c.id === vehicle.customer_id) || { id: vehicle.customer_id, first_name: 'Paloncha', last_name: 'Palonchayev' };
          return days <= 7 ? { id: latest.id, serviceType: type, nextDueOn: latest.next_due_on, days, vehicle: { id: vehicle.id, model: vehicle.model, plate: vehicle.plate }, customer: owner } : null;
        })).filter(Boolean).sort((a, b) => a.days - b.days);
        return ok({ stats: { customers: state.customers.length, thisWeek: due.filter(x => x.days >= 0).length, overdue: due.filter(x => x.days < 0).length }, due });
      }
      case 'admin-create-customer': {
        if (state.customers.some(item => item.phone === body.customer.phone)) return fail(409, 'customer_exists');
        const customer = { id: ids(900 + state.customers.length), firstName: body.customer.firstName, lastName: body.customer.lastName, phone: body.customer.phone };
        state.customers.unshift({ id: customer.id, first_name: customer.firstName, last_name: customer.lastName, phone: customer.phone, linked: false });
        return ok({ customer });
      }
      case 'admin-vehicles': return ok({ vehicles: state.vehicles.filter(vehicle => !body.customerId || vehicle.customer_id === body.customerId) });
      case 'admin-create-vehicle': {
        const vehicle = { id: ids(800 + state.vehicles.length), customer_id: body.customerId, make: body.vehicle.make, model: body.vehicle.model, plate: body.vehicle.plate.toUpperCase(), production_year: null, service_records: [] };
        state.vehicles.unshift(vehicle);
        return ok({ vehicle: { id: vehicle.id, make: vehicle.make, model: vehicle.model, plate: vehicle.plate } });
      }
      case 'admin-service-records': return ok({ records: state.vehicles.find(vehicle => vehicle.id === body.vehicleId)?.service_records || [] });
      case 'admin-create-service-record': {
        const vehicle = state.vehicles.find(item => item.id === body.vehicleId);
        const r = body.record;
        const wheels = r.tirePositions ? Object.fromEntries(Object.entries(r.tirePositions).map(([key, value]) => [key, value || null])) : null;
        const record = { id: ids(700 + vehicle.service_records.length), service_type: r.serviceType, performed_on: r.performedOn, next_due_on: r.nextDueOn || (wheels ? Object.values(wheels).filter(Boolean).sort()[0] : null), tire_positions: wheels };
        vehicle.service_records.unshift(record);
        return ok({ record });
      }
      case 'admin-update-service-record': {
        const vehicle = state.vehicles.find(item => item.service_records.some(record => record.id === body.recordId));
        const record = vehicle?.service_records.find(item => item.id === body.recordId);
        if (!record) return fail(404, 'record_not_found');
        const r = body.record;
        const wheels = r.tirePositions ? Object.fromEntries(Object.entries(r.tirePositions).map(([key, value]) => [key, value || null])) : null;
        Object.assign(record, { performed_on: r.performedOn, next_due_on: wheels ? Object.values(wheels).filter(Boolean).sort()[0] : r.nextDueOn || null, tire_positions: wheels, odometer_km: r.odometerKm ? Number(r.odometerKm) : null });
        return ok({ record });
      }
      case 'admin-delete-service-record': {
        for (const vehicle of state.vehicles) vehicle.service_records = vehicle.service_records.filter(record => record.id !== body.recordId);
        return ok({ deleted: body.recordId });
      }
      case 'admin-update-customer': {
        const customer = state.customers.find(item => item.id === body.customerId);
        if (!customer) return fail(404, 'customer_not_found');
        if (state.customers.some(item => item.id !== customer.id && item.phone === body.customer.phone)) return fail(409, 'customer_exists');
        Object.assign(customer, { first_name: body.customer.firstName, last_name: body.customer.lastName, phone: body.customer.phone });
        return ok({ customer: { id: customer.id, firstName: customer.first_name, lastName: customer.last_name, phone: customer.phone, linked: customer.linked } });
      }
      case 'admin-delete-customer': {
        state.customers = state.customers.filter(item => item.id !== body.customerId);
        state.vehicles = state.vehicles.filter(item => item.customer_id !== body.customerId);
        return ok({ deleted: body.customerId });
      }
      case 'admin-update-vehicle':
      case 'customer-update-vehicle': {
        if (body.action.startsWith('admin-') && state.role !== 'admin') return fail(403, 'admin_required');
        const vehicle = state.vehicles.find(item => item.id === body.vehicleId);
        if (!vehicle) return fail(404, 'vehicle_not_found');
        Object.assign(vehicle, { make: body.vehicle.make, model: body.vehicle.model, plate: body.vehicle.plate, production_year: body.vehicle.productionYear ? Number(body.vehicle.productionYear) : null });
        return ok({ vehicle });
      }
      case 'admin-delete-vehicle':
      case 'customer-delete-vehicle': {
        const vehicle = state.vehicles.find(item => item.id === body.vehicleId);
        if (!vehicle) return fail(404, 'vehicle_not_found');
        if (body.action.startsWith('customer-') && vehicle.service_records.length) return fail(409, 'vehicle_has_records');
        state.vehicles = state.vehicles.filter(item => item.id !== body.vehicleId);
        return ok({ deleted: body.vehicleId });
      }
      case 'customer-vehicles': return state.customer ? ok({ vehicles: state.vehicles }) : ok({ account: 'unlinked', vehicles: [] });
      case 'customer-update-profile': {
        if (!state.customer) return fail(403, 'customer_required');
        Object.assign(state.customer, { firstName: body.profile.firstName, lastName: body.profile.lastName });
        return ok({ customer: state.customer });
      }
      default: return fail(400, 'invalid_action');
    }
  });
  return calls;
}

const malibu = () => ({ id: ids(1), customer_id: ids(11), make: 'Chevrolet', model: 'Malibu 2', plate: '30UUU111', production_year: 2021, customers: { first_name: 'Paloncha', last_name: 'Palonchayev' }, service_records: [
  { id: ids(101), service_type: 'tires', performed_on: d(-194), next_due_on: d(12), odometer_km: 72000, tire_positions: { front_left: d(12), front_right: d(12), rear_left: d(119), rear_right: d(119) } },
  { id: ids(102), service_type: 'antifreeze', performed_on: d(-10), next_due_on: d(180), odometer_km: 85000 },
  { id: ids(103), service_type: 'engine_oil', performed_on: d(-194), next_due_on: d(-8), odometer_km: 72000 },
  { id: ids(104), service_type: 'tint', performed_on: d(-60), next_due_on: d(60) },
] });

test.use({ viewport: { width: 390, height: 844 } });

const MONTHS = ['YANVAR', 'FEVRAL', 'MART', 'APREL', 'MAY', 'IYUN', 'IYUL', 'AVGUST', 'SENTABR', 'OKTABR', 'NOYABR', 'DEKABR'];
// Picks a date on the open drum picker (Kun · Oy · Yil) and confirms it.
async function spinTo(page, iso) {
  const [y, m, dd] = iso.split('-').map(Number);
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('listbox', { name: 'Yil' }).getByRole('option', { name: String(y), exact: true }).click();
  await sheet.getByRole('listbox', { name: 'Oy' }).getByRole('option', { name: MONTHS[m - 1], exact: true }).click();
  await sheet.getByRole('listbox', { name: 'Kun' }).getByRole('option', { name: String(dd), exact: true }).click();
  await expect(sheet.getByRole('status')).toContainText(`${dd} ${MONTHS[m - 1]} ${y}`);
  await sheet.getByRole('button', { name: 'Tanlash' }).click();
  await expect(sheet).toHaveCount(0);
}
async function pickDate(page, field, iso) {
  await page.getByRole('button', { name: new RegExp(`^${field}:`) }).click();
  await spinTo(page, iso);
}

test('admin: home, customers table, adding a customer, a car and a tire record', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const customers = Array.from({ length: 10 }, (_, i) => ({ id: ids(11 + i), first_name: i % 2 ? 'Aliyev' : 'Paloncha', last_name: i % 2 ? 'Valijon' : 'Palonchayev', phone: `+99890000000${i}`, linked: i === 0 }));
  const state = { role: 'admin', profile: { firstName: 'Bosh', lastName: 'Admin' }, customer: null, customers, vehicles: [malibu()] };
  const calls = await api(page, state);
  await sdk(page); await page.goto('/app/');

  // Home: promotion only, five icon-only menu items, no back button.
  await expect(page.getByText('15 % — AKSIYA')).toBeVisible();
  // The header shows the first name instead of "Admin".
  await expect(page.locator('.tg-role')).toHaveText('Bosh');
  await expect(page.getByRole('button', { name: 'Orqaga qaytish' })).toHaveCount(0);
  await expect(page.locator('.tg-nav a')).toHaveCount(5);
  await expect(page.locator('.tg-stats')).toContainText('10MIJOZ');
  await expect(page.locator('.tg-stats .late')).toContainText('1');
  await expect(page.getByRole('button', { name: /Motor moyi · Malibu 2/ })).toContainText('8 kun o‘tdi');
  await page.screenshot({ path: `${SHOTS}/03-admin-bosh.png` });

  // Customers: numbered table, "Ko‘rish" chips, eight rows per page and "Yana....".
  await page.getByRole('link', { name: 'Mijozlar' }).click();
  await expect(page.getByRole('table', { name: 'Mijozlar ro‘yxati' })).toBeVisible();
  await expect(page.getByRole('button', { name: /ko‘rish$/ })).toHaveCount(6);
  await page.screenshot({ path: `${SHOTS}/04-admin-mijozlar.png` });
  await page.getByRole('button', { name: 'Yana....' }).click();
  await expect(page.getByRole('button', { name: /ko‘rish$/ })).toHaveCount(10);
  await page.getByLabel('Ism yoki telefon bo‘yicha mijoz qidirish').fill('aliyev');
  await expect(page.getByRole('button', { name: /ko‘rish$/ })).toHaveCount(5);
  await expect(page.locator('tr.empty')).toHaveCount(0);
  await expect(page.locator('.tg-table')).toContainText('Botga ulanmagan');

  // Add customer: validation, duplicate phone, then success.
  await page.getByRole('link', { name: 'Mijoz qo‘shish' }).click();
  await expect(page.getByRole('heading', { name: 'Mijoz qo‘shish' })).toBeVisible();
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/05-admin-mijoz-qoshish.png` });
  await page.getByRole('button', { name: 'Qo‘shish' }).click();
  await expect(page.getByText('Ismni kiriting.')).toBeVisible();
  await expect(page.getByText('Raqamni +998 va 9 ta raqam bilan kiriting.')).toBeVisible();
  await page.getByLabel('Ism *').fill('Sardor'); await page.getByLabel('Familiya *').fill('Karimov');
  await page.getByLabel('Telefon raqami *').fill('900000000');
  await expect(page.getByLabel('Telefon raqami *')).toHaveValue('+998 (90) 000-00-00');
  await page.getByRole('button', { name: 'Qo‘shish' }).click();
  await expect(page.getByRole('alert')).toHaveText('Bu telefon raqami bilan boshqa mijoz allaqachon qo‘shilgan.');
  await page.getByLabel('Telefon raqami *').fill('+998 93 555 44 33');
  await page.getByRole('button', { name: 'Qo‘shish' }).click();
  expect(calls.find(call => call.action === 'admin-create-customer' && call.customer.phone === '+998935554433')).toBeTruthy();

  // The new customer is selected; the admin adds a car with the green "+".
  await expect(page.locator('.tg-context')).toContainText('Sardor Karimov');
  await expect(page.getByText('Hali mashina yo‘q')).toBeVisible();
  await page.getByRole('link', { name: 'Mashina qo‘shish' }).click();
  // Autocomplete: typing "dam" offers Damas; picking it fills the make and the model.
  await page.getByLabel('Markasi').fill('dam');
  await page.getByRole('option', { name: /Damas\s*Chevrolet/ }).click();
  await expect(page.getByLabel('Markasi')).toHaveValue('Chevrolet');
  await expect(page.getByLabel('Modeli *')).toHaveValue('Damas');
  // Typed names are capitalised.
  await page.getByLabel('Modeli *').fill('cobalt');
  await expect(page.getByLabel('Modeli *')).toHaveValue('Cobalt');
  await page.getByRole('option', { name: 'Cobalt' }).click();
  // Plate: two-digit region + six characters, always upper case; year from 1980.
  await page.getByLabel('Hudud kodi (2 raqam)').fill('0');
  await page.getByLabel('Raqam (6 belgi)').fill('a1');
  await page.getByLabel('Ishlab chiqarilgan yili').fill('1979');
  await page.getByRole('button', { name: 'Qo‘shish' }).click();
  await expect(page.getByText('Hudud kodi 2 raqam, qolgani 6 belgi: A123BC yoki 123ABC.')).toBeVisible();
  await expect(page.getByText(/Yil 1980 dan \d{4} gacha bo‘lsin\./)).toBeVisible();
  await page.getByLabel('Hudud kodi (2 raqam)').fill('01');
  await page.getByLabel('Raqam (6 belgi)').fill('a-123 bc');
  await expect(page.getByLabel('Raqam (6 belgi)')).toHaveValue('A123BC');
  await page.getByLabel('Ishlab chiqarilgan yili').fill('2015');
  await page.screenshot({ path: `${SHOTS}/admin-mashina-qoshish.png` });
  await page.getByRole('button', { name: 'Qo‘shish' }).click();
  await expect(page.getByRole('button', { name: /COBALT/ })).toBeVisible();
  expect(calls.find(call => call.action === 'admin-create-vehicle').vehicle).toEqual({ make: 'Chevrolet', model: 'Cobalt', plate: '01A123BC', productionYear: '2015' });

  // All cars, then the design's car grid and the sections list with next dates.
  await page.getByRole('button', { name: 'Barcha mashinalar' }).click();
  await expect(page.getByRole('button', { name: /MALIBU 2/ })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/06-admin-mashinalar.png` });
  await page.getByRole('button', { name: /MALIBU 2/ }).click();
  await expect(page.getByRole('link', { name: 'Balonlar: 12 kun qoldi' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Motor moyi: 8 kun kechikdi' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/07-admin-bolimlar.png` });

  // Tire detail and a new record with per-wheel dates.
  await page.getByRole('link', { name: 'Balonlar: 12 kun qoldi' }).click();
  await expect(page.locator('.tg-wheel')).toHaveCount(4);
  await expect(page.locator('.tg-tyre.soon')).toHaveCount(2);
  await page.screenshot({ path: `${SHOTS}/admin-balonlar.png` });
  // One pencil (the car); wheel cards and history rows are tapped directly.
  await expect(page.locator('.tg-page .tg-edit-ic')).toHaveCount(1);
  await expect(page.getByText('Tahrirlash uchun balon yoki tarix qatorini bosing')).toBeVisible();
  await expect(page.locator('a.tg-wheel')).toHaveCount(4);
  await page.getByRole('link', { name: 'Ma’lumot kiritish' }).click();
  await expect(page.getByLabel('Kilometr')).toBeVisible();
  // Dates are shown in words; the performed date defaults to today.
  await expect(page.getByRole('button', { name: /^Bajarilgan sana: \d+ [A-Z]+ \d{4}$/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Old chap: tanlanmagan' })).toBeVisible();
  await pickDate(page, 'Old chap', d(-5));
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.getByText('Bajarilgan sanadan oldin bo‘lmasin.')).toBeVisible();
  await page.getByRole('button', { name: /^Old chap:/ }).click();
  await page.screenshot({ path: `${SHOTS}/admin-sana-baraban.png` });
  await spinTo(page, `${Y + 1}-01-15`);
  await expect(page.getByRole('button', { name: `Old chap: 15 YANVAR ${Y + 1}` })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/admin-xizmat-yozuvi.png` });
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.locator('.tg-wheel.front_left')).toContainText(`15 YANVAR ${Y + 1}`);
  const saved = calls.find(call => call.action === 'admin-create-service-record');
  expect(saved.record.tirePositions).toEqual({ front_left: `${Y + 1}-01-15`, front_right: '', rear_left: '', rear_right: '' });

  // Each wheel has an edit button: correct the front-right date of the saved record.
  await page.getByRole('link', { name: 'Old o‘ng: tahrirlash' }).click();
  await expect(page.getByRole('heading', { name: 'Balonlar: tahrirlash' })).toBeVisible();
  await expect(page.getByRole('button', { name: `Old chap: 15 YANVAR ${Y + 1}` })).toBeVisible();
  // The tapped wheel's picker opens straight away.
  await expect(page.getByRole('dialog', { name: 'Old o‘ng — keyingi sana' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/admin-balon-tahrirlash.png` });
  await spinTo(page, `${Y + 1}-02-20`);
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.locator('.tg-wheel.front_right')).toContainText(`20 FEVRAL ${Y + 1}`);
  expect(calls.find(call => call.action === 'admin-update-service-record').record.tirePositions.front_right).toBe(`${Y + 1}-02-20`);

  // Tint has no kilometre field; a mistaken record can be deleted after confirmation.
  await page.getByLabel('Xizmat turini tanlang').selectOption('tint');
  await page.getByRole('link', { name: 'Ma’lumot kiritish' }).click();
  await expect(page.getByLabel('Kilometr')).toHaveCount(0);
  // Quick choice "+1 yil" counts from the performed date (today); Escape closes without changes.
  await page.getByRole('button', { name: /^Keyingi almashtirish sanasi:/ }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Keyingi almashtirish sanasi: tanlanmagan' })).toBeVisible();
  await page.getByRole('button', { name: /^Keyingi almashtirish sanasi:/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '+1 yil' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Tanlash' }).click();
  // Same rule as the app: 29 February + 1 year becomes 28 February.
  const [, tm, td] = d(0).split('-').map(Number);
  const nextYear = `${Y + 1}-${String(tm).padStart(2, '0')}-${String(Math.min(td, new Date(Y + 1, tm, 0).getDate())).padStart(2, '0')}`;
  const [ny, nm, nd] = nextYear.split('-').map(Number);
  await expect(page.getByRole('button', { name: `Keyingi almashtirish sanasi: ${nd} ${MONTHS[nm - 1]} ${ny}` })).toBeVisible();
  await page.getByRole('button', { name: 'Bekor qilish' }).click();
  const tintRows = page.locator('.tg-hist');
  await expect(tintRows).toHaveCount(1);
  await expect(tintRows.first()).not.toContainText('km');
  await page.locator('a.tg-hist').first().click();
  await page.getByRole('button', { name: 'Yozuvni o‘chirish' }).click();
  await page.getByRole('button', { name: 'Ha, o‘chirish' }).click();
  await expect(page.getByText('Hali ma’lumot yo‘q')).toBeVisible();
  expect(calls.some(call => call.action === 'admin-delete-service-record')).toBe(true);
  await page.getByLabel('Xizmat turini tanlang').selectOption('tires');

  // The Telegram back button walks back through the app.
  expect(await page.evaluate(() => backVisible)).toBe(true);
  await page.evaluate(() => [...backCallbacks].forEach(fn => fn()));
  await expect(page.getByRole('link', { name: /^Balonlar: / })).toBeVisible();
  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  expect(errors).toEqual([]);
});

test('customer: cars, sections, service dates, tires, profile and editing', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const second = { ...malibu(), id: ids(2), model: 'Cobalt', plate: '01A123BC', service_records: [] };
  const state = { role: 'user', profile: { firstName: 'Paloncha', lastName: '' }, customer: { id: ids(11), firstName: 'Paloncha', lastName: 'Palonchayev', phone: '+998909999999' }, customers: [], vehicles: [malibu(), second] };
  const calls = await api(page, state);
  await sdk(page); await page.goto('/app/');
  await expect(page.locator('.tg-role')).toHaveText('Paloncha');
  // Customers have no customer list: the third menu item is their profile.
  await expect(page.getByRole('link', { name: 'Mijozlar' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Profil' }).first()).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Motor moyi muddati 8 kun oldin o‘tgan');
  await expect(page.getByRole('link', { name: 'Balonlar: 12 kun qoldi' })).toBeVisible();
  await expect(page.locator('.tg-hero')).toContainText('85 000 km · 2021');
  await page.screenshot({ path: `${SHOTS}/user-bosh.png` });

  await page.getByRole('link', { name: 'Mashinalar' }).click();
  await expect(page.locator('.tg-grid').getByRole('button', { name: /MALIBU 2/ })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/10-user-mashinalar.png` });
  await page.locator('.tg-grid').getByRole('button', { name: /MALIBU 2/ }).click();
  await expect(page.locator('.tg-svc')).toHaveCount(4);
  await page.screenshot({ path: `${SHOTS}/11-user-bolimlar.png` });

  await page.getByRole('link', { name: 'Antifriz: 180 kun qoldi' }).click();
  await expect(page.locator('.tg-next')).toContainText('180 kun qoldi');
  await expect(page.locator('.tg-hist')).toHaveCount(1);
  await page.screenshot({ path: `${SHOTS}/13-user-antifriz.png` });
  await page.getByLabel('Xizmat turini tanlang').selectOption('tires');
  await expect(page.locator('.tg-wheel')).toHaveCount(4);
  await expect(page.locator('.tg-wheel.rear_left')).toContainText('119 kun');
  await page.screenshot({ path: `${SHOTS}/12-user-balonlar.png` });
  await expect(page.getByRole('link', { name: 'Ma’lumot kiritish' })).toHaveCount(0);
  await expect(page.locator('a.tg-wheel, a.tg-hist, .tg-tap-hint')).toHaveCount(0);

  // Profile card: name, car with plate, phone, edit and exit.
  await page.getByRole('link', { name: 'Profil' }).first().click();
  await expect(page.getByRole('heading', { name: 'PALONCHA PALONCHAYEV' })).toBeVisible();
  await expect(page.getByLabel('Davlat raqami 30 UUU111')).toBeVisible();
  await expect(page.getByText('+998 (90) 999-99-99')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/16-user-profil.png` });
  await page.getByRole('button', { name: 'CHIQISH' }).click();
  expect(await page.evaluate(() => closeCalls)).toBe(1);
  await page.getByRole('link', { name: 'TAHRIRLASH', exact: true }).click();
  await page.getByLabel('Ism *').fill('Alisher');
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.getByRole('heading', { name: 'ALISHER PALONCHAYEV' })).toBeVisible();
  expect(calls.find(call => call.action === 'customer-update-profile').profile).toEqual({ firstName: 'Alisher', lastName: 'Palonchayev' });
  expect(calls.some(call => call.action.startsWith('admin-'))).toBe(false);
  expect(errors).toEqual([]);
});

test('customer: corrects own car details; deletes only a car without service history', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const second = { ...malibu(), id: ids(2), model: 'Cobalt', plate: '01A123BC', production_year: null, service_records: [] };
  const state = { role: 'user', profile: { firstName: 'Ali', lastName: '' }, customer: { id: ids(11), firstName: 'Ali', lastName: 'Valiyev', phone: '+998909999999' }, customers: [], vehicles: [malibu(), second] };
  const calls = await api(page, state);
  await sdk(page); await page.goto('/app/');
  await page.getByRole('link', { name: 'Mashinalar' }).click();
  await page.locator('.tg-grid').getByRole('button', { name: /MALIBU 2/ }).click();
  // The car card in Bo'limlar has a pencil button.
  await page.getByRole('link', { name: 'Mashinani tahrirlash' }).click();
  await expect(page.getByRole('heading', { name: 'Mashinani tahrirlash' })).toBeVisible();
  await expect(page.getByLabel('Modeli *')).toHaveValue('Malibu 2');
  await expect(page.getByLabel('Hudud kodi (2 raqam)')).toHaveValue('30');
  await expect(page.getByLabel('Raqam (6 belgi)')).toHaveValue('UUU111');
  await expect(page.getByLabel('Ishlab chiqarilgan yili')).toHaveValue('2021');
  // A car with service history cannot be deleted by the customer.
  await expect(page.getByRole('button', { name: 'Mashinani o‘chirish' })).toHaveCount(0);
  await expect(page.getByText(/faqat servis administratori o‘chira oladi/)).toBeVisible();
  await page.getByLabel('Raqam (6 belgi)').fill('a777aa');
  await page.getByLabel('Ishlab chiqarilgan yili').fill('1975');
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.getByText(/Yil 1980 dan \d{4} gacha bo‘lsin\./)).toBeVisible();
  await page.getByLabel('Ishlab chiqarilgan yili').fill('2020');
  await page.screenshot({ path: `${SHOTS}/user-mashina-tahrirlash.png` });
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.locator('.tg-hero')).toContainText('2020');
  await expect(page.getByLabel('Davlat raqami 30 A777AA')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/user-bolimlar-tahrir.png` });
  expect(calls.find(call => call.action === 'customer-update-vehicle')).toMatchObject({ vehicleId: ids(1), vehicle: { model: 'Malibu 2', plate: '30A777AA', productionYear: '2020' } });

  // The car without history is deleted from the profile, after confirmation.
  await page.getByRole('link', { name: 'Profil' }).first().click();
  await page.getByRole('link', { name: 'COBALT: tahrirlash' }).click();
  await page.getByRole('button', { name: 'Mashinani o‘chirish' }).click();
  await expect(page.getByText('Mashina butunlay o‘chiriladi. Ishonchingiz komilmi?')).toBeVisible();
  await page.getByRole('button', { name: 'Ha, o‘chirish' }).click();
  await expect(page.locator('.tg-grid').getByRole('button')).toHaveCount(1);
  await expect(page.locator('.tg-grid')).not.toContainText('COBALT');
  expect(calls.some(call => call.action.startsWith('admin-'))).toBe(false);
  expect(errors).toEqual([]);
});

test('admin: corrects or deletes a customer and a car', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const customers = [
    { id: ids(11), first_name: 'Paloncha', last_name: 'Palonchayev', phone: '+998900000000', linked: true },
    { id: ids(12), first_name: 'Vali', last_name: 'Xato', phone: '+998911111111', linked: false },
  ];
  const state = { role: 'admin', profile: { firstName: 'Bosh', lastName: 'Admin' }, customer: null, customers, vehicles: [malibu()] };
  const calls = await api(page, state);
  await sdk(page); await page.goto('/app/');
  await page.getByRole('link', { name: 'Mijozlar' }).click();
  const fits = async () => { for (const width of [320, 390]) { await page.setViewportSize({ width, height: 800 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); } };
  await fits();
  // The table has no pencil for now; the customer is edited from the Mashinalar context line.
  await expect(page.locator('.tg-table .tg-edit-ic')).toHaveCount(0);
  await page.getByRole('button', { name: 'Paloncha Palonchayev: ko‘rish' }).click();
  await page.getByRole('link', { name: 'Mijozni tahrirlash' }).click();
  await fits();
  await expect(page.getByRole('heading', { name: 'Mijozni tahrirlash' })).toBeVisible();
  await expect(page.getByLabel('Telefon raqami *')).toHaveValue('+998 (90) 000-00-00');
  await page.getByLabel('Telefon raqami *').fill('911111111');
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.getByRole('alert')).toHaveText('Bu telefon raqami bilan boshqa mijoz allaqachon qo‘shilgan.');
  await page.getByLabel('Telefon raqami *').fill('935554433');
  await page.getByLabel('Ism *').fill('aziz');
  await expect(page.getByLabel('Ism *')).toHaveValue('Aziz');
  await page.screenshot({ path: `${SHOTS}/admin-mijoz-tahrirlash.png` });
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.locator('.tg-context')).toContainText('Aziz Palonchayev');
  await page.getByRole('link', { name: 'Mijozlar' }).click();
  await expect(page.locator('.tg-table')).toContainText('Aziz Palonchayev');
  await expect(page.locator('.tg-table')).toContainText('+998 (93) 555-44-33');

  // Delete the mistaken customer.
  await page.getByRole('button', { name: 'Vali Xato: ko‘rish' }).click();
  await page.getByRole('link', { name: 'Mijozni tahrirlash' }).click();
  await page.getByRole('button', { name: 'Mijozni o‘chirish' }).click();
  await page.getByRole('button', { name: 'Ha, o‘chirish' }).click();
  await expect(page.getByRole('table', { name: 'Mijozlar ro‘yxati' })).not.toContainText('Vali Xato');
  expect(calls.find(call => call.action === 'admin-delete-customer').customerId).toBe(ids(12));

  // Correct a car from the context line in Bo'limlar, then delete it with its history.
  await page.getByRole('button', { name: 'Aziz Palonchayev: ko‘rish' }).click();
  await expect(page.getByRole('link', { name: 'Mijozni tahrirlash' })).toBeVisible();
  await page.getByRole('button', { name: /MALIBU 2/ }).click();
  await expect(page.locator('.tg-context .tg-edit-ic')).toHaveCount(0);
  await expect(page.locator('.tg-search-row').getByRole('link', { name: 'Mashinani tahrirlash' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/admin-bolimlar-tahrir.png` });
  await page.getByRole('link', { name: 'Balonlar: 12 kun qoldi' }).click();
  await expect(page.locator('.tg-wheel')).toHaveCount(4);
  await expect(page.locator('.tg-search-row').getByLabel('Xizmat turini tanlang')).toBeVisible();
  await expect(page.locator('.tg-search-row').getByRole('link', { name: 'Mashinani tahrirlash' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/admin-balonlar-tahrir.png` });
  await fits();
  await page.getByRole('link', { name: 'Mashinani tahrirlash' }).click();
  await page.getByLabel('Modeli *').fill('malibu');
  // The sample plate predates the plate rule, so the form asks for a valid one.
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.getByText('Hudud kodi 2 raqam, qolgani 6 belgi: A123BC yoki 123ABC.')).toBeVisible();
  await page.getByLabel('Raqam (6 belgi)').fill('777aaa');
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.locator('.tg-context')).toContainText('MALIBU');
  expect(calls.find(call => call.action === 'admin-update-vehicle').vehicle.model).toBe('Malibu');
  await page.getByRole('link', { name: 'Mashinani tahrirlash' }).click();
  await page.getByRole('button', { name: 'Mashinani o‘chirish' }).click();
  await expect(page.getByText('Mashina va uning 4 ta xizmat yozuvi butunlay o‘chiriladi. Ishonchingiz komilmi?')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/admin-mashina-ochirish.png` });
  await page.getByRole('button', { name: 'Ha, o‘chirish' }).click();
  await expect(page.getByText('Hali mashina yo‘q')).toBeVisible();
  expect(calls.some(call => call.action === 'admin-delete-vehicle')).toBe(true);
  expect(errors).toEqual([]);
});

test('admin: a service done years ago can be entered (past year, month and day)', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const state = { role: 'admin', profile: { firstName: 'Bosh', lastName: 'Admin' }, customer: null, customers: [{ id: ids(11), first_name: 'Paloncha', last_name: 'Palonchayev', phone: '+998900000000', linked: true }], vehicles: [malibu()] };
  const calls = await api(page, state);
  await sdk(page); await page.goto('/app/');
  await page.getByRole('link', { name: 'Mashinalar' }).click();
  await page.getByRole('button', { name: /MALIBU 2/ }).click();
  await page.getByRole('link', { name: 'Motor moyi: 8 kun kechikdi' }).click();
  await page.getByRole('link', { name: 'Ma’lumot kiritish' }).click();
  // Quick choices go back in time too.
  await page.getByRole('button', { name: /^Bajarilgan sana:/ }).click();
  for (const label of ['Bugun', 'Kecha', '1 oy oldin', '6 oy oldin', '1 yil oldin']) await expect(page.getByRole('dialog').getByRole('button', { name: label, exact: true })).toBeVisible();
  // The year drum reaches twenty years back.
  await expect(page.getByRole('dialog').getByRole('listbox', { name: 'Yil' }).getByRole('option', { name: String(Y - 20), exact: true })).toHaveCount(1);
  await page.screenshot({ path: `${SHOTS}/admin-sana-otgan.png` });
  await spinTo(page, `${Y - 6}-03-15`);
  await expect(page.getByRole('button', { name: `Bajarilgan sana: 15 MART ${Y - 6}` })).toBeVisible();
  // "+6 oy" counts from the chosen past date.
  await page.getByRole('button', { name: /^Keyingi almashtirish sanasi:/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: '+6 oy' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Tanlash' }).click();
  await expect(page.getByRole('button', { name: `Keyingi almashtirish sanasi: 15 SENTABR ${Y - 6}` })).toBeVisible();
  await page.getByRole('button', { name: 'Saqlash' }).click();
  await expect(page.locator('.tg-hist')).toHaveCount(2);
  expect(calls.find(call => call.action === 'admin-create-service-record').record).toMatchObject({ performedOn: `${Y - 6}-03-15`, nextDueOn: `${Y - 6}-09-15` });
  expect(errors).toEqual([]);
});

test('menu: a car opens its sections under Mashinalar; Market shows "Tez kunda!!"; header shows the first name', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const second = { ...malibu(), id: ids(2), model: 'Cobalt', plate: '01A123BC', service_records: [] };
  const state = { role: 'user', profile: { firstName: 'Alisher', lastName: 'Navoiy' }, customer: { id: ids(11), firstName: 'Alisher', lastName: 'Navoiy', phone: '+998909999999' }, customers: [], vehicles: [malibu(), second] };
  await api(page, state); await sdk(page); await page.goto('/app/');
  await expect(page.locator('.tg-role')).toHaveText('Alisher');
  const nav = page.getByRole('navigation', { name: 'Asosiy menyu' });
  await expect(nav.getByRole('link')).toHaveText(['Bosh', 'Mashina', 'Profil', 'Market', 'Sozlama']);
  await nav.getByRole('link', { name: 'Mashinalar' }).click();
  await page.locator('.tg-grid').getByRole('button', { name: /MALIBU 2/ }).click();
  // The sections belong to the car: "Mashina" stays the active menu item.
  await expect(page.locator('.tg-svc')).toHaveCount(4);
  await expect(nav.getByRole('link', { name: 'Mashinalar' })).toHaveAttribute('aria-current', 'page');
  await page.screenshot({ path: `${SHOTS}/menyu-mashina-bolimlar.png` });
  await page.getByRole('link', { name: 'Antifriz: 180 kun qoldi' }).click();
  await expect(nav.getByRole('link', { name: 'Mashinalar' })).toHaveAttribute('aria-current', 'page');
  await nav.getByRole('link', { name: 'Market' }).click();
  await expect(page.getByRole('heading', { name: 'Market' })).toBeVisible();
  await expect(page.getByText('Tez kunda!!')).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Market' })).toHaveAttribute('aria-current', 'page');
  await page.screenshot({ path: `${SHOTS}/market.png` });
  for (const width of [320, 390]) { await page.setViewportSize({ width, height: 800 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); }
  expect(errors).toEqual([]);
});

test('menu: with a single car, tapping it opens its sections too (customer and admin)', async ({ page }) => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const state = { role: 'user', profile: { firstName: 'Ali', lastName: '' }, customer: { id: ids(11), firstName: 'Ali', lastName: 'Valiyev', phone: '+998909999999' }, customers: [], vehicles: [malibu()] };
  await api(page, state); await sdk(page); await page.goto('/app/');
  const nav = page.getByRole('navigation', { name: 'Asosiy menyu' });
  await nav.getByRole('link', { name: 'Mashinalar' }).click();
  await expect(page.locator('.tg-grid').getByRole('button')).toHaveCount(1);
  await page.locator('.tg-grid').getByRole('button', { name: /MALIBU 2/ }).click();
  await expect(page.locator('.tg-svc')).toHaveCount(4);
  await expect(page.locator('.tg-hero')).toContainText('MALIBU 2');
  // Back, and the car opens its sections again.
  await page.evaluate(() => [...backCallbacks].forEach(fn => fn()));
  await page.locator('.tg-grid').getByRole('button', { name: /MALIBU 2/ }).click();
  await expect(page.locator('.tg-svc')).toHaveCount(4);
  expect(errors).toEqual([]);
});

test('menu: admin taps one of the cars and gets that car\'s sections', async ({ page }) => {
  const second = { ...malibu(), id: ids(2), model: 'Cobalt', plate: '01A123BC', service_records: [] };
  const state = { role: 'admin', profile: { firstName: 'Bosh', lastName: 'Admin' }, customer: null, customers: [{ id: ids(11), first_name: 'Paloncha', last_name: 'Palonchayev', phone: '+998900000000', linked: true }], vehicles: [malibu(), second] };
  await api(page, state); await sdk(page); await page.goto('/app/');
  await page.getByRole('navigation', { name: 'Asosiy menyu' }).getByRole('link', { name: 'Mashinalar' }).click();
  await page.getByRole('button', { name: /COBALT/ }).click();
  await expect(page.locator('.tg-context')).toContainText('COBALT');
  await expect(page.locator('.tg-svc')).toHaveCount(4);
});

test('settings: customers switch bot reminders off and on; admins switch the daily summary', async ({ page }) => {
  const state = { role: 'user', profile: { firstName: 'Ali' }, customer: { id: ids(11), firstName: 'Ali', lastName: 'Valiyev', phone: '+998901234567', remindersEnabled: true }, customers: [], vehicles: [malibu()] };
  const calls = await api(page, state);
  await sdk(page); await page.goto('/app/#/sozlamalar');
  const toggle = page.getByRole('switch', { name: 'Eslatmalar' });
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('Xizmat sanasi yaqinlashganda bot xabar yuboradi')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/eslatma-sozlama-user.png` });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  expect(calls.filter(call => call.action === 'customer-set-reminders').map(call => call.enabled)).toEqual([false]);
  expect(state.customer.remindersEnabled).toBe(false);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');

  const admin = await page.context().newPage();
  const adminState = { role: 'admin', profile: { firstName: 'Bosh', lastName: 'Admin' }, customer: null, customers: [], vehicles: [], digestEnabled: true };
  const adminCalls = await api(admin, adminState);
  await sdk(admin); await admin.goto('/app/#/sozlamalar');
  const digest = admin.getByRole('switch', { name: 'Kunlik hisobot' });
  await expect(digest).toHaveAttribute('aria-checked', 'true');
  await admin.screenshot({ path: `${SHOTS}/eslatma-sozlama-admin.png` });
  await digest.click();
  await expect(digest).toHaveAttribute('aria-checked', 'false');
  expect(adminCalls.find(call => call.action === 'admin-set-digest').enabled).toBe(false);
});

test('admins: Profil → Admin qo‘shish shows customers with "Admin qilish"; grant and revoke ask first', async ({ page }) => {
  const customers = [
    { id: ids(11), first_name: 'Shohruh', last_name: 'Ikhtiyorovich', phone: '+998901112233', linked: true },
    { id: ids(12), first_name: 'Ali', last_name: 'Valiyev', phone: '+998902223344', linked: true },
    { id: ids(13), first_name: 'Vali', last_name: 'Aliyev', phone: '+998903334455', linked: false },
    { id: ids(14), first_name: 'Bosh', last_name: 'Admin', phone: '+998904445566', linked: true },
  ];
  const state = { role: 'admin', profile: { firstName: 'Bosh', lastName: 'Admin' }, customer: null, customers, vehicles: [],
    staff: [{ customerId: ids(14), firstName: 'Bosh', lastName: 'Admin', owner: true, self: true }, { customerId: ids(11), firstName: 'Shohruh', lastName: 'Ikhtiyorovich', owner: false, self: false }] };
  const calls = await api(page, state);
  await sdk(page); await page.goto('/app/#/profil');
  await expect(page.getByRole('link', { name: 'Admin qo‘shish' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/admin-profil.png` });
  await page.getByRole('link', { name: 'Admin qo‘shish' }).click();
  await expect(page.getByRole('heading', { name: 'Adminlar' })).toBeVisible();
  const rows = page.locator('.tg-staff tbody tr');
  // Admins first: yourself ("Siz", no button), then the other admin with "Olib tashlash".
  await expect(rows.nth(0)).toContainText('Bosh Admin');
  await expect(rows.nth(0)).toContainText('Siz');
  await expect(rows.nth(1)).toContainText('ADMIN');
  await expect(page.getByRole('button', { name: 'Ali Valiyev: admin qilish' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Vali Aliyev: botga ulanmagan' })).toBeDisabled();
  await expect(page.getByRole('button', { name: /ko‘rish$/ })).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/admin-adminlar.png` });

  await page.getByRole('button', { name: 'Ali Valiyev: admin qilish' }).click();
  await expect(page.getByRole('alert')).toContainText('Ali Valiyev admin qilinsinmi?');
  await page.screenshot({ path: `${SHOTS}/admin-adminlar-tasdiq.png` });
  expect(calls.some(call => call.action === 'admin-grant-staff')).toBe(false);
  await page.getByRole('button', { name: 'Ha, admin qilish' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Ali Valiyev endi administrator.' })).toBeVisible();
  expect(calls.find(call => call.action === 'admin-grant-staff').customerId).toBe(ids(12));
  await expect(page.getByRole('button', { name: 'Ali Valiyev: adminlikdan olish' })).toBeVisible();

  await page.getByRole('button', { name: 'Shohruh Ikhtiyorovich: adminlikdan olish' }).click();
  await expect(page.getByRole('alert')).toContainText('adminlikdan olinsinmi?');
  await page.screenshot({ path: `${SHOTS}/admin-adminlar-olish.png` });
  await page.getByRole('button', { name: 'Ha, olib tashlash' }).click();
  await expect(page.getByRole('button', { name: 'Shohruh Ikhtiyorovich: admin qilish' })).toBeVisible();
  expect(state.staff.map(item => item.customerId)).toEqual([ids(14), ids(12)]);
  // Customers never see the admin entry.
  const user = await page.context().newPage();
  await api(user, { role: 'user', profile: { firstName: 'A' }, customer: { id: ids(12), firstName: 'A', lastName: '', phone: '+998901234567' }, customers: [], vehicles: [] });
  await sdk(user); await user.goto('/app/#/profil');
  await expect(user.getByRole('link', { name: 'TAHRIRLASH' })).toBeVisible();
  await expect(user.getByRole('link', { name: 'Admin qo‘shish' })).toHaveCount(0);
  await user.goto('about:blank'); await user.goto('/app/#/profil/adminlar');
  await expect(user.getByRole('heading', { name: 'Sahifa topilmadi' })).toBeVisible();
});

test('admins: a regular admin adds but sees no "Olib tashlash"; the owner is marked EGA', async ({ page }) => {
  const customers = [
    { id: ids(11), first_name: 'Ega', last_name: 'Aka', phone: '+998901112233', linked: true },
    { id: ids(12), first_name: 'Ali', last_name: 'Valiyev', phone: '+998902223344', linked: true },
    { id: ids(14), first_name: 'Men', last_name: 'Admin', phone: '+998904445566', linked: true },
  ];
  const state = { role: 'admin', owner: false, profile: { firstName: 'Men' }, customer: null, customers, vehicles: [],
    staff: [{ customerId: ids(11), firstName: 'Ega', lastName: 'Aka', owner: true, self: false }, { customerId: ids(14), firstName: 'Men', lastName: 'Admin', owner: false, self: true }] };
  await api(page, state);
  await sdk(page); await page.goto('/app/#/profil/adminlar');
  const rows = page.locator('.tg-staff tbody tr');
  await expect(rows.nth(0)).toContainText('Siz');
  await expect(rows.nth(1)).toContainText('EGA');
  await expect(rows.nth(1)).toContainText('Ega');
  await expect(page.getByRole('button', { name: /adminlikdan olish$/ })).toHaveCount(0);
  await expect(page.getByText('Adminni faqat servis egasi olib tashlay oladi.')).toBeVisible();
  await page.getByRole('button', { name: 'Ali Valiyev: admin qilish' }).click();
  await page.getByRole('button', { name: 'Ha, admin qilish' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Ali Valiyev endi administrator.' })).toBeVisible();
  // Still no remove buttons for a regular admin, also on the new admin.
  await expect(page.getByRole('button', { name: /adminlikdan olish$/ })).toHaveCount(0);
});

test('an admin removed while the app is open is switched to the customer view on the next action', async ({ page }) => {
  const state = { role: 'admin', profile: { firstName: 'Sobiq' }, customer: { id: ids(12), firstName: 'Sobiq', lastName: '', phone: '+998901234567' }, customers: [], vehicles: [malibu()] };
  await api(page, state);
  await sdk(page); await page.goto('/app/');
  await expect(page.locator('.tg-nav a', { hasText: 'Mijozlar' })).toBeVisible();
  state.role = 'user'; // removed from the admins by the owner
  await page.getByRole('link', { name: 'Mijozlar' }).click();
  await expect(page.locator('.tg-nav a', { hasText: 'Profil' })).toBeVisible();
  await expect(page.locator('.tg-nav a', { hasText: 'Mijozlar' })).toHaveCount(0);
});

test('customer pages cannot open admin screens, even by URL', async ({ page }) => {
  const state = { role: 'user', profile: { firstName: 'A' }, customer: { id: ids(11), firstName: 'A', lastName: '', phone: '+998901234567' }, customers: [], vehicles: [] };
  const calls = await api(page, state);
  await sdk(page); await page.goto('/app/#/mijozlar');
  await expect(page.getByRole('heading', { name: 'Sahifa topilmadi' })).toBeVisible();
  await expect(page.locator('table')).toHaveCount(0);
  expect(calls.some(call => call.action === 'admin-dashboard')).toBe(false);
});

test('first visit: registration without a password links the account through the shared contact', async ({ page }) => {
  let sessions = 0;
  const state = { role: 'user', profile: { firstName: 'Ali', lastName: '' }, customer: null, customers: [], vehicles: [],
    // The bot webhook links the card after the contact is shared (second session request onward).
    onSession: current => { sessions++; if (sessions >= 3 && !current.customer) current.customer = { id: ids(11), firstName: 'Ali', lastName: '', phone: '+998901234567' }; } };
  const calls = await api(page, state);
  await sdk(page); await page.goto('/app/');
  await expect(page.getByRole('heading', { name: 'Akkaunt yaratish' })).toBeVisible();
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  await expect(page.getByLabel('Ism *')).toHaveValue('Ali');
  await page.screenshot({ path: `${SHOTS}/08-user-akkaunt-yaratish.png` });
  await page.getByRole('button', { name: 'Ro‘yxatdan o‘tish' }).click();
  await expect(page.getByText('Familiyangizni kiriting.')).toBeVisible();
  expect(await page.evaluate(() => contactRequests)).toBe(0);
  await page.getByLabel('Familiya *').fill('Valiyev');
  await page.getByRole('button', { name: 'Ro‘yxatdan o‘tish' }).click();
  await expect(page.locator('.tg-role')).toHaveText('Ali', { timeout: 15000 });
  expect(await page.evaluate(() => contactRequests)).toBe(1);
  expect(calls.find(call => call.action === 'customer-update-profile').profile).toEqual({ firstName: 'Ali', lastName: 'Valiyev' });
});

test('registration explains a declined contact and stays on the form', async ({ page }) => {
  await api(page, { role: 'user', profile: { firstName: 'Ali', lastName: 'Valiyev' }, customer: null, customers: [], vehicles: [] });
  await sdk(page, { contact: 'declined' }); await page.goto('/app/');
  await page.getByRole('button', { name: 'Ro‘yxatdan o‘tish' }).click();
  await expect(page.getByRole('alert')).toHaveText('Raqam ulashilmadi. Kabinetga kirish uchun telefon raqamingizni ulashing.');
  await expect(page.getByRole('heading', { name: 'Akkaunt yaratish' })).toBeVisible();
});
