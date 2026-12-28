'use strict';
const { test, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { PROJECT, admin, reset } = require('./helpers');

const MIGRATION = path.join(__dirname, '..', 'migration');
const HASH = 'f'.repeat(64);                     // synthetic, not the hash of anything
let app, auth, dir;

const LEGACY = {
  invoiceUsers: {
    'legacy-admin-001': { name: 'Old Admin', email: 'admin@example.com', role: 'Admin', passwordHash: HASH, createdAt: 111,
                          activeSession: 'old-token', deviceBindingExempt: true },
    'legacy-sales-001': { name: 'Old One', email: 'salesman1@example.com', role: 'salesman', salesman: 'Salesman One',
                          passwordHash: HASH, createdAt: 222, lastNotifRead: 333, telegramChatId: '999',
                          linkedDesktop: { id: 'd1', label: 'Windows PC', linkedAt: 1 },
                          linkedMobile: { id: 'm1', label: 'iPhone', linkedAt: 2 } },
    'legacy-sales-002': { name: 'Old Two', email: 'salesman2@example.com', role: 'salesman', salesman: 'Salesman Two',
                          passwordHash: HASH, telegramChatId: '888' },
    'legacy-gone-001': { name: 'Left', email: 'left@example.com', role: 'suspended', passwordHash: HASH },
  },
  salesmanClaims: {
    'legacy-sales-001': { updated: 10, profile: { name: 'One', rate: 0.4 }, months: { '2026-12': { trips: [{ id: 't1', startKm: 1, endKm: 5 }] } } },
    'legacy-sales-002': { updated: 20, profile: { name: 'Two' } },
  },
  invoices: { lastModified: 1 },
};
const CSV = `name,email,role,salesman,legacyId,telegramChatId
Example Admin,admin@example.com,admin,,legacy-admin-001,
"One, Example",Salesman1@example.com,salesman,Salesman One,legacy-sales-001,100000001
Example Two,salesman2@example.com,salesman,Salesman Two,legacy-sales-002,
New Hire,newhire@example.com,staff,,,
`;

function run(args, env = {}) {
  const r = spawnSync(process.execPath, [path.join(MIGRATION, 'migrate.js'), ...args],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
  const out = r.stdout + r.stderr;
  assert.ok(!out.includes(HASH), 'output must never contain a password hash');
  return { code: r.status, out };
}
const authUsers = async () => (await auth.listUsers()).users.map(u => ({ uid: u.uid, email: u.email }))
  .sort((a, b) => a.email.localeCompare(b.email));
const snapshot = async () => ({ db: await admin.get(''), users: await authUsers() });
const mode = f => (fs.statSync(f).mode & 0o777).toString(8);
const APPLY = ['--csv', 'staff.csv', '--mapping', 'mapping.json'];

before(() => { app = initializeApp({ projectId: PROJECT }); auth = getAuth(app); });
after(() => deleteApp(app));
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(async () => {
  await reset();
  await admin.set('', LEGACY);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iht-migration-test-'));
  fs.writeFileSync(path.join(dir, 'staff.csv'), CSV);
});

test('dry run is the default and changes nothing', async () => {
  const start = await snapshot();
  for (const args of [APPLY, [...APPLY, '--dry-run']]) {
    const r = run(args);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Dry run: nothing was changed/);
    assert.match(r.out, /legacy-gone-001 .*not in the CSV/);
  }
  assert.deepEqual(await snapshot(), start);
  assert.deepEqual(fs.readdirSync(dir), ['staff.csv'], 'no local files either');
});

test('apply creates everything, rollback reverts it', async () => {
  const existing = await auth.createUser({ email: 'salesman2@example.com', password: 'synthetic-Passw0rd' });
  const start = await snapshot();

  const r = run([...APPLY, '--apply']);
  assert.equal(r.code, 0, r.out);

  // Backup: default path, complete, private.
  const [backup] = fs.readdirSync(path.join(dir, 'backups'));
  assert.match(backup, /^rtdb-pre-migration-.*\.json$/);
  const backupFile = path.join(dir, 'backups', backup);
  assert.equal(mode(backupFile), '600');
  assert.deepEqual(JSON.parse(fs.readFileSync(backupFile)), LEGACY);

  // Mapping.
  assert.equal(mode(path.join(dir, 'mapping.json')), '600');
  const mapping = JSON.parse(fs.readFileSync(path.join(dir, 'mapping.json')));
  assert.equal(fs.realpathSync(mapping.backupFile), fs.realpathSync(backupFile));
  const by = Object.fromEntries(mapping.users.map(m => [m.email, m]));
  const flags = m => [m.oldKey, m.createdAuthUser, m.staffWritten, m.claimsCopied];
  assert.deepEqual(flags(by['admin@example.com']), ['legacy-admin-001', true, true, false]);
  assert.deepEqual(flags(by['salesman1@example.com']), ['legacy-sales-001', true, true, true]);
  assert.deepEqual(flags(by['salesman2@example.com']), ['legacy-sales-002', false, true, true]);
  assert.deepEqual(flags(by['newhire@example.com']), [null, true, true, false]);
  assert.equal(by['salesman2@example.com'].newUid, existing.uid, 'existing Auth user is reused');

  // Auth users with a password sign-in (so "Forgot password?" works).
  const users = (await auth.listUsers()).users;
  assert.equal(users.length, 4);
  users.forEach(x => assert.ok(x.providerData.some(p => p.providerId === 'password'), x.email));

  // Database.
  const db = await admin.get('');
  assert.ok(!JSON.stringify(db.staff).includes('passwordHash') && !JSON.stringify(db.staff).includes(HASH));
  assert.equal(Object.keys(db.staff).length, 4);
  assert.deepEqual(db.staff[by['salesman1@example.com'].newUid], {
    name: 'One, Example', email: 'salesman1@example.com', role: 'salesman', salesman: 'Salesman One',
    legacyId: 'legacy-sales-001', telegramChatId: '100000001', createdAt: 222, lastNotifRead: 333,
    linkedDesktop: LEGACY.invoiceUsers['legacy-sales-001'].linkedDesktop,
    linkedMobile: LEGACY.invoiceUsers['legacy-sales-001'].linkedMobile,
  });
  const adminStaff = db.staff[by['admin@example.com'].newUid];
  assert.equal(adminStaff.role, 'admin');
  assert.equal(adminStaff.deviceBindingExempt, true);
  assert.equal(adminStaff.activeSession, undefined);
  assert.equal(db.staff[existing.uid].telegramChatId, '888', 'falls back to the old chat id');
  for (const e of ['salesman1@example.com', 'salesman2@example.com']) {
    assert.deepEqual(db.salesmanClaims[by[e].newUid], LEGACY.salesmanClaims[by[e].oldKey]);
  }
  assert.deepEqual(db.invoiceUsers, LEGACY.invoiceUsers, 'old users untouched');
  for (const k of Object.keys(LEGACY.salesmanClaims)) assert.deepEqual(db.salesmanClaims[k], LEGACY.salesmanClaims[k]);

  // Rollback: dry run first, then for real.
  const migrated = await snapshot();
  const dry = run(['--rollback', 'mapping.json']);
  assert.equal(dry.code, 0, dry.out);
  assert.deepEqual(await snapshot(), migrated);

  const back = run(['--rollback', 'mapping.json', '--apply']);
  assert.equal(back.code, 0, back.out);
  assert.deepEqual(await snapshot(), start, 'exactly the starting state, with the existing Auth user kept');
  assert.equal(run(['--rollback', 'mapping.json', '--apply']).code, 0, 'safe to repeat');
});

test('running it twice keeps newer data, and its rollback removes nothing it did not add', async () => {
  assert.equal(run([...APPLY, '--apply']).code, 0);
  const uid = JSON.parse(fs.readFileSync(path.join(dir, 'mapping.json'))).users[1].newUid;
  await admin.set(`salesmanClaims/${uid}/updated`, 999);
  await admin.set(`staff/${uid}/role`, 'account');
  const start = await snapshot();

  const second = ['--csv', 'staff.csv', '--mapping', 'second.json', '--apply'];
  assert.equal(run(second).code, 0);
  assert.deepEqual(await snapshot(), start);
  assert.equal(run(['--rollback', 'second.json', '--apply']).code, 0);
  assert.deepEqual(await snapshot(), start);
  assert.notEqual(run(second).code, 0, 'never overwrites a mapping file');

  const back = run(['--rollback', 'mapping.json', '--apply']);
  assert.match(back.out, /edited after the migration/);
});

test('refuses bad input before changing anything', async () => {
  const start = await snapshot();
  const bad = (csv, re) => {
    fs.writeFileSync(path.join(dir, 'bad.csv'), csv);
    const r = run(['--csv', 'bad.csv', '--apply']);
    assert.equal(r.code, 1); assert.match(r.out, re);
  };
  const head = 'name,email,role,salesman,legacyId,telegramChatId\n';
  bad('name,email\nA,a@example.com\n', /missing column/);
  bad(head + 'A,a@example.com,boss,,,\n', /role must be one of/);
  bad(head + 'A,a@example.com,salesman,,,\n', /salesman column/);
  bad(head + 'A,a@example.com,staff,,,\nB,A@example.com,staff,,,\n', /same email/);
  bad(head + 'A,not-an-email,staff,,,\n', /email is not valid/);
  const half = run([...APPLY, '--apply'], { FIREBASE_DATABASE_EMULATOR_HOST: '' });
  assert.equal(half.code, 1); assert.match(half.out, /Set both/);
  assert.deepEqual(await snapshot(), start);
  assert.ok(!fs.existsSync(path.join(dir, 'backups')));
});
