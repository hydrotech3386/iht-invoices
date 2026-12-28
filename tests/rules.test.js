'use strict';
const { test, before, describe } = require('node:test');
const assert = require('node:assert/strict');
const { admin, reset, signUp, signInAnonymously, canRead, canWrite, canUpdate } = require('./helpers');

const SECRETS = ['appSettings/claudeApiKey', 'appSettings/telegramBotToken', 'appSettings/googleApiKey'];
const SETTINGS = ['sites', 'commAdjustments', 'commSchemes', 'handlingFees', 'transportRate', 'transportMin',
                  'transportCache', 'lastBackupReminder', 'overdueSummary', 'overdueEmailLastRun'];
// invoiceUsers was deleted and has no rule of its own; it must stay closed by default.
const LOCKED = ['invoiceUsers', 'secrets', 'invoiceNotifications', 'users', 'schedule', 'requests', 'notifications',
                'resetThrottle', 'resetThrottle/_global', 'aiRateLimit', 'aiRateLimit/someone',
                'telegramThrottle', 'telegramThrottle/someone', 'telegramConnect', 'telegramConnect/someone'];
const EVERYTHING = ['', 'invoices', 'staff', 'salesmanClaims', 'salesmanLists', 'stock', 'notificationLog',
                    'appSettings', 'appSettings/sites', 'deviceRequests', ...SECRETS, ...LOCKED];
const u = {};

const yes = async (what, p) => assert.equal(await p, true, `${what} should be allowed`);
const no = async (what, p) => assert.equal(await p, false, `${what} should be denied`);

async function deniedEverywhere(user, extra = []) {
  for (const path of [...EVERYTHING, ...extra]) {
    await no(`read /${path}`, canRead(user, path));
    await no(`write /${path}`, canWrite(user, path, { x: 1 }));
  }
}

before(async () => {
  await reset();
  const staff = {};
  for (const [key, role] of Object.entries({
    management: 'management', admin: 'admin', account: 'account', salesman1: 'salesman', salesman2: 'salesman',
    staff: 'staff', oldCase: 'Salesman', pending: 'pending', suspended: 'suspended', badRole: 'superuser',
  })) {
    u[key] = await signUp(`${key.toLowerCase()}@example.com`);
    staff[u[key].uid] = { name: key, email: `${key.toLowerCase()}@example.com`, role };
  }
  u.noRecord = await signUp('norecord@example.com');
  u.anonymous = await signInAnonymously();
  // Even a staff record must not help an anonymous sign-in.
  staff[u.anonymous.uid] = { name: 'anon', role: 'admin' };

  await admin.set('', {
    staff,
    invoices: { invoices: [{ id: 'i1', invoiceNo: 'TEST-001' }], lastModified: 1 },
    invoiceUsers: { legacy1: { email: 'salesman1@example.com', passwordHash: 'not-a-real-hash' } },
    salesmanClaims: {
      [u.salesman1.uid]: { updated: 1, profile: { name: 'One' } },
      [u.salesman2.uid]: { updated: 1, profile: { name: 'Two' } },
      legacy1: { updated: 1 },
    },
    salesmanLists: { areas: ['Test Area'] },
    stock: { items: { s1: { name: 'Test pump' } } },
    appSettings: { sites: { a: { km: 1 } }, transportRate: 1.2, claudeApiKey: 'fake', telegramBotToken: 'fake', googleApiKey: 'fake' },
  });
});

describe('no access without active staff', () => {
  test('not signed in', () => deniedEverywhere(null, [`salesmanClaims/${u.salesman1.uid}`, `staff/${u.salesman1.uid}`]));
  test('anonymous sign-in, even with an admin staff record', () =>
    deniedEverywhere(u.anonymous, [`salesmanClaims/${u.anonymous.uid}`, `staff/${u.anonymous.uid}`]));
  for (const who of ['pending', 'suspended', 'badRole', 'noRecord']) {
    test(who, async () => {
      const own = `staff/${u[who].uid}`;
      await deniedEverywhere(u[who], [`salesmanClaims/${u[who].uid}`, `salesmanClaims/${u.salesman1.uid}`]);
      // The apps read the own record to say why access is refused. Nothing else.
      await yes('read own staff record', canRead(u[who], own));
      await no('activate self', canWrite(u[who], `${own}/role`, 'admin'));
      await no('create or replace own record', canWrite(u[who], own, { name: 'x', role: 'admin' }));
      await no('write own activeSession', canWrite(u[who], `${own}/activeSession`, 'token'));
      await no('set own chat id', canWrite(u[who], `${own}/telegramChatId`, '1001'));
      await no('clear own chat id', canWrite(u[who], `${own}/telegramChatId`, null));
    });
  }
});

