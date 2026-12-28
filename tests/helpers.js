'use strict';
// Everything here goes to the local emulators over REST, with real tokens issued by
// the Auth emulator. All people and data are synthetic.
const PROJECT = 'demo-iht-invoices';
const AUTH = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const DB = process.env.FIREBASE_DATABASE_EMULATOR_HOST;
if (!AUTH || !DB) throw new Error('Run with "npm test": these tests need the Firebase emulators.');

const PASSWORD = 'synthetic-Passw0rd';
const dbUrl = (path, token) =>
  `http://${DB}/${path}.json?ns=${PROJECT}-default-rtdb${token ? `&auth=${token}` : ''}`;
const OWNER = { Authorization: 'Bearer owner' };      // emulator-only admin access

async function json(res) {
  const body = await res.json();
  if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(body)}`);
  return body;
}
const admin = {
  get: path => fetch(dbUrl(path), { headers: OWNER }).then(json),
  set: (path, value) => fetch(dbUrl(path), { method: 'PUT', headers: OWNER, body: JSON.stringify(value) }).then(json),
};
const idp = (method, body) =>
  fetch(`http://${AUTH}/identitytoolkit.googleapis.com/v1/accounts:${method}?key=demo-key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(json);

async function reset() {
  await fetch(`http://${AUTH}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE', headers: OWNER }).then(json);
  await admin.set('', null);
}
// → { uid, token }
const signUp = email => idp('signUp', { email, password: PASSWORD, returnSecureToken: true })
  .then(r => ({ uid: r.localId, token: r.idToken }));
const signInAnonymously = () => idp('signUp', { returnSecureToken: true })
  .then(r => ({ uid: r.localId, token: r.idToken }));

// Reads and writes as a signed-in user; true = allowed, false = denied by the rules.
async function allowed(res) {
  const body = await res.text();
  if (res.ok) return true;
  if (res.status === 401 && /permission denied/i.test(body)) return false;
  throw new Error(`Unexpected answer ${res.status}: ${body}`);
}
const canRead = (user, path) => fetch(dbUrl(path, user && user.token)).then(allowed);
const canWrite = (user, path, value) =>
  fetch(dbUrl(path, user && user.token), { method: 'PUT', body: JSON.stringify(value) }).then(allowed);
const canUpdate = (user, path, value) =>
  fetch(dbUrl(path, user && user.token), { method: 'PATCH', body: JSON.stringify(value) }).then(allowed);

module.exports = { PROJECT, PASSWORD, admin, reset, signUp, signInAnonymously, canRead, canWrite, canUpdate };
