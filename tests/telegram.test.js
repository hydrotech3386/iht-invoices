'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { PROJECT, admin, reset, signUp, signInAnonymously, canRead, canWrite } = require('./helpers');

const { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE, EMULATOR_LOG } = process.env;
if (!TOKEN || !TELEGRAM_API_BASE || !EMULATOR_LOG) throw new Error('Run with "npm run test:functions".');

// Everyone here is made up. sharedAdmin uses the same Telegram as account1.
const PEOPLE = {
  boss:        { name: 'Boss <One>', role: 'management', telegramChatId: '1001' },
  boss2:       { name: 'Boss Two', role: 'Management', telegramChatId: 1002 },
  admin1:      { name: 'Admin One', role: 'Admin', telegramChatId: '1003' },
  admin2:      { name: 'Admin Two', role: 'admin' },
  account1:    { name: 'Account One', role: 'account', telegramChatId: '1004' },
  sharedAdmin: { name: 'Account One again', role: 'admin', telegramChatId: '1004' },
  account2:    { name: 'Account Two', role: 'account', telegramChatId: ' 1005 ' },
  sales1:      { name: 'Sales One', role: 'salesman', salesman: 'ALPHA', telegramChatId: '1006' },
  sales2:      { name: 'Sales Two', role: 'salesman', salesman: 'BETA' },
  staff1:      { name: 'Staff One', role: 'staff', telegramChatId: '1007' },
  pending:     { name: 'Pending', role: 'pending', salesman: 'GAMMA', telegramChatId: '1008' },
  suspended:   { name: 'Suspended', role: 'suspended', salesman: 'DELTA', telegramChatId: '1009' },
};
const ACTIVE = ['boss', 'admin1', 'account1', 'sales1', 'staff1'];
const HEADINGS = {
  invoiceAdded: '📄 <b>New Invoice Added</b>', invoiceUpdated: '✏ <b>Invoice Updated</b>',
  paymentRecorded: '💰 <b>Payment Recorded</b>', stockReserved: '📌 <b>Stock Reserved</b>',
  costReviewRequest: '💰 <b>Cost Review Request</b>', dateAdjNew: '📅 <b>New Date Adj Request</b>',
  dateAdjUpdated: '📅 <b>Date Adj Request Updated</b>', comment: '💬 <b>New Comment</b>',
  backupReminder: '🔔 <b>Monthly Backup Reminder</b>', reservationExpired: '⌛ <b>Stock Reservation Expired</b>',
  reservationCancelled: '❌ <b>Stock Reservation Cancelled</b>', reservationCollected: '✅ <b>Reserved Stock Collected</b>',
};
const u = {};
let stub, calls, answer;

