'use strict';
// functions/ai.js against the real database emulator, for /staff and /aiRateLimit. Claude and Google
// are always faked: nothing here uses a real key or leaves this computer. All data is synthetic.
const { test, before, beforeEach, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');
const { PROJECT, admin, reset } = require('./helpers');

const databaseURL = `https://${PROJECT}-default-rtdb.firebaseio.com`;
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: PROJECT, databaseURL });
const deployed = require('../functions/index');         // starts the default Firebase app
const ai = require('../functions/ai');

const { scanInvoice, scanCostPdf, routeLookup } = ai._handlers;
const env = { ANTHROPIC_API_KEY: 'fake-claude-key', GOOGLE_MAPS_API_KEY: 'fake-google-key' };
const SONNET = 'claude-sonnet-4-6', HAIKU = 'claude-haiku-4-5-20251001';
const FILE = Buffer.from('synthetic file').toString('base64');
const MB10 = 10 * 1024 * 1024;
const MINUTE = 60e3, DAY = 24 * 60 * MINUTE;

const STAFF = {
  account: { role: 'account' }, admin: { role: 'admin' }, management: { role: 'Management' },   // old mixed case
  salesman: { role: 'salesman' }, staff: { role: 'staff' }, pending: { role: 'pending' },
  suspended: { role: 'suspended' }, statusSuspended: { role: 'admin', status: 'suspended' }, noRole: { name: 'x' },
};
const CALLS = {
  scanInvoice: [scanInvoice, { mode: 'invoice', mediaType: 'image/jpeg', dataBase64: FILE }],
  scanCostPdf: [scanCostPdf, { mediaType: 'application/pdf', dataBase64: FILE }],
  routeLookup: [routeLookup, { mode: 'places', textQuery: 'Test Pump Sdn Bhd' }],
};
const signedIn = (uid, provider = 'password') => ({ uid, token: { firebase: { sign_in_provider: provider } } });

let app, db, sent;
const realFetch = globalThis.fetch;
const realError = console.error;
let logged = [];

before(() => {
  app = initializeApp({ projectId: PROJECT, databaseURL }, 'ai-tests');
  db = getDatabase(app);
  globalThis.fetch = (url, ...rest) => {
    if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error('Tests must not use the network: ' + url);
    return realFetch(url, ...rest);
  };
  console.error = (...args) => logged.push(args.join(' '));
});
after(() => { globalThis.fetch = realFetch; console.error = realError; return deleteApp(app); });
beforeEach(async () => {
  await reset();
  await admin.set('staff', STAFF);
  sent = []; logged = [];
});

// A fake upstream: records the request and gives one answer.
const reply = (body, status = 200) => async (url, options) => {
  sent.push({ url, method: options.method, headers: options.headers, body: JSON.parse(options.body) });
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
};
const claude = (text, stop = 'end_turn') => reply({ content: [{ type: 'text', text }], stop_reason: stop });
const call = (handler, uid, data, fetchFn = claude('{}'), more = {}) =>
  handler({ auth: uid && signedIn(uid), data }, { db, env, fetchFn, ...more });
const refused = (promise, code, message) => assert.rejects(promise, e => {
  assert.equal(e.code, code, e.message);
  if (message) assert.match(e.message, message);
  return true;
});

describe('who may call', () => {
  for (const [name, [handler, data]] of Object.entries(CALLS)) {
    test(`${name}: not signed in, anonymous, and inactive people are refused`, async () => {
      await refused(call(handler, null, data), 'unauthenticated');
      await refused(deployed[name].run({ data }), 'unauthenticated');            // the deployed function itself
      await admin.set('staff/anon', { role: 'admin' });                    // even with a staff record
      await refused(handler({ auth: signedIn('anon', 'anonymous'), data }, { db, env, fetchFn: claude('{}') }), 'permission-denied');
      for (const uid of ['noRecord', 'pending', 'suspended', 'statusSuspended', 'noRole']) {
        await refused(call(handler, uid, data), 'permission-denied', /not active/);
      }
      assert.equal(sent.length, 0);
      assert.equal(await admin.get('aiRateLimit'), null);
    });
  }
  test('roles', async () => {
    const allowed = { scanInvoice: ['account'], scanCostPdf: ['admin', 'management'], routeLookup: ['admin', 'management'] };
    const answers = { scanInvoice: claude('{}'), scanCostPdf: claude('[]'), routeLookup: reply({}) };
    for (const [name, [handler, data]] of Object.entries(CALLS)) {
      for (const uid of ['account', 'admin', 'management', 'salesman', 'staff']) {
        const result = call(handler, uid, data, answers[name]);
        if (allowed[name].includes(uid)) await assert.doesNotReject(result, `${uid} ${name}`);
        else await refused(result, 'permission-denied', /role/);
      }
    }
  });
});

