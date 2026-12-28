'use strict';
// Synthetic data only. Telegram and the database are fakes; nothing here uses the network.
process.env.TZ = 'UTC';   // as on Cloud Functions

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildChatIdMap, planReminders, runReminders, isDryRun } = require('../telegramReminder');

const NOW = Date.parse('2026-06-30T01:00:00Z');   // 9:00 AM MYT
const DAY = 86400000;
const TOKEN = '123456:FAKE-token';
const STAFF = {
  uidA: { role: 'salesman', salesman: 'Sales A', telegramChatId: '1001' },
  uidC: { role: 'salesman', salesman: 'Sales C' },
  uidM: { role: 'management', telegramChatId: '1009' },
};
const dateAgo = days => new Date(NOW - days * DAY).toISOString().slice(0, 10);
const invoice = over => ({
  id: 'i1', invoiceNo: 'INV-1', customer: 'Customer One', invoiceDate: dateAgo(45), salesman: 'Sales A', amount: 1000, sst: 80, ...over,
});
const plan = (inv, notifs = null) => planReminders([inv], STAFF, notifs, NOW);
const loadFixture = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'telegram-reminder.json'), 'utf8'));

// ---- Fakes ----
function fakeDb(data, { failWrites = false } = {}) {
  const writes = [];
  const reads = [];
  return {
    writes, reads,
    ref: p => ({
      once: async () => { reads.push(p); return { val: () => data[p] ?? null }; },
      set: async value => {
        if (failWrites) throw new Error('write refused');
        writes.push({ path: p, value });
      },
    }),
  };
}
function fakeTelegram(reply = () => ({ ok: true })) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const call = { url, method: options.method, body: JSON.parse(options.body) };
    calls.push(call);
    const answer = reply(call);
    return { json: async () => answer };
  };
  return { calls, fetchImpl };
}
function fakeLog() {
  const lines = [];
  const add = (...a) => lines.push(a.map(String).join(' '));
  return { lines, log: add, warn: add, error: add, text: () => lines.join('\n') };
}

// Runs the replaced GitHub Actions script, unchanged, with a fake https module and clock.
async function runLegacy(data, now, reply = () => ({ ok: true })) {
  const messages = [];
  const writes = [];
  const https = {
    request(options, onResponse) {
      let body = '';
      return {
        on() {},
        write(chunk) { body += chunk; },
        end() {
          let answer;
          const node = options.path.split('?')[0].replace(/^\/|\.json$/g, '');
          if (options.hostname === 'api.telegram.org') {
            messages.push(JSON.parse(body));
            answer = reply({ body: JSON.parse(body) });
          } else if (options.method === 'PUT') {
            answer = JSON.parse(body);
            writes.push({ path: node, value: answer });
          } else {
            assert.equal(options.method, 'GET');
            // The old script took its people from invoiceUsers; give it the same records.
            answer = data[node === 'invoiceUsers' ? 'staff' : node] ?? null;
          }
          onResponse({ on: (event, fn) => fn(event === 'data' ? JSON.stringify(answer) : undefined) });
        },
      };
    },
  };
  class FixedDate extends Date { static now() { return now; } }
  const code = fs.readFileSync(path.join(__dirname, 'fixtures', 'legacy-notify.js.txt'), 'utf8');
  // The script's last expression is main()'s promise.
  await vm.runInNewContext(code, {
    require: name => { assert.equal(name, 'https'); return https; },
    process: {
      env: { TELEGRAM_BOT_TOKEN: TOKEN, FIREBASE_DB_URL: 'https://db.invalid', FIREBASE_DB_SECRET: 'x' },
      exit: code => { throw new Error(`legacy script exited with ${code}`); },
    },
    console: fakeLog(), Date: FixedDate, Buffer, URL,
  });
  return { messages, writes };
}

// ---- Planner ----
test('unpaid invoice of 30+ days: exact message and record', () => {
  const { reminders } = plan(invoice({ amount: 1234567.5, sst: 100 }));
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].chatId, '1001');
  assert.equal(reminders[0].invoiceId, 'i1');
  assert.equal(reminders[0].text,
    '⚠️ <b>Invoice Payment Reminder</b>\n\nInvoice No: <b>INV-1</b>\nCustomer: Customer One\n' +
    'Amount: RM 1,234,667.50\nStatus: <b>Unpaid</b>\nDays Outstanding: <b>45 days</b>\n\n' +
    'Please follow up with the customer for payment.\n<i>Reminder #1</i>');
  assert.deepEqual(reminders[0].notificationRecord,
    { lastNotifiedAt: NOW, count: 1, invoiceNo: 'INV-1', salesman: 'Sales A' });
});