async function call(name, who, data) {
  const res = await fetch(`http://127.0.0.1:5001/${PROJECT}/asia-southeast1/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(who && { Authorization: `Bearer ${who.token}` }) },
    body: JSON.stringify({ data }),
  });
  const body = await res.text();
  assert.ok(!body.includes(TOKEN), 'the token was returned');
  for (const p of Object.values(PEOPLE)) {
    if (p.telegramChatId) assert.ok(!body.includes(String(p.telegramChatId).trim()), 'a chat id was returned');
  }
  const { result, error } = JSON.parse(body);
  return error ? error.status : result;
}
const message = (event, extra = '') => `${HEADINGS[event]}\n\nInvoice: <b>TEST-001</b>${extra}`;
const send = (who, event, more = {}) => call('telegramSend', who, { event, text: message(event), ...more });
const chats = () => calls.filter(c => c.method === 'sendMessage').map(c => c.body.chat_id).sort();

before(async () => {
  stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => { raw += d; }).on('end', () => {
      const [, token, method] = req.url.match(/^\/bot([^/]+)\/(\w+)$/) || [];
      const c = { token, method, body: JSON.parse(raw || '{}') };
      calls.push(c);
      const [status, reply] = answer(c) || [200, { ok: true, result: { username: 'synthetic_bot' } }];
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
    });
  });
  const { hostname, port } = new URL(TELEGRAM_API_BASE);
  await new Promise((resolve, reject) => stub.once('error', reject).listen(port, hostname, resolve));

  await reset();
  for (const key of Object.keys(PEOPLE)) u[key] = await signUp(`tg-${key.toLowerCase()}@example.com`);
  u.noRecord = await signUp('tg-norecord@example.com');
  u.anonymous = await signInAnonymously();
});
after(() => { stub.closeAllConnections(); stub.close(); });
beforeEach(async () => {
  calls = [];
  answer = () => null;
  const staff = { [u.anonymous.uid]: { name: 'anon', role: 'admin' } };
  for (const [key, p] of Object.entries(PEOPLE)) staff[u[key].uid] = { email: `tg-${key.toLowerCase()}@example.com`, ...p };
  await admin.set('', { staff });
});

test('only active staff may call', async () => {
  for (const [name, data] of [['telegramSend', { event: 'comment', text: message('comment') }],
                              ['telegramTest', { target: 'management' }]]) {
    assert.equal(await call(name, null, data), 'UNAUTHENTICATED');
    // The emulator does not verify tokens, so there this one gets as far as the staff check
    assert.match(await call(name, { token: 'not-a-token' }, data), /^(UNAUTHENTICATED|PERMISSION_DENIED)$/);
    for (const who of ['anonymous', 'pending', 'suspended', 'noRecord']) {
      assert.equal(await call(name, u[who], data), 'PERMISSION_DENIED', `${name} ${who}`);
    }
  }
  for (const who of ['anonymous', 'pending', 'suspended']) {
    assert.equal(await call('telegramTest', u[who], { target: 'user', uid: u[who].uid }), 'PERMISSION_DENIED');
  }
  assert.equal(calls.length, 0);
});

// [event, sender, recipients, roles that may trigger it]
const STOCK = ['boss', 'admin1', 'account1'];
const ROLE_EVENTS = [
  ['invoiceAdded', 'account1', ['1003'], ['account1']],            // 1004 is also an admin, but it is the sender's own chat
  ['invoiceUpdated', 'account2', ['1003', '1004'], ['account1']],
  ['paymentRecorded', 'admin1', ['1004', '1005'], ['admin1', 'account1']],
  ['stockReserved', 'sales1', ['1003', '1004', '1005'], [...STOCK, 'sales1']],
  ['costReviewRequest', 'sales1', ['1001', '1002', '1003', '1004'], ['sales1']],
  ['dateAdjNew', 'sales1', ['1001', '1002'], ['sales1']],
  ['dateAdjUpdated', 'sales2', ['1001', '1002'], ['sales1']],
  ['comment', 'staff1', ['1001', '1002', '1003', '1004', '1005'], ACTIVE],
  ['backupReminder', 'boss', ['1001', '1002'], ['boss']],          // includes the sender
];
const SALESMAN_EVENTS = [
  ['reservationExpired', [...STOCK, 'sales1']],
  ['reservationCancelled', STOCK],
  ['reservationCollected', STOCK],
];
for (const [event, sender, recipients] of ROLE_EVENTS) {
  test(`${event}: recipients by role, one message per chat`, async () => {
    assert.deepEqual(await send(u[sender], event), { sent: recipients.length, failed: 0 });
    assert.deepEqual(chats(), recipients);
    for (const c of calls) {
      assert.equal(c.token, TOKEN);
      assert.equal(c.body.parse_mode, 'HTML');
      assert.equal(c.body.text, message(event));
    }
  });
}

// ---- New registration ----
const register = (who, more = {}) => call('telegramSend', who, { event: 'new_registration', ...more });
const REGISTERED = '👤 <b>New User Registration</b>\n\nName: Pending\nEmail: tg-pending@example.com\nStatus: Pending approval';

test('new_registration: exact message to management only', async () => {
  assert.deepEqual(await register(u.pending), { sent: 2, failed: 0 });
  assert.deepEqual(chats(), ['1001', '1002']);
  for (const c of calls) {
    assert.equal(c.token, TOKEN);
    assert.equal(c.body.parse_mode, 'HTML');
    assert.equal(c.body.text, REGISTERED);
  }
});

test('new_registration: name and email are escaped and stay on their own line', async () => {
  // The rules refuse some of this when registering; the function must not depend on that
  await admin.set(`staff/${u.pending.uid}/name`, 'A & B <b>bold</b>\nStatus: Approved <a href="https://example.com">x</a>');
  await admin.set(`staff/${u.pending.uid}/email`, 'a&b<i>@example.com');
  assert.deepEqual(await register(u.pending), { sent: 2, failed: 0 });
  assert.equal(calls[0].body.text, '👤 <b>New User Registration</b>\n\n'
    + 'Name: A &amp; B &lt;b&gt;bold&lt;/b&gt; Status: Approved &lt;a href="https://example.com"&gt;x&lt;/a&gt;\n'
    + 'Email: a&amp;b&lt;i&gt;@example.com\nStatus: Pending approval');
});

test('new_registration: only pending people, and nothing from the caller is used', async () => {
  assert.equal(await register(null), 'UNAUTHENTICATED');
  for (const who of [...ACTIVE, 'suspended', 'noRecord', 'anonymous']) assert.equal(await register(u[who]), 'PERMISSION_DENIED', who);
  await admin.set(`staff/${u.anonymous.uid}/role`, 'pending');
  assert.equal(await register(u.anonymous), 'PERMISSION_DENIED', 'anonymous with a pending record');
  for (const key of ['name', 'email', 'text', 'salesman', 'chatId', 'roles', 'uid']) {
    assert.equal(await register(u.pending, { [key]: 'x' }), 'INVALID_ARGUMENT', key);
  }
  assert.equal(calls.length, 0);
  assert.equal(await admin.get('telegramThrottle'), null, 'refused calls do not use up the alert');
  assert.equal((await register(u.pending)).sent, 2);
});

test('new_registration: pending people still cannot send anything else', async () => {
  for (const event of Object.keys(HEADINGS)) {
    const more = event.startsWith('reservation') ? { salesman: 'ALPHA' } : {};
    assert.equal(await send(u.pending, event, more), 'PERMISSION_DENIED', event);
  }
  for (const event of ['', 'New_Registration', ['new_registration'], '__proto__']) {
    assert.equal(await call('telegramSend', u.pending, { event }), 'PERMISSION_DENIED', JSON.stringify(event));
  }
  for (const data of [{ target: 'management' }, { target: 'user', uid: u.pending.uid }]) {
    assert.equal(await call('telegramTest', u.pending, data), 'PERMISSION_DENIED');
  }
  assert.equal(calls.length, 0);
});

test('new_registration: once per registration, also for calls at the same moment', async () => {
  const mine = `staff/${u.pending.uid}/createdAt`;
  await admin.set(mine, 1000);
  const results = await Promise.all(Array.from({ length: 5 }, () => register(u.pending)));
  assert.equal(results.filter(r => r.sent === 2).length, 1);
  assert.equal(results.filter(r => r === 'RESOURCE_EXHAUSTED').length, 4);
  assert.equal(await register(u.pending), 'RESOURCE_EXHAUSTED');
  assert.equal(calls.length, 2);
  const key = `telegramThrottle/registration_${u.pending.uid}`;
  for (const p of [key, mine]) assert.equal(await canWrite(u.pending, p, null), false, 'cannot be reset by the person');

  await admin.set(`staff/${u.sales2.uid}`, { name: 'Second', email: 'second@example.com', role: 'pending', createdAt: 1000 });
  assert.equal((await register(u.sales2)).sent, 2, 'others are not affected');
  await admin.set(mine, 2000);
  assert.equal((await register(u.pending)).sent, 2, 'removed by a manager and registered again');
});

test('new_registration: the app sends it after saving the record and before signing out', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /callFunction\('telegramSend', \{ event: 'new_registration' \}\)/);
  const body = html.slice(html.indexOf('async function registerAsync'), html.indexOf('async function restoreSession'));
  const at = ['await ref.set({', 'await notifyNewRegistration()', 'signOut()'].map(s => body.indexOf(s));
  assert.ok(at[0] > 0 && at[0] < at[1] && at[1] < at[2], String(at));
});

test('the sender is left out of role alerts', async () => {
  assert.deepEqual(await send(u.boss, 'comment'), { sent: 4, failed: 0 });
  assert.deepEqual(chats(), ['1002', '1003', '1004', '1005']);
});

test('salesman events go to the staff record with that salesman name', async () => {
  for (const [event] of SALESMAN_EVENTS) {
    calls = [];
    assert.deepEqual(await send(u.admin1, event, { salesman: 'ALPHA' }), { sent: 1, failed: 0 });
    assert.deepEqual(chats(), ['1006']);
  }
  calls = [];
  // Whoever opens Stock first reports the expiry, so the salesman can be their own sender
  assert.deepEqual(await send(u.sales1, 'reservationExpired', { salesman: 'ALPHA' }), { sent: 1, failed: 0 });
  assert.deepEqual(chats(), ['1006']);
  calls = [];
  for (const salesman of ['BETA', 'NOBODY', 'alpha', 'GAMMA', 'DELTA', 'Boss Two']) {
    assert.deepEqual(await send(u.admin1, 'reservationExpired', { salesman }), { sent: 0, failed: 0 }, salesman);
  }
  assert.equal(calls.length, 0);
});

test('each event only from the roles that can do it in the app', async () => {
  const all = [...ROLE_EVENTS.map(([event, , , from]) => [event, from]), ...SALESMAN_EVENTS];
  assert.deepEqual(all.map(e => e[0]).sort(), Object.keys(HEADINGS).sort());
  for (const [event, from] of all) {
    const more = event.startsWith('reservation') ? { salesman: 'ALPHA' } : {};
    for (const who of ACTIVE) {
      const result = await send(u[who], event, more);
      if (from.includes(who)) assert.equal(result.failed, 0, `${who} ${event}`);
      else assert.equal(result, 'PERMISSION_DENIED', `${who} ${event}`);
    }
    await admin.set('telegramThrottle', null);
  }
});

test('the app uses exactly these events, and the overdue summary is not one', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const used = [...html.matchAll(/^\s+notify(?:Roles|Salesman)\((.*)$/gm)].flatMap(m => m[1].match(/'\w+'/g) || [])
    .map(s => s.slice(1, -1));
  assert.deepEqual([...new Set(used)].sort(), Object.keys(HEADINGS).sort());
  for (const heading of Object.values(HEADINGS)) assert.ok(html.includes('`' + heading), heading);
  const overdue = html.slice(html.indexOf('async function checkOverdueReminders'), html.indexOf('async function checkMonthlyBackupReminder'));
  assert.match(overdue, /logNotification\(/);
  assert.ok(!/notifySalesman|notifyRoles|sendTelegramAlert|callFunction/.test(overdue));

  const text = '⏰ <b>Overdue Invoices — ALPHA</b>\n\n1 invoice(s)';
  for (const event of ['overdueSummary', 'overdue', 'constructor', '__proto__', '']) {
    assert.equal(await call('telegramSend', u.boss, { event, text, salesman: 'ALPHA' }), 'INVALID_ARGUMENT', event);
  }
  for (const event of Object.keys(HEADINGS)) {
    for (const who of ACTIVE) {
      const r = await call('telegramSend', u[who], { event, text, ...(event.startsWith('reservation') && { salesman: 'ALPHA' }) });
      assert.ok(['INVALID_ARGUMENT', 'PERMISSION_DENIED'].includes(r), `${event} ${who}: ${JSON.stringify(r)}`);
    }
  }
  assert.equal(calls.length, 0);
});

test('chat ids and other unexpected input are refused', async () => {
  for (const key of ['chatId', 'chat_id', 'telegramChatId', 'chatIds', 'roles', 'to']) {
    assert.equal(await send(u.boss, 'comment', { [key]: '1006' }), 'INVALID_ARGUMENT', key);
    assert.equal(await call('telegramTest', u.boss, { target: 'user', uid: u.sales1.uid, [key]: '1006' }), 'INVALID_ARGUMENT', key);
  }
  const text = message('comment');
  const bad = [null, 'text', [], {}, { event: 'comment' }, { event: 'comment', text: '' }, { event: 'comment', text: 5 },
    { event: 'comment', text: { chatId: '1006' } }, { event: ['comment'], text }, { event: 'comment', text: 'Something else' },
    { event: 'comment', text, salesman: 'ALPHA' }, { event: 'reservationExpired', text: message('reservationExpired') },
    { event: 'reservationExpired', text: message('reservationExpired'), salesman: { chatId: '1006' } }];
  for (const data of bad) assert.equal(await call('telegramSend', u.boss, data), 'INVALID_ARGUMENT', JSON.stringify(data));
  for (const data of [{}, { target: 'user' }, { target: 'admin' }, { target: 'management', uid: u.boss.uid },
                      { target: 'user', uid: '../staff' }, { target: 'user', uid: 'a/b' }]) {
    assert.equal(await call('telegramTest', u.boss, data), 'INVALID_ARGUMENT', JSON.stringify(data));
  }
  assert.equal(calls.length, 0);
});

test('text is limited to 4096 characters', async () => {
  const pad = n => HEADINGS.comment + '\n' + 'x'.repeat(n - HEADINGS.comment.length - 1);
  assert.equal(await call('telegramSend', u.staff1, { event: 'comment', text: pad(4097) }), 'INVALID_ARGUMENT');
  assert.equal(calls.length, 0);
  assert.equal((await call('telegramSend', u.staff1, { event: 'comment', text: pad(4096) })).sent, 5);
});

test('only matching <b> and <i> tags survive', async () => {
  const cases = [
    ['a & b < c > d', 'a &amp; b &lt; c &gt; d'],
    ['<a href="https://example.com">x</a>', '&lt;a href="https://example.com"&gt;x&lt;/a&gt;'],
    ['<B>x</B> <b class="y">z</b>', '&lt;B&gt;x&lt;/B&gt; &lt;b class="y"&gt;z&lt;/b&gt;'],
    ['<i>ok</i> <b>ok <i>both</i></b>', '<i>ok</i> <b>ok <i>both</i></b>'],
    ['stray </b> and <i>', 'stray &lt;/b&gt; and &lt;i&gt;'],
    ['<b>x<b>y</b>', '<b>x&lt;b&gt;y</b>'],
    ['<b>x<i>y</b>z</i>', '&lt;b&gt;x<i>y&lt;/b&gt;z</i>'],
    ['&lt;b&gt;', '&amp;lt;b&amp;gt;'],
  ];
  for (const [typed, expected] of cases) {
    calls = [];
    await call('telegramSend', u.sales1, { event: 'dateAdjNew', text: `${HEADINGS.dateAdjNew}\n${typed}` });
    assert.equal(calls[0].body.text, `${HEADINGS.dateAdjNew}\n${expected}`);
  }
});

test('30 calls a minute per person, counted where clients cannot reach', async () => {
  const mine = `telegramThrottle/${u.sales1.uid}`;
  await admin.set(mine, { windowStart: Date.now(), count: 28 });
  const results = await Promise.all(Array.from({ length: 5 }, () => send(u.sales1, 'dateAdjNew')));
  assert.equal(results.filter(r => r.sent === 2).length, 2);
  assert.equal(results.filter(r => r === 'RESOURCE_EXHAUSTED').length, 3);
  assert.equal(calls.length, 4);
  assert.equal(await call('telegramTest', u.sales1, { target: 'user', uid: u.sales1.uid }), 'RESOURCE_EXHAUSTED');
  assert.equal((await send(u.sales2, 'dateAdjNew')).sent, 2, 'others are not affected');

  await admin.set(mine, { windowStart: Date.now() - 61e3, count: 30 });
  assert.equal((await send(u.sales1, 'dateAdjNew')).sent, 2, 'allowed again in the next minute');
  assert.equal((await admin.get(mine)).count, 1);
  for (const who of [null, u.sales1, u.boss]) {
    for (const p of ['telegramThrottle', mine, 'telegramConnect']) {
      assert.equal(await canRead(who, p), false);
      assert.equal(await canWrite(who, p, null), false);
    }
  }
});

test('one refused message does not stop the others', async () => {
  answer = c => c.body.chat_id === '1001' && [403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }];
  assert.deepEqual(await send(u.sales1, 'dateAdjNew'), { sent: 1, failed: 1 });
});