describe('own Telegram chat id', () => {
  for (const who of ['management', 'admin', 'account', 'salesman1', 'staff', 'oldCase']) {
    test(who, async () => {
      const own = `staff/${u[who].uid}/telegramChatId`;
      await yes('set', canWrite(u[who], own, '1001'));
      await yes('change, the way the app does', canUpdate(u[who], `staff/${u[who].uid}`, { telegramChatId: '-1001234567890' }));
      for (const bad of ['', 'x', '12a', '@name', '--5', '5-', ' 5', '1.5', '1'.repeat(21), 1001, true, { id: '1001' }]) {
        await no(`value ${JSON.stringify(bad)}`, canWrite(u[who], own, bad));
      }
      assert.equal(await admin.get(own), '-1001234567890');
      await yes('clear', canUpdate(u[who], `staff/${u[who].uid}`, { telegramChatId: null }));
      assert.equal(await admin.get(own), null);
      await no('smuggle in a role', canUpdate(u[who === 'management' || who === 'admin' ? 'account' : who],
        `staff/${u[who === 'management' || who === 'admin' ? 'account' : who].uid}`, { telegramChatId: '1001', role: 'admin' }));
    });
  }
  test("someone else's: management and admin only", async () => {
    const other = `staff/${u.salesman2.uid}/telegramChatId`;
    for (const who of ['account', 'salesman1', 'staff', 'pending', 'suspended', 'noRecord', 'anonymous']) {
      await no(`${who} sets`, canWrite(u[who], other, '1001'));
      await no(`${who} clears`, canWrite(u[who], other, null));
    }
    await no('not signed in', canWrite(null, other, '1001'));
    for (const who of ['management', 'admin']) await yes(who, canWrite(u[who], other, '1001'));
    await no('management, not a number', canWrite(u.management, other, 'x'));
  });
});