describe('files', () => {
  const image = (dataBase64, mediaType = 'image/jpeg') => ({ mode: 'invoice', mediaType, dataBase64 });
  test('10 MB is the limit', async () => {
    const at = Buffer.alloc(MB10, 1).toString('base64'), over = Buffer.alloc(MB10 + 1, 1).toString('base64');
    await assert.doesNotReject(call(scanInvoice, 'account', image(at)));
    await refused(call(scanInvoice, 'account', image(over)), 'invalid-argument', /10 MB/);
    await refused(call(scanCostPdf, 'admin', { mediaType: 'application/pdf', dataBase64: over }), 'invalid-argument', /10 MB/);
    assert.equal(sent.length, 1);
  });
  test('invalid base64', async () => {
    for (const bad of [undefined, null, 5, {}, '', 'abc', 'ab!d', 'a=bc', '====', 'ab\ncdef=', `data:image/png;base64,${FILE}`]) {
      await refused(call(scanInvoice, 'account', image(bad)), 'invalid-argument');
      await refused(call(scanCostPdf, 'admin', { mediaType: 'application/pdf', dataBase64: bad }), 'invalid-argument');
    }
  });
  test('file types', async () => {
    for (const type of ['text/html', 'image/svg+xml', 'image/heic', '', undefined, ['image/png']]) {
      await refused(call(scanInvoice, 'account', { mode: 'invoice', mediaType: type, dataBase64: FILE }), 'invalid-argument');
    }
    for (const type of ['image/png', 'text/html', undefined]) {
      await refused(call(scanCostPdf, 'admin', { mediaType: type, dataBase64: FILE }), 'invalid-argument');
    }
  });
  test('scan mode, and missing data', async () => {
    for (const mode of [undefined, 'other', '__proto__']) {
      await refused(call(scanInvoice, 'account', { mode, mediaType: 'image/png', dataBase64: FILE }), 'invalid-argument');
    }
    for (const data of [undefined, null, 'text']) await refused(call(scanInvoice, 'account', data), 'invalid-argument');
  });
  test('refused input does not use up the limits', async () => {
    await refused(call(scanInvoice, 'account', image('abc')), 'invalid-argument');
    assert.equal(sent.length, 0);
    assert.equal(await admin.get('aiRateLimit'), null);
  });
});

test('routeLookup input checks', async () => {
  const long = 'x'.repeat(201);
  const bad = [
    {}, { mode: 'other' }, { mode: 'constructor' },
    { mode: 'places' }, { mode: 'places', textQuery: '   ' }, { mode: 'places', textQuery: long }, { mode: 'places', textQuery: 5 },
    { mode: 'aiCity' }, { mode: 'aiCity', companyName: ' ' }, { mode: 'aiCity', companyName: long },
    { mode: 'aiRoute' }, { mode: 'aiRoute', stops: [] }, { mode: 'aiRoute', stops: 'Ipoh' }, { mode: 'aiRoute', stops: ['Ipoh', ''] },
    { mode: 'aiRoute', stops: [long] }, { mode: 'aiRoute', stops: Array(21).fill('Ipoh') },
    { mode: 'aiRoute', stops: ['Ipoh'], office: { lat: 'x', lng: 1, label: 'Office' } },
    { mode: 'aiRoute', stops: ['Ipoh'], office: { lat: 4.5, lng: 101.1 } },
  ];
  for (const data of bad) await refused(call(routeLookup, 'admin', data), 'invalid-argument');
  assert.equal(sent.length, 0);
  await assert.doesNotReject(call(routeLookup, 'admin', { mode: 'aiRoute', stops: Array(20).fill('Ipoh') }, claude('10')));
  await assert.doesNotReject(call(routeLookup, 'admin', { mode: 'places', textQuery: 'x'.repeat(200) }, reply({})));
});