test('partial payment shows the balance, with payments as array or object', () => {
  for (const payments of [[{ amount: 300 }, { amount: 200 }], { p1: { amount: 300 }, p2: { amount: 200 } }]) {
    const [r] = plan(invoice({ payments })).reminders;
    assert.equal(r.text,
      '⚠️ <b>Invoice Payment Reminder</b>\n\nInvoice No: <b>INV-1</b>\nCustomer: Customer One\n' +
      'Amount: RM 1,080.00\nBalance Due: <b>RM 580.00</b>\nDays Outstanding: <b>45 days</b>\n\n' +
      'Please follow up with the customer for payment.\n<i>Reminder #1</i>');
  }
});

test('fully paid is skipped', () => {
  assert.equal(plan(invoice({ payments: [{ amount: 1080 }] })).reminders.length, 0);
  assert.equal(plan(invoice({ payments: { p1: { amount: 2000 } } })).reminders.length, 0);
});

test('29 days is skipped, 30 days is sent', () => {
  assert.equal(plan(invoice({ invoiceDate: dateAgo(29) })).reminders.length, 0);
  assert.equal(plan(invoice({ invoiceDate: dateAgo(30) })).reminders.length, 1);
});

test('notified 10 days ago is skipped; 15 days or more is sent again with the next number', () => {
  const at = ms => ({ i1: { lastNotifiedAt: NOW - ms, count: 2 } });
  assert.equal(plan(invoice(), at(10 * DAY)).reminders.length, 0);
  assert.equal(plan(invoice(), at(15 * DAY - 1)).reminders.length, 0);
  for (const days of [15, 20]) {
    const [r] = plan(invoice(), at(days * DAY)).reminders;
    assert.equal(r.notificationRecord.count, 3);
    assert.match(r.text, /<i>Reminder #3<\/i>$/);
  }
});

test('salesman without a chat id is skipped and counted', () => {
  const result = plan(invoice({ salesman: 'Sales C' }));
  assert.equal(result.reminders.length, 0);
  assert.equal(result.skippedNoChatId, 1);
});

test('invoices without id, date or salesman are ignored and not counted', () => {
  const list = [null, invoice({ id: '' }), invoice({ invoiceDate: '' }), invoice({ salesman: '' })];
  const result = planReminders(list, STAFF, null, NOW);
  assert.equal(result.reminders.length, 0);
  assert.equal(result.skippedNoChatId, 0);
});

test('invoices as array and as object give the same result', () => {
  const list = [invoice(), invoice({ id: 'i2', invoiceNo: 'INV-2' })];
  const fromArray = planReminders(list, STAFF, null, NOW);
  assert.equal(fromArray.reminders.length, 2);
  assert.deepEqual(planReminders({ i1: list[0], i2: list[1] }, STAFF, null, NOW), fromArray);
  assert.equal(planReminders(null, null, null, NOW).reminders.length, 0);
});

test('chat id map uses only staff with both a salesman name and a chat id', () => {
  assert.deepEqual(buildChatIdMap(STAFF), { chatIds: { 'Sales A': '1001' }, conflicts: [] });
  assert.deepEqual(buildChatIdMap({ u: { salesman: 'Sales A', telegramChatId: 1001 } }).chatIds, { 'Sales A': '1001' });
  assert.deepEqual(buildChatIdMap(null), { chatIds: {}, conflicts: [] });
});

test('two chat ids for one salesman: same choice in any order, and reported', () => {
  const u1 = { salesman: 'Sales A', telegramChatId: '1001' };
  const u2 = { salesman: 'Sales A', telegramChatId: '1002' };
  const expected = { chatIds: { 'Sales A': '1002' }, conflicts: ['Sales A'] };
  assert.deepEqual(buildChatIdMap({ u1, u2 }), expected);
  assert.deepEqual(buildChatIdMap({ u2, u1 }), expected);
  assert.deepEqual(buildChatIdMap({ u1, u2: { ...u1 } }).conflicts, []);
});

// ---- Sending ----
test('sends, then records only what Telegram accepted', async () => {
  const db = fakeDb({ invoices: { invoices: [invoice(), invoice({ id: 'i2', invoiceNo: 'INV-2' })] }, staff: STAFF });
  const telegram = fakeTelegram(c => c.body.text.includes('INV-2') ? { ok: false, description: 'Bad Request' } : { ok: true });
  const log = fakeLog();
  await runReminders({ db, token: TOKEN, now: NOW, fetchImpl: telegram.fetchImpl, log });

  assert.deepEqual(db.reads.sort(), ['invoiceNotifications', 'invoices', 'staff']);
  assert.equal(telegram.calls.length, 2);
  assert.equal(telegram.calls[0].url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.equal(telegram.calls[0].method, 'POST');
  assert.equal(telegram.calls[0].body.chat_id, '1001');
  assert.equal(telegram.calls[0].body.parse_mode, 'HTML');
  assert.deepEqual(db.writes, [{
    path: 'invoiceNotifications/i1',
    value: { lastNotifiedAt: NOW, count: 1, invoiceNo: 'INV-1', salesman: 'Sales A' },
  }]);
  assert.match(log.text(), /Telegram error for INV-2: Bad Request/);
  assert.match(log.text(), /Sent: 1 reminder/);
});

test('no token: warns, sends and writes nothing', async () => {
  const db = fakeDb({ invoices: { invoices: [invoice()] }, staff: STAFF });
  const telegram = fakeTelegram();
  const log = fakeLog();
  await runReminders({ db, token: '', now: NOW, fetchImpl: telegram.fetchImpl, log });
  assert.match(log.text(), /TELEGRAM_BOT_TOKEN is not set/);
  assert.equal(telegram.calls.length, 0);
  assert.deepEqual(db.writes, []);
});

test('dry run sends and writes nothing, with or without a token', async () => {
  for (const token of [TOKEN, '']) {
    const db = fakeDb({ invoices: { invoices: [invoice()] }, staff: STAFF });
    const telegram = fakeTelegram();
    const log = fakeLog();
    await runReminders({ db, token, dryRun: true, now: NOW, fetchImpl: telegram.fetchImpl, log });
    assert.match(log.text(), /Would send reminder #1 — INV-1/);
    assert.equal(telegram.calls.length, 0);
    assert.deepEqual(db.writes, []);
    assert.ok(!log.text().includes('1001'), 'no chat id in the log');
  }
});

test('dry run flag', () => {
  for (const v of ['true', 'TRUE', '1', 'yes', 'ture']) assert.equal(isDryRun(v), true, v);
  for (const v of [undefined, '', ' ', 'false', 'False', '0', 'no', 'off']) assert.equal(isDryRun(v), false, String(v));
});

test('one failure does not stop the rest, and the token and chat ids are never logged', async () => {
  const staff = { ...STAFF, uidB: { salesman: 'Sales A', telegramChatId: '1002' } };
  const db = fakeDb({ invoices: { invoices: [invoice(), invoice({ id: 'i2', invoiceNo: 'INV-2' }), invoice({ id: 'i3', invoiceNo: 'INV-3' })] }, staff });
  const telegram = fakeTelegram(c => {
    if (c.body.text.includes('INV-1')) throw new Error(`failed: ${c.url}`);
    if (c.body.text.includes('INV-2')) return { ok: false, description: `bad url ${c.url}` };
    return { ok: true };
  });
  const log = fakeLog();
  await runReminders({ db, token: TOKEN, now: NOW, fetchImpl: telegram.fetchImpl, log });
  assert.deepEqual(db.writes.map(w => w.path), ['invoiceNotifications/i3']);
  assert.match(log.text(), /Error notifying for INV-1: .*\[token\]/);
  assert.match(log.text(), /More than one staff record for salesman "Sales A"/);
  for (const secret of [TOKEN, '1001', '1002']) assert.ok(!log.text().includes(secret));
});

test('a failed database write is reported as sent but not saved', async () => {
  const db = fakeDb({ invoices: { invoices: [invoice()] }, staff: STAFF }, { failWrites: true });
  const log = fakeLog();
  await runReminders({ db, token: TOKEN, now: NOW, fetchImpl: fakeTelegram().fetchImpl, log });
  assert.match(log.text(), /Sent, but could not save the reminder for INV-1: write refused/);
});

// ---- Same behaviour as the script it replaced ----
test('same messages and records as the old GitHub Actions script', async () => {
  const asObject = loadFixture();
  const asArray = loadFixture();
  asArray.invoices.invoices = Object.values(asArray.invoices.invoices);
  const reject = c => c.body.text.includes('INV-002') ? { ok: false, description: 'Bad Request' } : { ok: true };

  for (const data of [asObject, asArray]) {
    for (const reply of [() => ({ ok: true }), reject]) {
      for (const now of [NOW, NOW + 5 * DAY, NOW + 40 * DAY, Date.parse('2026-06-30T00:00:00Z'), Date.parse('2026-06-29T23:59:59Z')]) {
        const old = await runLegacy(data, now, reply);
        const db = fakeDb(data);
        const telegram = fakeTelegram(reply);
        await runReminders({ db, token: TOKEN, now, fetchImpl: telegram.fetchImpl, log: fakeLog() });
        assert.ok(old.messages.length > 0);
        assert.deepEqual(telegram.calls.map(c => c.body), old.messages);
        assert.deepEqual(db.writes, old.writes);
      }
    }
  }
});

test('fixture: the expected invoices are picked', () => {
  const data = loadFixture();
  const result = planReminders(data.invoices.invoices, data.staff, data.invoiceNotifications, NOW);
  assert.deepEqual(result.reminders.map(r => [r.invoiceId, r.chatId, r.notificationRecord.count]), [
    ['i01', '1001', 1], ['i02', '1002', 1], ['i04', '1001', 1], ['i07', '1001', 3],
    ['i10', '1002', 1], ['i14', '1002', 1], ['i15', '1002', 1],
  ]);
  assert.equal(result.skippedNoChatId, 2);
});