describe('salesman', () => {
  test('reads and writes only the own claims', async () => {
    const own = `salesmanClaims/${u.salesman1.uid}`, other = `salesmanClaims/${u.salesman2.uid}`;
    await yes('read own', canRead(u.salesman1, own));
    await yes('write own', canWrite(u.salesman1, own, { updated: 2 }));
    await no('read other', canRead(u.salesman1, other));
    await no('write other', canWrite(u.salesman1, other, { updated: 2 }));
    await no('write into other', canWrite(u.salesman1, `${other}/updated`, 2));
    await no('list all', canRead(u.salesman1, 'salesmanClaims'));
    await no('read legacy node', canRead(u.salesman1, 'salesmanClaims/legacy1'));
  });

  test('updates only safe fields of the own staff record', async () => {
    const own = `staff/${u.salesman1.uid}`, other = `staff/${u.salesman2.uid}`;
    const device = { id: 'dev1', label: 'Windows PC', linkedAt: 1 };
    await yes('sign-in update', canUpdate(u.salesman1, own, { activeSession: 'token', linkedDesktop: device }));
    await yes('linkedMobile', canWrite(u.salesman1, `${own}/linkedMobile`, device));
    await yes('lastNotifRead', canWrite(u.salesman1, `${own}/lastNotifRead`, 5));
    await yes('clear activeSession', canWrite(u.salesman1, `${own}/activeSession`, null));

    await no('role', canWrite(u.salesman1, `${own}/role`, 'admin'));
    await no('role smuggled into an allowed update', canUpdate(u.salesman1, own, { activeSession: 't', role: 'admin' }));
    await no('whole own record', canWrite(u.salesman1, own, { name: 'x', role: 'admin' }));
    for (const f of ['name', 'email', 'salesman', 'deviceBindingExempt', 'telegramChatId', 'anythingElse']) {
      await no(f, canWrite(u.salesman1, `${own}/${f}`, 'x'));
    }
    await no('markup in a device label', canWrite(u.salesman1, `${own}/linkedMobile`, { ...device, label: '<img src=x>' }));
    await no('extra data in a device link', canWrite(u.salesman1, `${own}/linkedMobile`, { ...device, extra: 1 }));

    await no('read other', canRead(u.salesman1, other));
    await no('list staff', canRead(u.salesman1, 'staff'));
    await no('other role', canWrite(u.salesman1, `${other}/role`, 'suspended'));
    await no('other activeSession', canWrite(u.salesman1, `${other}/activeSession`, 'x'));
    assert.equal(await admin.get(`${own}/role`), 'salesman');
  });

  test('reads non-secret settings one by one, never the root or the keys', async () => {
    await yes('sites', canRead(u.salesman1, 'appSettings/sites'));
    await no('root', canRead(u.salesman1, 'appSettings'));
    for (const p of SECRETS) {
      await no(`read ${p}`, canRead(u.salesman1, p));
      await no(`write ${p}`, canWrite(u.salesman1, p, 'x'));
    }
    await no('unknown setting', canRead(u.salesman1, 'appSettings/somethingNew'));
    await no('write a setting', canWrite(u.salesman1, 'appSettings/transportRate', 99));
  });

  test('uses invoices, lists and stock reservations, but cannot change stock', async () => {
    await yes('read invoices', canRead(u.salesman1, 'invoices'));
    await yes('write invoices (comments live in the same blob)', canWrite(u.salesman1, 'invoices/lastModified', 2));
    await yes('write shared lists', canUpdate(u.salesman1, 'salesmanLists', { areas: ['Test Area', 'Other'] }));
    await yes('read stock', canRead(u.salesman1, 'stock'));
    await yes('reserve', canWrite(u.salesman1, 'stock/reservations/r1', { itemId: 's1', qty: 1 }));
    await no('stock item', canWrite(u.salesman1, 'stock/items/s1/qtyOnHand', 100));
    await no('stock move', canWrite(u.salesman1, 'stock/moves/m1', { qty: 1 }));
  });

  test('adds notifications but cannot change existing ones', async () => {
    await yes('add', canWrite(u.salesman1, 'notificationLog/n1', { text: 'hi', timestamp: 1 }));
    await yes('read', canRead(u.salesman1, 'notificationLog'));
    await no('overwrite', canWrite(u.salesman1, 'notificationLog/n1', { text: 'changed', timestamp: 1 }));
    await no('delete', canWrite(u.salesman1, 'notificationLog/n1', null));
  });

  test('a role stored in the old mixed case still counts', async () => {
    await yes('read invoices', canRead(u.oldCase, 'invoices'));
    await no('list staff', canRead(u.oldCase, 'staff'));
  });
});

for (const who of ['admin', 'management']) {
  test(`${who}: sees all claims, manages staff, invoices and settings, never the keys`, async () => {
    const me = u[who], target = `staff/${u.salesman2.uid}`;
    await yes('list claims', canRead(me, 'salesmanClaims'));
    await yes('read a claim', canRead(me, `salesmanClaims/${u.salesman1.uid}`));
    await no('write someone else\'s claim', canWrite(me, `salesmanClaims/${u.salesman1.uid}`, { updated: 9 }));
    await yes('write own claim', canWrite(me, `salesmanClaims/${me.uid}`, { updated: 9 }));

    await yes('list staff', canRead(me, 'staff'));
    await yes('change a role', canUpdate(me, target, { role: 'account', salesman: null }));
    await yes('restore it', canUpdate(me, target, { role: 'salesman', salesman: 'Two' }));
    await yes('unlink a device', canWrite(me, `${target}/linkedDesktop`, null));
    await no('unknown role', canWrite(me, `${target}/role`, 'superuser'));
    await no('store a password hash', canWrite(me, `${target}/passwordHash`, 'x'));

    await yes('read invoices', canRead(me, 'invoices'));
    await yes('write invoices', canWrite(me, 'invoices/lastModified', 3));
    for (const k of SETTINGS) {
      await yes(`write ${k}`, canWrite(me, `appSettings/${k}`, 1));
      await yes(`read ${k}`, canRead(me, `appSettings/${k}`));
    }
    await no('settings root', canRead(me, 'appSettings'));
    await no('settings root write', canWrite(me, 'appSettings', { sites: 1 }));
    for (const p of [...SECRETS, ...LOCKED]) {
      await no(`read ${p}`, canRead(me, p));
      await no(`write ${p}`, canWrite(me, p, 'x'));
    }
    await no('database root', canRead(me, ''));
  });
}