describe('limits per person', () => {
  const lookups = {
    claude: [{ mode: 'aiCity', companyName: 'Test Pump Sdn Bhd' }, claude('Ipoh, Perak'), 10, 100],
    places: [{ mode: 'places', textQuery: 'Test Pump Sdn Bhd' }, reply({}), 20, 200],
  };
  for (const [bucket, [data, answer, perMinute, perDay]] of Object.entries(lookups)) {
    test(`${bucket}: ${perMinute} a minute, ${perDay} a day`, async () => {
      const now = Date.now(), path = `aiRateLimit/admin/${bucket}`;
      const ask = (at, uid = 'admin') => call(routeLookup, uid, data, answer, { now: at });

      for (let i = 0; i < perMinute; i++) await ask(now + i);
      await refused(ask(now + 100), 'resource-exhausted', /minute/);
      assert.equal(sent.length, perMinute, 'a refused call goes nowhere');
      await ask(now + 100, 'management');                                  // others are not affected
      await ask(now + MINUTE + 100);

      await admin.set(path, Array.from({ length: perDay }, (_, i) => now - 2 * MINUTE - i));
      await refused(ask(now), 'resource-exhausted', /Daily/);
      await ask(now + DAY);
      assert.equal((await admin.get(path)).length, 1, 'old entries are dropped');
    });
  }
  test('the two limits are separate, and scans count as Claude calls', async () => {
    await admin.set('aiRateLimit/admin/claude', Array.from({ length: 10 }, () => Date.now()));
    await admin.set('aiRateLimit/account/claude', Array.from({ length: 10 }, () => Date.now()));
    await refused(call(scanCostPdf, 'admin', CALLS.scanCostPdf[1]), 'resource-exhausted');
    await refused(call(scanInvoice, 'account', CALLS.scanInvoice[1]), 'resource-exhausted');
    await refused(call(routeLookup, 'admin', { mode: 'aiRoute', stops: ['Ipoh'] }), 'resource-exhausted');
    await assert.doesNotReject(call(routeLookup, 'admin', CALLS.routeLookup[1], reply({})));
  });
  test('requests at the same moment cannot pass the limit', async () => {
    const results = await Promise.allSettled(Array.from({ length: 15 }, () =>
      call(routeLookup, 'admin', lookups.claude[0], lookups.claude[1])));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 10);
    assert.equal(sent.length, 10);
  });
});

function checkClaudeRequest(model, maxTokens) {
  assert.equal(sent.length, 1);
  const [{ url, method, headers, body }] = sent;
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(method, 'POST');
  assert.deepEqual(headers, { 'Content-Type': 'application/json', 'x-api-key': 'fake-claude-key', 'anthropic-version': '2023-06-01' });
  assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model']);
  assert.equal(body.model, model);
  assert.equal(body.max_tokens, maxTokens);
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].role, 'user');
  return body.messages[0].content;
}

describe('scanInvoice', () => {
  const scan = (text, data = {}) => call(scanInvoice, 'account', { mode: 'invoice', mediaType: 'image/png', dataBase64: FILE, ...data }, claude(text));
  const EMPTY = { invoiceNo: null, invoiceDate: null, customerName: null, amount: null, poNumber: null, term: null, notes: null };

  test('invoice photo', async () => {
    const found = { invoiceNo: 'TEST-001', invoiceDate: '2026-12-05', customerName: 'Example Customer Sdn Bhd', amount: 1234.5,
                    poNumber: 'PO-9', term: '30 days', notes: 'Test pump' };
    assert.deepEqual(await scan('```json\n' + JSON.stringify({ ...found, extra: 'dropped' }) + '\n```'), found);
    const [file, text] = checkClaudeRequest(SONNET, 1024);
    assert.deepEqual(file, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: FILE } });
    assert.match(text.text, /Malaysian business invoice/);
  });
  test('invoice PDF is sent as a document', async () => {
    await scan('{}', { mediaType: 'application/pdf' });
    assert.deepEqual(checkClaudeRequest(SONNET, 1024)[0],
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: FILE } });
  });
  test('values are cleaned up', async () => {
    assert.deepEqual(await scan('{}'), EMPTY);
    assert.deepEqual(await scan('{"invoiceNo":123,"invoiceDate":"31/02/2026","customerName":" null ","amount":"RM 1,234.50","poNumber":{},"term":"","notes":["x"]}'),
      { ...EMPTY, invoiceNo: '123', amount: 1234.5 });
    for (const amount of [0, -5, 'abc', null]) assert.equal((await scan(JSON.stringify({ amount }))).amount, null);
  });
  test('dates', async () => {
    for (const [raw, expected] of Object.entries({
      '2026-1-5': '2026-01-05', '05/06/2025': '2025-06-05', '5.6.2025': '2025-06-05', '26 June 2026': '2026-06-26',
      '26-Jun-2026': '2026-06-26', 'June 26, 2026': '2026-06-26', '2026-13-01': null, '1/1/1999': null, '26 Foo 2026': null, soon: null,
    })) {
      // Fresh limits: this makes more than ten calls.
      await admin.set('aiRateLimit', null);
      assert.equal((await scan(JSON.stringify({ invoiceDate: raw }))).invoiceDate, expected, raw);
    }
  });
  test('notes only', async () => {
    assert.deepEqual(await scan('{"notes":"Test pump, 2 units","invoiceNo":"X"}', { mode: 'notes' }), { notes: 'Test pump, 2 units' });
    assert.match(checkClaudeRequest(HAIKU, 512)[1].text, /ONLY the description of goods or services/);
    assert.deepEqual(await scan('{"notes":null}', { mode: 'notes' }), { notes: null });
  });
  test('an answer that is not JSON', async () => {
    for (const text of ['Sorry, I cannot read this.', '{"invoiceNo": ', '{broken}', '']) await refused(scan(text), 'internal', /unexpected response/);
  });
});