test('general test goes to all management, including the sender', async () => {
  for (const who of ['boss', 'admin1']) {
    calls = [];
    assert.deepEqual(await call('telegramTest', u[who], { target: 'management' }), { sent: 2, failed: 0 });
    assert.deepEqual(chats(), ['1001', '1002']);
  }
  assert.match(calls[0].body.text, /^✅ <b>Test Notification<\/b>\n\n.*\n\nSent by: Admin One$/);
  for (const who of ['account1', 'sales1', 'staff1']) {
    assert.equal(await call('telegramTest', u[who], { target: 'management' }), 'PERMISSION_DENIED');
  }
});

test('per-user test: for user managers, or for oneself', async () => {
  const run = (who, target) => call('telegramTest', u[who], { target: 'user', uid: u[target].uid });
  assert.deepEqual(await run('admin1', 'boss'), { sent: 1, failed: 0 });
  assert.deepEqual(chats(), ['1001']);
  assert.equal(calls[0].body.text, '✅ Test from Invoice Tracker for Boss &lt;One&gt;. Telegram notifications are working.');
  assert.deepEqual(await run('sales1', 'sales1'), { sent: 1, failed: 0 });
  for (const who of ['account1', 'sales1', 'staff1']) assert.equal(await run(who, 'boss'), 'PERMISSION_DENIED');
  assert.equal(await run('boss', 'sales2'), 'FAILED_PRECONDITION');
  assert.equal(await run('boss', 'noRecord'), 'FAILED_PRECONDITION');
});