test('account: invoices, stock and settings, but no staff list or others\' claims', async () => {
  await yes('write invoices', canWrite(u.account, 'invoices/lastModified', 4));
  await yes('stock item', canWrite(u.account, 'stock/items/s1/qtyOnHand', 5));
  await yes('setting', canWrite(u.account, 'appSettings/transportRate', 1.3));
  await no('staff list', canRead(u.account, 'staff'));
  await no('claims list', canRead(u.account, 'salesmanClaims'));
  await no('another claim', canRead(u.account, `salesmanClaims/${u.salesman1.uid}`));
  for (const p of SECRETS) await no(`read ${p}`, canRead(u.account, p));
});

test('reset email limits: hidden from every signed-in role', async () => {
  for (const who of ['salesman1', 'account', 'staff']) {
    for (const p of ['resetThrottle', 'resetThrottle/_global', `resetThrottle/${'a'.repeat(64)}`]) {
      await no(`${who} read ${p}`, canRead(u[who], p));
      await no(`${who} write ${p}`, canWrite(u[who], p, [1]));
    }
  }
});

test('AI limits: hidden from every signed-in role, also for the own uid', async () => {
  for (const who of ['management', 'admin', 'account', 'salesman1', 'staff']) {
    for (const p of ['aiRateLimit', `aiRateLimit/${u[who].uid}`, `aiRateLimit/${u[who].uid}/claude`]) {
      await no(`${who} read ${p}`, canRead(u[who], p));
      await no(`${who} write ${p}`, canWrite(u[who], p, [1]));
      await no(`${who} clear ${p}`, canWrite(u[who], p, null));
    }
  }
});

describe('registering', () => {
  const NOW = { '.sv': 'timestamp' };
  let n = 0;
  const newcomer = async () => {
    const email = `newcomer${++n}@example.com`, me = await signUp(email);
    return { me, path: `staff/${me.uid}`, record: { name: 'New Person', email, role: 'pending', createdAt: NOW } };
  };

  test('creates only the own record, only as pending', async () => {
    const { me, path, record } = await newcomer();
    for (const role of ['management', 'admin', 'account', 'salesman', 'staff', 'suspended', 'Pending', 'x', null]) {
      await no(`role ${role}`, canWrite(me, path, { ...record, role }));
    }
    for (const [what, change] of Object.entries({
      'another email': { email: 'admin@example.com' }, 'no email': { email: null }, 'no name': { name: null }, 'empty name': { name: '' },
      'long name': { name: 'x'.repeat(81) }, 'markup in the name': { name: '<img src=x>' }, 'name not text': { name: 5 },
      'no date': { createdAt: null }, 'future date': { createdAt: Date.now() + 3600e3 }, 'date not a number': { createdAt: 'today' },
      salesman: { salesman: 'One' }, 'chat ID': { telegramChatId: '1' }, 'device exemption': { deviceBindingExempt: true },
      status: { status: 'active' }, session: { activeSession: 'x' }, notifications: { lastNotifRead: 1 }, hash: { passwordHash: 'x' },
      device: { linkedDesktop: { id: 'd' } }, mobile: { linkedMobile: { id: 'm' } }, 'unknown field': { extra: 1 },
    })) await no(what, canWrite(me, path, { ...record, ...change }));
    await no('only a role', canWrite(me, `${path}/role`, 'pending'));
    await no('for someone else', canWrite(me, 'staff/someone-else', record));
    await no('not signed in', canWrite(null, path, record));
    assert.equal(await admin.get(path), null);

    await yes('register', canWrite(me, path, record));
    assert.equal((await admin.get(path)).role, 'pending');
  });
  test('anonymous sign-in cannot register', async () => {
    const anon = await signInAnonymously();
    await no('register', canWrite(anon, `staff/${anon.uid}`, { name: 'Anon', email: null, role: 'pending', createdAt: NOW }));
    await no('register', canWrite(anon, `staff/${anon.uid}`, { name: 'Anon', email: 'a@example.com', role: 'pending', createdAt: NOW }));
  });
  test('a registered person has no access and cannot change the record', async () => {
    const { me, path, record } = await newcomer();
    await yes('register', canWrite(me, path, record));
    await deniedEverywhere(me, [`salesmanClaims/${me.uid}`, `deviceRequests/${me.uid}`, `staff/${u.admin.uid}`]);
    await yes('read own record', canRead(me, path));
    await no('register again', canWrite(me, path, record));
    await no('delete it to start over', canWrite(me, path, null));
    for (const role of ['admin', 'account', 'pending']) {
      await no(`role ${role}`, canWrite(me, `${path}/role`, role));
      await no(`update to ${role}`, canUpdate(me, path, { role }));
    }
    await no('change name', canUpdate(me, path, { name: 'Other' }));
  });
  test('people with a record cannot use it to change role', async () => {
    for (const who of ['suspended', 'salesman1', 'account']) {
      const email = `${who.toLowerCase()}@example.com`;
      await no(who, canWrite(u[who], `staff/${u[who].uid}`, { name: who, email, role: 'pending', createdAt: NOW }));
    }
  });
  test('Management and Admin activate or remove a newcomer', async () => {
    for (const boss of [u.management, u.admin]) {
      const { me, path, record } = await newcomer();
      await yes('register', canWrite(me, path, record));
      await no('invoices before', canRead(me, 'invoices'));
      await yes('activate', canUpdate(boss, path, { role: 'salesman', salesman: 'One' }));
      await yes('invoices after', canRead(me, 'invoices'));
      await yes('remove', canWrite(boss, path, null));
      await no('invoices once removed', canRead(me, 'invoices'));
      await yes('ask again', canWrite(me, path, record));
    }
  });
});