test('scanCostPdf', async () => {
  const scan = (text, stop) => call(scanCostPdf, 'management', { mediaType: 'application/pdf', dataBase64: FILE }, claude(text, stop));
  assert.deepEqual(await scan(JSON.stringify([
    { description: ' Test  pump\n5kW ', amount: 1000 }, { description: 'SST 8%', amount: '80.00' }, { description: 'Pipe', amount: 'RM 1,250.555' },
    { description: 'Grand Total', amount: 2330 }, { description: 'Free item', amount: 0 }, { description: '', amount: 5 },
    { description: 'No amount' }, null, 'text',
  ])), { items: [{ description: 'Test pump 5kW', amount: 1000 }, { description: 'SST 8%', amount: 80 }, { description: 'Pipe', amount: 1250.56 }] });
  const [file, text] = checkClaudeRequest(SONNET, 4096);
  assert.deepEqual(file, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: FILE } });
  assert.match(text.text, /Extract every cost line item/);

  assert.deepEqual(await scan('[]'), { items: [] });
  await refused(scan('[{"description":"Test"', 'max_tokens'), 'out-of-range', /too many lines/);
  await refused(scan('No items here.'), 'internal');
});

describe('routeLookup', () => {
  test('places', async () => {
    const answer = reply({ places: [
      { displayName: { text: 'Test Pump' }, formattedAddress: '1 Test Road, Ipoh', location: { latitude: 4.5, longitude: 101.1 } },
      { displayName: { text: 'No location' } },
      { location: { latitude: 3, longitude: 102 } },
    ] });
    assert.deepEqual(await call(routeLookup, 'admin', { mode: 'places', textQuery: '  Test Pump Malaysia ' }, answer), { results: [
      { lat: 4.5, lon: 101.1, display_name: 'Test Pump · 1 Test Road, Ipoh' }, { lat: 3, lon: 102, display_name: '' }] });
    assert.deepEqual(sent, [{
      url: 'https://places.googleapis.com/v1/places:searchText', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': 'fake-google-key',
                 'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.location' },
      body: { textQuery: 'Test Pump Malaysia', regionCode: 'MY', maxResultCount: 6 },
    }]);
    for (const [asked, used] of [[1, 1], [0, 1], [-3, 1], [99, 10], [2.7, 2], ['5', 6], [null, 6]]) {
      await call(routeLookup, 'admin', { mode: 'places', textQuery: 'Test', maxResultCount: asked }, reply({}));
      assert.equal(sent.at(-1).body.maxResultCount, used, String(asked));
    }
    assert.deepEqual(await call(routeLookup, 'admin', { mode: 'places', textQuery: 'Test' }, reply({})), { results: [] });
  });
  test('aiCity', async () => {
    const ask = text => call(routeLookup, 'admin', { mode: 'aiCity', companyName: ' Test Pump\n Sdn Bhd ' }, claude(text));
    assert.deepEqual(await ask('"Ipoh, Perak"'), { city: 'Ipoh, Perak' });
    assert.match(checkClaudeRequest(HAIKU, 20), /^Malaysian company: "Test Pump Sdn Bhd"\. What city/);
    assert.deepEqual(await ask('UNKNOWN'), { city: null });
    assert.deepEqual(await ask(''), { city: null });
  });
  test('aiRoute', async () => {
    const ask = (text, more) => call(routeLookup, 'management', { mode: 'aiRoute', stops: ['Taiping', 'Kampar'], ...more }, claude(text));
    assert.deepEqual(await ask('185'), { km: 185 });
    assert.equal(checkClaudeRequest(HAIKU, 80), 'Estimate total driving distance in km for this road route in Malaysia: '
      + 'Ipoh, Perak → Taiping → Kampar → Ipoh, Perak. Reply with ONLY a number (the total km, no text).');
    await ask('185', { office: { lat: 4.5, lng: 101.1, label: 'Test Office' } });
    assert.match(sent.at(-1).body.messages[0].content, /: Test Office \(4\.5, 101\.1\) → Taiping → Kampar → Test Office/);
    assert.deepEqual(await ask('About 1,185.5 km'), { km: 1185.5 });
    assert.deepEqual(await ask('120-130'), { km: 120 });
    for (const text of ['I do not know', '0', '']) assert.deepEqual(await ask(text), { km: null });
  });
});