test("per-user test passes on Telegram's reason, without secrets", async () => {
  const run = () => call('telegramTest', u.boss, { target: 'user', uid: u.sales1.uid });
  const refuse = (code, description) => { answer = c => c.method === 'sendMessage' && [code, { ok: false, error_code: code, description }]; };

  refuse(400, 'Bad Request: chat not found');
  assert.deepEqual(await run(), { sent: 0, failed: 1, error: 'Bad Request: chat not found', bot: '@synthetic_bot' });
  refuse(403, 'Forbidden: bot was blocked by the user');
  assert.deepEqual(await run(), { sent: 0, failed: 1, error: 'Forbidden: bot was blocked by the user' });
  refuse(400, `Odd reply for ${TOKEN} at http://example.com/bot${TOKEN}/x and chat 123456789`);
  assert.deepEqual(await run(), { sent: 0, failed: 1, error: 'Odd reply for [token] at [url] and chat [number]' });
});

// ---- Connect Telegram ----
const NEW_CHAT = 2001;
const start = who => call('telegramConnectStart', who, {});
const check = (who, code) => call('telegramConnectCheck', who, { code });
// What getUpdates returns. Real updates look like this: oldest first, not only ours.
const inbox = (...messages) => {
  answer = c => c.method === 'getUpdates' && [200, { ok: true, result: messages.map((m, i) =>
    ({ update_id: i, message: { date: 1, chat: { id: NEW_CHAT, type: 'private' }, ...m } })) }];
};
const chatIdsInDb = async () => Object.fromEntries(Object.entries(await admin.get('staff')).map(([uid, s]) => [uid, s.telegramChatId]));