describe('device change requests', () => {
  const NOW = { '.sv': 'timestamp' };
  const request = { device: 'mobile', status: 'pending', requestedAt: NOW };
  const own = who => `deviceRequests/${u[who].uid}`;

  test('active staff ask for themselves only', async () => {
    for (const who of ['salesman1', 'account', 'staff', 'admin', 'oldCase']) {
      await yes(`${who} asks`, canWrite(u[who], own(who), request));
      await yes(`${who} reads own`, canRead(u[who], own(who)));
    }
    await yes('ask for the other device', canWrite(u.salesman1, own('salesman1'), { ...request, device: 'desktop' }));
    await no('for someone else', canWrite(u.salesman1, own('salesman2'), request));
    await no('read someone else\'s', canRead(u.salesman2, own('salesman1')));
    await no('list all', canRead(u.account, 'deviceRequests'));
    await no('write all', canWrite(u.account, 'deviceRequests', { [u.account.uid]: request }));
    for (const who of ['pending', 'suspended', 'badRole', 'noRecord', 'anonymous']) await no(who, canWrite(u[who], own(who), request));
    await no('not signed in', canWrite(null, own('salesman1'), request));
  });
  test('only valid fields', async () => {
    for (const [what, change] of Object.entries({
      device: { device: 'tablet' }, 'no device': { device: null }, status: { status: 'approved' }, 'own rejection': { status: 'rejected' },
      'no status': { status: null }, 'no date': { requestedAt: null }, 'date not a number': { requestedAt: 'x' },
      'future date': { requestedAt: Date.now() + 3600e3 }, 'extra field': { role: 'admin' },
    })) await no(what, canWrite(u.salesman1, own('salesman1'), { ...request, ...change }));
    await no('not an object', canWrite(u.salesman1, own('salesman1'), 'x'));
  });
  test('Management and Admin read, reject and approve', async () => {
    for (const boss of [u.management, u.admin]) {
      await admin.set(`staff/${u.salesman1.uid}/linkedMobile`, { id: 'm1' });
      await yes('ask', canWrite(u.salesman1, own('salesman1'), request));
      await yes('list', canRead(boss, 'deviceRequests'));
      await yes('reject', canUpdate(boss, own('salesman1'), { status: 'rejected' }));
      await no('undo the rejection by hand', canWrite(u.salesman1, `${own('salesman1')}/status`, 'approved'));
      await yes('ask again', canWrite(u.salesman1, own('salesman1'), request));
      const approve = { [`staff/${u.salesman1.uid}/linkedMobile`]: null, [own('salesman1')]: null };
      await no('approve it yourself', canUpdate(u.salesman1, '', approve));
      await yes('approve', canUpdate(boss, '', approve));
      assert.equal(await admin.get(own('salesman1')), null);
      assert.equal(await admin.get(`staff/${u.salesman1.uid}/linkedMobile`), null);
    }
  });
});

test('staff: active, own claims only', async () => {
  await yes('read invoices', canRead(u.staff, 'invoices'));
  await yes('own claims', canWrite(u.staff, `salesmanClaims/${u.staff.uid}`, { updated: 1 }));
  await no('another claim', canRead(u.staff, `salesmanClaims/${u.salesman1.uid}`));
  await no('staff list', canRead(u.staff, 'staff'));
  await no('write a setting', canWrite(u.staff, 'appSettings/sites', 1));
});