describe('when Claude or Google fails', () => {
  const error = (type, message) => ({ error: { type, message } });
  const scan = (fetchFn, more) => call(scanInvoice, 'account', CALLS.scanInvoice[1], fetchFn, more);
  test('clear messages, with nothing secret in them or in the log', async () => {
    const SECRET = 'fake-claude-key fake-google-key Example Customer';
    await refused(scan(reply(error('authentication_error', SECRET), 401)), 'failed-precondition', /Contact admin/);
    await refused(scan(reply(error('invalid_request_error', 'Your credit balance is too low ' + SECRET), 400)), 'failed-precondition', /credit/);
    await refused(scan(reply(error('invalid_request_error', SECRET), 400)), 'invalid-argument', /could not open this file/);
    await refused(scan(reply(error('rate_limit_error', SECRET), 429)), 'unavailable');
    await refused(scan(reply('<html>bad gateway</html>', 502)), 'unavailable');
    await refused(scan(async () => { throw new TypeError(SECRET); }), 'unavailable');
    await refused(call(routeLookup, 'admin', CALLS.routeLookup[1], reply({ error: { status: 'INVALID_ARGUMENT', message: 'API key not valid. ' + SECRET } }, 400)),
      'failed-precondition');
    await assert.rejects(scan(reply(error('x', SECRET), 500)), e => !JSON.stringify([e.message, e.details]).includes('fake-'));
    assert.ok(logged.length >= 7);
    assert.ok(!/fake-|Example Customer/.test(logged.join('\n')), 'log: ' + logged.join('\n'));
  });
  test('time limit, also while the answer is arriving', async () => {
    const waitFor = signal => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason)));
    await refused(scan((url, { signal }) => waitFor(signal), { timeoutMs: 30 }), 'deadline-exceeded');
    await refused(scan(async (url, { signal }) => ({ ok: true, status: 200, text: () => waitFor(signal) }), { timeoutMs: 30 }), 'deadline-exceeded');
  });
  test('missing keys: refused before anything is sent or counted', async () => {
    for (const [name, uid] of [['scanInvoice', 'account'], ['scanCostPdf', 'admin'], ['routeLookup', 'admin']]) {
      const [handler, data] = CALLS[name];
      await refused(call(handler, uid, data, claude('{}'), { env: {} }), 'failed-precondition', /not set up/);
    }
    assert.equal(sent.length, 0);
    assert.equal(await admin.get('aiRateLimit'), null);
  });
});

test('deployed settings', () => {
  assert.deepEqual(Object.keys(ai).sort(), ['routeLookup', 'scanCostPdf', 'scanInvoice'], 'the handlers are not exported as functions');
  assert.ok(!('_handlers' in deployed));
  for (const [name, memory] of [['scanInvoice', 512], ['scanCostPdf', 512], ['routeLookup', 256]]) {
    assert.equal(deployed[name], ai[name]);
    const e = ai[name].__endpoint;
    assert.deepEqual([e.region, e.timeoutSeconds, e.availableMemoryMb], [['asia-southeast1'], 60, memory]);
    assert.ok(e.callableTrigger);
  }
});