test('connect: only active staff', async () => {
  for (const [who, status] of [[null, 'UNAUTHENTICATED'], ...['anonymous', 'pending', 'suspended', 'noRecord'].map(k => [u[k], 'PERMISSION_DENIED'])]) {
    assert.equal(await start(who), status);
    assert.equal(await check(who, 'ihtx'), status);
  }
  // Suspended after getting a code
  const { code } = await start(u.sales2);
  await admin.set(`staff/${u.sales2.uid}/role`, 'suspended');
  inbox({ text: `/start ${code}` });
  assert.equal(await check(u.sales2, code), 'PERMISSION_DENIED');
  assert.equal(await admin.get('telegramConnect/' + u.sales2.uid + '/code'), code);
  assert.equal(await admin.get(`staff/${u.sales2.uid}/telegramChatId`), null);
});

test('connect: every active role gets its own chat id saved, and a confirmation', async () => {
  for (const who of ACTIVE) {
    const { code, bot, ...rest } = await start(u[who]);
    assert.match(code, /^iht[0-9a-f]{24}$/);          // Telegram allows 64 of A-Z a-z 0-9 _ -
    assert.equal(bot, 'synthetic_bot');
    assert.deepEqual(rest, {});
    inbox({ text: 'hello' }, { chat: { id: 2999, type: 'private' }, text: '/start ihtsomeoneelse' });
    assert.deepEqual(await check(u[who], code), { status: 'waiting' });

    const before = await chatIdsInDb();
    inbox({ text: '/start' }, { text: ` /start ${code}\n` }, { chat: { id: 2999, type: 'private' }, text: 'later message' });
    calls = [];
    assert.deepEqual(await check(u[who], code), { status: 'connected', chatId: String(NEW_CHAT) });
    assert.deepEqual(await chatIdsInDb(), { ...before, [u[who].uid]: String(NEW_CHAT) }, 'nobody else changed');
    assert.deepEqual(calls.filter(c => c.method === 'sendMessage').map(c => c.body), [{ chat_id: String(NEW_CHAT), parse_mode: 'HTML',
      text: `✅ <b>Telegram connected</b>\n\nHi ${PEOPLE[who].name.replace('<', '&lt;').replace('>', '&gt;')}, you will now receive Invoice Tracker notifications here.` }]);
    assert.ok(!('offset' in calls.find(c => c.method === 'getUpdates').body), 'nothing is marked as handled');
    assert.equal(await admin.get(`telegramConnect/${u[who].uid}`), null, 'the code is used up');
    assert.deepEqual(await check(u[who], code), { status: 'expired' });
  }
});

