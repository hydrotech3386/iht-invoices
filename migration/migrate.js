#!/usr/bin/env node
'use strict';
/*
 * Moves Invoice Tracker / Salesman Claim users from the old invoiceUsers table to
 * Firebase Auth (Email/Password) + /staff/{uid}, and copies salesmanClaims to the
 * new uids. Dry run unless --apply is given. See README.md for the run order.
 *
 * Never prints or copies password hashes. Old nodes are only read, never changed.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const { parse: parseCsv } = require('csv-parse/sync');
const { initializeApp, applicationDefault, deleteApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getDatabase } = require('firebase-admin/database');

const ROLES = ['management', 'admin', 'account', 'salesman', 'staff'];
const COLUMNS = ['name', 'email', 'role', 'salesman', 'legacyId', 'telegramChatId'];
// Copied from invoiceUsers/{legacyId} when present. An allow-list, so passwordHash
// (and the old activeSession marker) can never come along.
const KEEP_FIELDS = ['createdAt', 'deviceBindingExempt', 'lastNotifRead', 'linkedDesktop', 'linkedMobile'];
const EMULATOR_PROJECT = 'demo-iht-invoices';

const HELP = `Usage
  node migrate.js --csv <file> [--apply]
  node migrate.js --rollback <mapping.json> [--apply]

Options
  --csv <file>           Staff list: ${COLUMNS.join(',')}
  --rollback <file>      Undo the migration recorded in this mapping file
  --apply                Really write. Without it nothing is changed anywhere.
  --dry-run              The default; only for being explicit
  --backup <file>        Backup path (default ./backups/rtdb-pre-migration-<timestamp>.json)
  --mapping <file>       Mapping path (default ./mappings/mapping-<timestamp>.json)
  --project <id>         Firebase project id (live only)
  --database-url <url>   Realtime Database URL (required for live)
`;

class UserError extends Error {}
const log = (...a) => console.log(...a);

function readOptions(argv) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: {
      csv: { type: 'string' }, rollback: { type: 'string' },
      apply: { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      backup: { type: 'string' }, mapping: { type: 'string' },
      project: { type: 'string' }, 'database-url': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    } }));
  } catch (e) { throw new UserError(`${e.message}\n\n${HELP}`); }
  if (values.help) return values;
  if (values.apply && values['dry-run']) throw new UserError('Use either --apply or --dry-run, not both.');
  if (!!values.csv === !!values.rollback) throw new UserError(`Give either --csv or --rollback.\n\n${HELP}`);
  return values;
}

function connect(opts) {
  const authEmu = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  const dbEmu = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
  // With only one set, half of the run would hit the live project.
  if (!authEmu !== !dbEmu) {
    throw new UserError('Set both FIREBASE_AUTH_EMULATOR_HOST and FIREBASE_DATABASE_EMULATOR_HOST, or neither.');
  }
  if (authEmu) {
    const projectId = opts.project || EMULATOR_PROJECT;
    const databaseURL = `http://${dbEmu}?ns=${projectId}-default-rtdb`;
    return { app: initializeApp({ projectId, databaseURL }), target: `EMULATOR ${databaseURL}` };
  }
  const databaseURL = opts['database-url'];
  if (!databaseURL) throw new UserError('Live run: --database-url is required (see README.md).');
  return {
    app: initializeApp({ credential: applicationDefault(), databaseURL, ...(opts.project && { projectId: opts.project }) }),
    target: `LIVE ${databaseURL}`,
  };
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

// New files only (never overwrite an earlier backup), readable by the owner only.
function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
}
// Replaces the mapping in one step, so a crash cannot leave half a file.
function replacePrivate(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

async function backupDatabase(db, file) {
  const data = (await db.ref('/').once('value')).val();
  if (data === null) throw new UserError('The database is empty. Wrong --database-url? Nothing was changed.');
  writePrivate(file, data);
  log(`Backup written: ${file}`);
}

function readStaffCsv(file) {
  let records;
  try {
    records = parseCsv(fs.readFileSync(file), { columns: true, bom: true, skip_empty_lines: true, trim: true });
  } catch (e) { throw new UserError(`Cannot read ${file}: ${e.message}`); }
  if (!records.length) throw new UserError(`${file} has no rows.`);
  const missing = COLUMNS.filter(c => !(c in records[0]));
  if (missing.length) throw new UserError(`${file} is missing column(s): ${missing.join(', ')}`);

  const problems = [];
  const seen = { email: new Map(), legacyId: new Map() };
  const rows = records.map((r, i) => {
    const line = i + 2;
    const row = { ...r, email: r.email.toLowerCase(), role: r.role.toLowerCase() };
    if (!row.name) problems.push(`row ${line}: name is empty`);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) problems.push(`row ${line}: email is not valid`);
    if (!ROLES.includes(row.role)) problems.push(`row ${line}: role must be one of ${ROLES.join(', ')}`);
    if (row.role === 'salesman' && !row.salesman) problems.push(`row ${line}: a salesman needs the salesman column`);
    if (/[.#$\[\]\/]/.test(row.legacyId)) problems.push(`row ${line}: legacyId is not a valid database key`);
    for (const key of ['email', 'legacyId']) {
      if (!row[key]) continue;
      if (seen[key].has(row[key])) problems.push(`row ${line}: same ${key} as row ${seen[key].get(row[key])}`);
      else seen[key].set(row[key], line);
    }
    return row;
  });
  if (problems.length) throw new UserError(`Fix the CSV first. Nothing was changed.\n  ${problems.join('\n  ')}`);
  return rows;
}

async function findAuthUser(auth, email) {
  try { return await auth.getUserByEmail(email); }
  catch (e) { if (e.code === 'auth/user-not-found') return null; throw e; }
}

async function migrate(opts, { auth, db }) {
  const rows = readStaffCsv(opts.csv);
  const get = async p => (await db.ref(p).once('value')).val();
  const has = async p => (await db.ref(p).once('value')).exists();

  const plan = [];
  const warnings = [];
  for (const row of rows) {
    const legacy = row.legacyId ? await get(`invoiceUsers/${row.legacyId}`) : null;
    const user = await findAuthUser(auth, row.email);
    const item = {
      row, legacy, user,
      staffExists: !!user && await has(`staff/${user.uid}`),
      claims: !!row.legacyId && await has(`salesmanClaims/${row.legacyId}`),
      claimsExist: !!user && await has(`salesmanClaims/${user.uid}`),
    };
    if (row.legacyId && !legacy) warnings.push(`${row.email}: invoiceUsers/${row.legacyId} not found, CSV values only`);
    const legacyEmail = legacy && String(legacy.email || legacy.username || '').toLowerCase();
    if (legacyEmail && legacyEmail !== row.email) warnings.push(`${row.email}: invoiceUsers/${row.legacyId} has a different email — check the legacyId`);
    if (user && user.disabled) warnings.push(`${row.email}: the existing Auth user is disabled`);
    if (item.staffExists) warnings.push(`${row.email}: /staff record already exists and will be left as it is`);
    if (item.claims && item.claimsExist) warnings.push(`${row.email}: claims already exist under the new uid and will be left as they are`);
    plan.push(item);
  }
  const listed = new Set(rows.map(r => r.legacyId).filter(Boolean));
  for (const [id, u] of Object.entries(await get('invoiceUsers') || {})) {
    if (!listed.has(id)) warnings.push(`invoiceUsers/${id} (role ${u.role || 'none'}) is not in the CSV — that person will not be able to sign in`);
  }

  for (const p of plan) {
    log(`- ${p.row.email} [${p.row.role}]: ${p.user ? 'reuse Auth user' : 'create Auth user'}`
      + `, ${p.staffExists ? 'keep existing /staff' : 'write /staff'}`
      + (p.claims ? (p.claimsExist ? ', keep existing claims' : ', copy claims') : ', no claims'));
  }
  warnings.forEach(w => log(`! ${w}`));
  if (!opts.apply) { log('\nDry run: nothing was changed. Add --apply to do it.'); return null; }

  const now = stamp();
  const backupFile = path.resolve(opts.backup || `backups/rtdb-pre-migration-${now}.json`);
  const mappingFile = path.resolve(opts.mapping || `mappings/mapping-${now}.json`);
  if (fs.existsSync(mappingFile)) throw new UserError(`${mappingFile} already exists. Nothing was changed.`);
  await backupDatabase(db, backupFile);

  const mapping = { createdAt: new Date().toISOString(), databaseURL: db.app.options.databaseURL, backupFile, users: [] };
  writePrivate(mappingFile, mapping);
  // Saved before and after every step, so an interrupted run can still be rolled back.
  const saveMapping = () => replacePrivate(mappingFile, mapping);

  try {
    for (const { row, legacy, user } of plan) {
      // A random password nobody knows: staff set their own with "Forgot password?".
      const uid = user ? user.uid : crypto.randomUUID().replace(/-/g, '');
      const entry = { oldKey: row.legacyId || null, newUid: uid, email: row.email,
                      createdAuthUser: false, staffWritten: false, claimsCopied: false };
      mapping.users.push(entry);
      if (!user) {
        entry.createdAuthUser = true; saveMapping();
        await auth.createUser({ uid, email: row.email, displayName: row.name, password: crypto.randomBytes(32).toString('base64url') });
      }
      if (!await has(`staff/${uid}`)) {
        const staff = { createdAt: Date.now() };
        KEEP_FIELDS.forEach(f => { if (legacy && legacy[f] != null) staff[f] = legacy[f]; });
        const chatId = row.telegramChatId || (legacy && legacy.telegramChatId);
        Object.assign(staff, { name: row.name, email: row.email, role: row.role },
          row.salesman && { salesman: row.salesman },
          row.legacyId && { legacyId: row.legacyId },
          chatId && { telegramChatId: String(chatId) });
        entry.staffWritten = true; saveMapping();
        await db.ref(`staff/${uid}`).set(staff);
      }
      const claims = row.legacyId ? await get(`salesmanClaims/${row.legacyId}`) : null;
      if (claims !== null && !await has(`salesmanClaims/${uid}`)) {
        entry.claimsCopied = true; saveMapping();
        await db.ref(`salesmanClaims/${uid}`).set(claims);
      }
      saveMapping();
      log(`✓ ${row.email}`);
    }
  } catch (e) {
    log(`\nStopped part-way. Undo what was done with:\n  node migrate.js --rollback ${mappingFile} --apply`);
    throw e;
  }
  log(`\nDone: ${mapping.users.length} staff. Mapping for rollback: ${mappingFile}`);
  return { backupFile, mappingFile };
}

async function rollback(opts, { auth, db }) {
  let mapping;
  try { mapping = JSON.parse(fs.readFileSync(opts.rollback, 'utf8')); }
  catch (e) { throw new UserError(`Cannot read ${opts.rollback}: ${e.message}`); }
  if (!Array.isArray(mapping.users) || mapping.users.some(u => !u.newUid || /[.#$\[\]\/]/.test(u.newUid))) {
    throw new UserError(`${opts.rollback} is not a mapping file.`);
  }
  if (mapping.databaseURL !== db.app.options.databaseURL) {
    throw new UserError(`This mapping belongs to another database (${mapping.databaseURL}). Nothing was changed.`);
  }
  for (const u of mapping.users) {
    const steps = [u.staffWritten && `delete /staff/${u.newUid}`, u.claimsCopied && `delete /salesmanClaims/${u.newUid}`,
                   u.createdAuthUser ? 'delete Auth user' : 'keep Auth user (existed before)'].filter(Boolean);
    log(`- ${u.email}: ${steps.join(', ')}`);
    if (u.claimsCopied) {
      const at = async id => (await db.ref(`salesmanClaims/${id}/updated`).once('value')).val();
      if (await at(u.newUid) !== await at(u.oldKey)) log(`! ${u.email}: claims were edited after the migration; those edits will survive only in the backup`);
    }
  }
  if (!opts.apply) { log('\nDry run: nothing was changed. Add --apply to do it.'); return null; }

  const backupFile = path.resolve(opts.backup || `backups/rtdb-pre-rollback-${stamp()}.json`);
  await backupDatabase(db, backupFile);
  for (const u of mapping.users) {
    if (u.claimsCopied) await db.ref(`salesmanClaims/${u.newUid}`).remove();
    if (u.staffWritten) await db.ref(`staff/${u.newUid}`).remove();
    if (u.createdAuthUser) {
      await auth.deleteUser(u.newUid).catch(e => { if (e.code !== 'auth/user-not-found') throw e; });
    }
    log(`✓ ${u.email}`);
  }
  log('\nRolled back. invoiceUsers and the old salesmanClaims were never changed.');
  return { backupFile };
}

async function main(argv) {
  const opts = readOptions(argv);
  if (opts.help) { log(HELP); return null; }
  const { app, target } = connect(opts);
  log(`Target: ${target}\nMode:   ${opts.apply ? 'APPLY' : 'dry run'}${opts.rollback ? ' (rollback)' : ''}\n`);
  try {
    const services = { auth: getAuth(app), db: getDatabase(app) };
    return await (opts.rollback ? rollback(opts, services) : migrate(opts, services));
  } finally { await deleteApp(app); }
}

main(process.argv.slice(2)).catch(e => {
  console.error(e instanceof UserError ? e.message : e);
  process.exitCode = 1;
});
