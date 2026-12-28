'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { PROJECT, PASSWORD, admin, reset, signUp, canRead, canWrite } = require('./helpers');

const URL_ = `http://127.0.0.1:5001/${PROJECT}/asia-southeast1/sendPasswordReset`;
const APP = 'https://hydrotech3386.github.io';
const { RESET_MAIL_CAPTURE, EMULATOR_LOG } = process.env;
if (!RESET_MAIL_CAPTURE || !EMULATOR_LOG) throw new Error('Run with "npm run test:functions".');

const EMAIL = 'person@example.com';
const keyOf = email => crypto.createHash('sha256').update(email).digest('hex');
const HOUR = 3600e3;
const allCodes = [];
let app, user;

const post = (body, headers = {}) => fetch(URL_, {
  method: 'POST', headers: { 'Content-Type': 'application/json', Origin: APP, ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
async function ask(email) {
  const res = await post({ email });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"ok":true}');
}
const linkIn = mail => new URL(mail.text.match(/https:\S+/)[0]);
// Mails captured since the test started
function mails() {
  if (!fs.existsSync(RESET_MAIL_CAPTURE)) return [];
  return fs.readFileSync(RESET_MAIL_CAPTURE, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
}
function rememberCodes() {
  mails().forEach(m => allCodes.push(linkIn(m).searchParams.get('oobCode')));
}
const idp = (method, body) =>
  fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:${method}?key=demo-key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

before(() => { app = initializeApp({ projectId: PROJECT }); });
after(() => deleteApp(app));
beforeEach(async () => {
  rememberCodes();
  fs.rmSync(RESET_MAIL_CAPTURE, { force: true });
  await reset();
  user = await signUp(EMAIL);
});

test('existing user: one mail, with a reset.html link whose code works', async () => {
  await ask(EMAIL);
  const sent = mails();
  assert.equal(sent.length, 1);
  const [mail] = sent;
  assert.equal(mail.subject, 'Reset your Hydrotech app password');
  assert.deepEqual(mail.to.map(t => t.address), [EMAIL], 'DRY_RUN_TO and EMAIL_EXCLUDE do not apply');
  assert.deepEqual(mail.from, { address: 'noreply@example.com', name: 'Test Sender' });
  assert.ok(!mail.cc && !mail.bcc);
  for (const body of [mail.html, mail.text]) {
    assert.match(body, /same login works for Invoice Tracker and Salesman Claim/);
    assert.match(body, /This link expires in 1 hour\./);
    assert.match(body, /If you didn't ask for this, you can ignore this email\. Your password won't change\./);
  }

  const link = linkIn(mail);
  assert.equal(link.origin + link.pathname, `${APP}/iht-invoices/reset.html`);
  assert.equal(link.searchParams.get('mode'), 'resetPassword');
  assert.equal(link.searchParams.get('lang'), 'en');
  assert.ok(link.searchParams.get('apiKey'));
  const inHtml = link.href.replace(/&/g, '&amp;');
  assert.equal(mail.html.split(`href="${inHtml}"`).length - 1, 2, 'button and plain link');

  const check = await idp('resetPassword', { oobCode: link.searchParams.get('oobCode') });
  assert.equal(check.status, 200);
  assert.equal((await check.json()).email, EMAIL);
  const change = await idp('resetPassword', { oobCode: link.searchParams.get('oobCode'), newPassword: 'another-Passw0rd' });
  assert.equal(change.status, 200);
  assert.equal((await idp('signInWithPassword', { email: EMAIL, password: 'another-Passw0rd' })).status, 200);
  assert.equal((await idp('signInWithPassword', { email: EMAIL, password: PASSWORD })).status, 400);
});

test('unknown and disabled accounts: same answer, no mail, nothing stored', async () => {
  await getAuth(app).updateUser(user.uid, { disabled: true });
  await ask('nobody@example.com');
  await ask(EMAIL);
  assert.equal(mails().length, 0);
  assert.equal(await admin.get('resetThrottle'), null);
});

test('mixed case and spaces still find the user', async () => {
  await ask('  Person@Example.COM ');
  assert.deepEqual(mails().map(m => m.to[0].address), [EMAIL]);
});

test('limit per address: one a minute, five an hour', async () => {
  const path = `resetThrottle/${keyOf(EMAIL)}`;
  const age = async ms => admin.set(path, (await admin.get(path)).map(t => t - ms));

  await ask(EMAIL);
  await ask(EMAIL);
  assert.equal(mails().length, 1, 'second request within 60 s');

  for (let n = 2; n <= 5; n++) {
    await age(61e3);
    await ask(EMAIL);
    assert.equal(mails().length, n);
  }
  await age(61e3);
  await ask(EMAIL);
  assert.equal(mails().length, 5, 'sixth within the hour');

  await age(HOUR);
  await ask(EMAIL);
  assert.equal(mails().length, 6, 'allowed again later');
  assert.equal((await admin.get(path)).length, 1, 'old entries are dropped');
  assert.ok(!JSON.stringify(await admin.get('resetThrottle')).includes('@'), 'no raw emails stored');
});

test('requests at the same moment send one mail', async () => {
  await Promise.all(Array.from({ length: 6 }, () => ask(EMAIL)));
  assert.equal(mails().length, 1);
});

test('limit for everyone: 60 an hour', async () => {
  const recent = n => Array.from({ length: n }, (_, i) => Date.now() - 120e3 - i);
  await signUp('second@example.com');
  await admin.set('resetThrottle/_global', recent(59));
  await ask(EMAIL);
  assert.equal(mails().length, 1);
  await ask('second@example.com');
  assert.equal(mails().length, 1);
  assert.equal((await admin.get('resetThrottle/_global')).length, 60);
});

test('clients cannot read or change the limits', async () => {
  await ask(EMAIL);
  assert.deepEqual(Object.keys(await admin.get('resetThrottle')).sort(), [keyOf(EMAIL), '_global'].sort());
  await admin.set(`staff/${user.uid}`, { name: 'Person', email: EMAIL, role: 'admin' });
  for (const who of [null, user]) {
    for (const p of ['resetThrottle', 'resetThrottle/_global', `resetThrottle/${keyOf(EMAIL)}`]) {
      assert.equal(await canRead(who, p), false);
      assert.equal(await canWrite(who, p, null), false);
      assert.equal(await canWrite(who, p, [1]), false);
    }
  }
});

test('bad requests are refused', async () => {
  const bad = [{}, { email: '' }, { email: 'no-at-sign' }, { email: 5 }, { email: [EMAIL] },
               { email: `${'a'.repeat(250)}@example.com` }];
  for (const body of bad) {
    const res = await post(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: 'Invalid request' });
  }
  const form = await post(`email=${encodeURIComponent(EMAIL)}`, { 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(form.status, 400);
  for (const method of ['GET', 'PUT', 'DELETE']) assert.equal((await fetch(URL_, { method })).status, 405);
  assert.equal(mails().length, 0);
});

test('CORS: only our site and localhost', async () => {
  const preflight = async origin => {
    const res = await fetch(URL_, { method: 'OPTIONS', headers: {
      Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
    assert.equal(res.status, 204);
    return res.headers.get('access-control-allow-origin');
  };
  for (const o of [APP, 'http://localhost:8000', 'http://127.0.0.1:5500', 'http://localhost']) assert.equal(await preflight(o), o);
  for (const o of ['https://example.com', 'http://hydrotech3386.github.io', `${APP}.example.com`,
                   'http://localhost.example.com', 'null']) assert.equal(await preflight(o), null, o);
  assert.equal((await post({ email: 'nobody@example.com' })).headers.get('access-control-allow-origin'), APP);
});

test('logs contain no codes, links or addresses', async () => {
  rememberCodes();
  assert.ok(allCodes.length >= 10);
  await sleep(1500);                              // let the emulator print its last lines
  const log = fs.readFileSync(EMULATOR_LOG, 'utf8');
  assert.ok(log.includes('Password reset: email sent.'), 'the function log really is captured');
  assert.ok(log.includes('Password reset: throttled'));
  for (const code of allCodes) assert.ok(!log.includes(code), 'a reset code was logged');
  assert.ok(!/oobCode=/.test(log), 'a reset link was logged');
  assert.ok(!log.includes(EMAIL), 'an email address was logged');
});