test("connect: another person's code, an old code and group messages do nothing", async () => {
  const before = await chatIdsInDb();
  const { code: first } = await start(u.sales1);
  const { code: second } = await start(u.sales1);
  const { code: other } = await start(u.staff1);
  assert.equal(new Set([first, second, other]).size, 3);
  inbox({ text: `/start ${first}` }, { text: `/start ${other}` }, { chat: { id: -2002, type: 'group' }, text: `/start ${second}` },
    { text: `/start ${second}x` }, { text: second });
  assert.deepEqual(await check(u.sales1, first), { status: 'expired' }, 'replaced by the second');
  assert.deepEqual(await check(u.sales1, other), { status: 'expired' });
  assert.deepEqual(await check(u.sales1, second), { status: 'waiting' });
  assert.deepEqual(await chatIdsInDb(), before);
  for (const data of [null, {}, { code: '' }, { code: 5 }, { code: second, chatId: '2001' }, { code: second, uid: u.boss.uid }]) {
    assert.equal(await call('telegramConnectCheck', u.sales1, data), 'INVALID_ARGUMENT', JSON.stringify(data));
  }
  assert.equal(await call('telegramConnectStart', u.sales1, { uid: u.boss.uid }), 'INVALID_ARGUMENT');
});

test('connect: the code expires after 15 minutes', async () => {
  const { code } = await start(u.sales2);
  const at = `telegramConnect/${u.sales2.uid}/expiresAt`, left = await admin.get(at) - Date.now();
  assert.ok(left > 14 * 60e3 && left <= 15 * 60e3);
  inbox({ text: `/start ${code}` });
  await admin.set(at, Date.now() - 1);
  assert.deepEqual(await check(u.sales2, code), { status: 'expired' });
  assert.equal(await admin.get(`staff/${u.sales2.uid}/telegramChatId`), null);
});

test('connect: two checks at once confirm once', async () => {
  const { code } = await start(u.sales2);
  inbox({ text: `/start ${code}` });
  const results = await Promise.all([1, 2, 3].map(() => check(u.sales2, code)));
  assert.equal(results.filter(r => r.status === 'connected').length, 1);
  assert.deepEqual(chats(), [String(NEW_CHAT)]);
});

test('connect: Telegram problems, and a limit apart from the alerts', async () => {
  const { code } = await start(u.sales1);
  const refuse = (code_, description) => { answer = () => [code_, { ok: false, error_code: code_, description }]; };
  refuse(409, "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first");
  assert.deepEqual(await check(u.sales1, code), { status: 'blocked' });
  refuse(409, 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running');
  assert.deepEqual(await check(u.sales1, code), { status: 'waiting' });
  refuse(401, 'Unauthorized');
  assert.equal(await start(u.sales1), 'UNAVAILABLE');

  answer = () => null;
  await admin.set(`telegramThrottle/connect_${u.sales1.uid}`, { windowStart: Date.now(), count: 40 });
  assert.equal(await start(u.sales1), 'RESOURCE_EXHAUSTED');
  assert.equal(await check(u.sales1, code), 'RESOURCE_EXHAUSTED');
  assert.equal((await send(u.sales1, 'dateAdjNew')).sent, 2);
});

test('logs contain no token, chat ids or message text', async () => {
  await sleep(1500);                              // let the emulator print its last lines
  const log = fs.readFileSync(EMULATOR_LOG, 'utf8');
  assert.match(log, /Telegram comment by \w+: 5 sent, 0 failed/, 'the function log really is captured');
  assert.match(log, /Telegram test to one user: Bad Request: chat not found/);
  assert.ok(!log.includes(TOKEN));
  assert.ok(!/iht[0-9a-f]{24}/.test(log), 'a connect code was logged');
  const ours = log.split('\n').filter(l => /Telegram (test|connected|\w+ by)/.test(l)).map(l => l.replace(/by \w+/, ''));
  for (const l of ours) assert.ok(!/\b[12]00\d\b|TEST-001/.test(l), l);
});
