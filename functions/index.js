const crypto = require('node:crypto');
const fs = require('node:fs');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onRequest, onCall, HttpsError } = require('firebase-functions/v2/https');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getDatabase } = require('firebase-admin/database');
const { getStorage } = require('firebase-admin/storage');

const nodemailer = require('nodemailer');

initializeApp();

exports.scheduledBackup = onSchedule(
  {
    schedule: '0 2 * * *',          // 2:00 AM every night
    timeZone: 'Asia/Kuala_Lumpur',  // MYT (UTC+8)
    region: 'asia-southeast1',
    memory: '256MiB',
    timeoutSeconds: 120,
  },
  async () => {
    const db      = getDatabase();
    const storage = getStorage();

    // Full DB snapshot
    const snapshot = await db.ref('/').once('value');
    const data     = snapshot.val();

    if (!data) {
      console.warn('Database returned empty snapshot — skipping backup.');
      return;
    }

    // e.g. backups/2026-07-20/iht-invoices-2026-07-20T020000.json
    const now     = new Date();
    const dateStr = now.toISOString().slice(0, 10);
    const timeStr = now.toTimeString().slice(0, 8).replace(/:/g, '');
    const path    = `backups/${dateStr}/iht-invoices-${dateStr}T${timeStr}.json`;

    const bucket  = storage.bucket('iht-invoices.firebasestorage.app');
    const file    = bucket.file(path);

    const payload = JSON.stringify(data, null, 2);
    await file.save(payload, {
      metadata: {
        contentType: 'application/json',
        metadata: { createdBy: 'scheduledBackup', project: 'iht-invoices' },
      },
    });

    const sizeKB = (Buffer.byteLength(payload) / 1024).toFixed(1);
    console.log(`Backup complete: ${path} (${sizeKB} KB)`);
  }
);

// =====================================================================
//  Monthly overdue summary email — 1st of every month, 9:00 AM MYT
//  To: each salesman (their Invoice Tracker login email)
//  CC: all Management, Account and Admin users
//  Lists the salesman's unpaid invoices that are 30+ days old.
//
//  SMTP settings come from functions/.env (never committed):
//    SMTP_HOST, SMTP_PORT, SMTP_SECURE (true for 465), SMTP_USER, SMTP_PASS,
//    MAIL_FROM_NAME (optional), EMAIL_EXCLUDE (optional — comma-separated
//    addresses never emailed, To or CC), DRY_RUN_TO (optional — when set, every email
//    goes ONLY to this address, for testing).
// =====================================================================
const OVERDUE_MIN_DAYS = 30;
const CC_ROLES = ['management', 'account', 'admin'];

const amountPaid = inv => (inv.payments || []).reduce((s, p) => s + (p.amount || 0), 0);
const totalPayable = inv => (inv.amount || 0) + (inv.sst || 0);
const totalCreditNotes = inv => (inv.creditNotes || []).reduce((s, cn) => s + (cn.amount || 0), 0);
const effectivePayable = inv => Math.max(0, totalPayable(inv) - totalCreditNotes(inv));
const fmtRM = n => 'RM ' + Number(n || 0).toLocaleString('en', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = d => { if (!d) return '—'; const [y, m, dd] = d.split('-'); return `${+dd}/${+m}/${y}`; };
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const isEmail = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || '').trim());

// Mail settings shared by monthlyOverdueEmail and sendPasswordReset
const smtpConfigured = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
function smtpOptions() {
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS } = process.env;
  return {
    host: SMTP_HOST,
    port: Number(SMTP_PORT) || 465,
    secure: String(SMTP_SECURE || (Number(SMTP_PORT) === 465 ? 'true' : 'false')).toLowerCase() === 'true',
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  };
}
const mailFrom = () => `"${process.env.MAIL_FROM_NAME || 'Hydrotech Invoice Tracker'}" <${process.env.SMTP_USER}>`;

function todayMYT() {
  // Calendar date in Malaysia, independent of the server's timezone
  const s = new Date().toLocaleString('en-CA', { timeZone: 'Asia/Kuala_Lumpur' }).slice(0, 10);
  return new Date(s + 'T00:00:00Z');
}

function buildEmail(salesman, list, monthLabel) {
  const total = list.reduce((s, x) => s + x.balance, 0);
  const rows = list.map(x => `
    <tr>
      <td style="padding:6px 8px;border:1px solid #ddd;font-weight:600">${esc(x.inv.invoiceNo || '—')}</td>
      <td style="padding:6px 8px;border:1px solid #ddd">${esc(x.inv.customer || '—')}</td>
      <td style="padding:6px 8px;border:1px solid #ddd">${fmtDate(x.inv.invoiceDate)}</td>
      <td style="padding:6px 8px;border:1px solid #ddd;text-align:right">${fmtRM(x.payable)}</td>
      <td style="padding:6px 8px;border:1px solid #ddd;text-align:right">${fmtRM(x.paid)}</td>
      <td style="padding:6px 8px;border:1px solid #ddd;text-align:right;font-weight:700;color:#c0392b">${fmtRM(x.balance)}</td>
      <td style="padding:6px 8px;border:1px solid #ddd;text-align:center">${x.daysOld}</td>
    </tr>`).join('');
  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#222">
    <p>Dear ${esc(salesman)},</p>
    <p>Below are your invoices that have been unpaid for <b>${OVERDUE_MIN_DAYS} days or more</b> as at ${monthLabel}.
       Please follow up with the customers concerned.</p>
    <table style="border-collapse:collapse;font-size:13px">
      <thead><tr style="background:#16213e;color:#fff">
        <th style="padding:7px 8px;border:1px solid #16213e;text-align:left">Invoice</th>
        <th style="padding:7px 8px;border:1px solid #16213e;text-align:left">Customer</th>
        <th style="padding:7px 8px;border:1px solid #16213e;text-align:left">Invoice Date</th>
        <th style="padding:7px 8px;border:1px solid #16213e;text-align:right">Amount</th>
        <th style="padding:7px 8px;border:1px solid #16213e;text-align:right">Paid</th>
        <th style="padding:7px 8px;border:1px solid #16213e;text-align:right">Balance</th>
        <th style="padding:7px 8px;border:1px solid #16213e;text-align:center">Days</th>
      </tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr style="background:#f4f4f4">
        <td colspan="5" style="padding:7px 8px;border:1px solid #ddd;text-align:right;font-weight:700">Total outstanding (${list.length} invoice${list.length > 1 ? 's' : ''})</td>
        <td style="padding:7px 8px;border:1px solid #ddd;text-align:right;font-weight:700;color:#c0392b">${fmtRM(total)}</td>
        <td style="border:1px solid #ddd"></td>
      </tr></tfoot>
    </table>
    <p style="margin-top:16px">Full details: <a href="https://hydrotech3386.github.io/iht-invoices/">Invoice Tracker</a></p>
    <p style="color:#888;font-size:12px">This is an automatic monthly email from the Invoice Tracker.</p>
  </div>`;
  const text = `Dear ${salesman},\n\nUnpaid invoices ${OVERDUE_MIN_DAYS}+ days as at ${monthLabel}:\n\n` +
    list.map(x => `${x.inv.invoiceNo || '-'}  ${x.inv.customer || '-'}  ${fmtDate(x.inv.invoiceDate)}  balance ${fmtRM(x.balance)}  (${x.daysOld} days)`).join('\n') +
    `\n\nTotal outstanding: ${fmtRM(total)}\n\nhttps://hydrotech3386.github.io/iht-invoices/`;
  return { html, text, total };
}

exports.monthlyOverdueEmail = onSchedule(
  {
    schedule: '0 9 1 * *',          // 9:00 AM on the 1st of every month
    timeZone: 'Asia/Kuala_Lumpur',
    region: 'asia-southeast1',
    memory: '256MiB',
    timeoutSeconds: 300,
  },
  async () => {
    const { DRY_RUN_TO, EMAIL_EXCLUDE, CC_EXCLUDE } = process.env;
    if (!smtpConfigured()) {
      console.error('SMTP settings missing in functions/.env — no emails sent.');
      return;
    }
    const db = getDatabase();
    const [invSnap, usersSnap] = await Promise.all([
      db.ref('invoices').once('value'),
      db.ref('staff').once('value'),
    ]);
    const invState = invSnap.val() || {};
    const invoices = Object.values(invState.invoices || {});
    const users = Object.values(usersSnap.val() || {});

    // Salesman name -> login email(s); CC = everyone in CC_ROLES
    const smEmails = {};
    const cc = new Set();
    users.forEach(u => {
      const role = String(u.role || '').toLowerCase();
      const email = String(u.email || '').trim();
      if (!isEmail(email)) return;
      if (role === 'salesman' && u.salesman) (smEmails[u.salesman] = smEmails[u.salesman] || []).push(email);
      if (CC_ROLES.includes(role)) cc.add(email);
    });

    const today = todayMYT();
    const bySm = {};
    invoices.forEach(inv => {
      if (!inv || !inv.invoiceDate || !inv.salesman) return;
      const payable = effectivePayable(inv);
      const paid = amountPaid(inv);
      const balance = Math.max(0, payable - paid);
      if (balance <= 0.005) return;
      const daysOld = Math.floor((today - new Date(inv.invoiceDate + 'T00:00:00Z')) / 86400000);
      if (daysOld < OVERDUE_MIN_DAYS) return;
      (bySm[inv.salesman] = bySm[inv.salesman] || []).push({ inv, payable, paid, balance, daysOld });
    });

    const transporter = nodemailer.createTransport(smtpOptions());
    const from = mailFrom();
    const monthLabel = today.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    // EMAIL_EXCLUDE: comma-separated addresses never emailed (To or CC).
    // CC_EXCLUDE is the older name and is still honoured.
    const exclude = new Set(String([EMAIL_EXCLUDE, CC_EXCLUDE].filter(Boolean).join(','))
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
    const allowed = e => !exclude.has(String(e).toLowerCase());
    const ccList = [...cc].filter(allowed);

    let sent = 0;
    for (const [sm, list] of Object.entries(bySm)) {
      const to = (smEmails[sm] || []).filter(allowed);
      if (!to.length) { console.warn(`No login email for salesman "${sm}" — skipped (${list.length} overdue).`); continue; }
      list.sort((a, b) => b.daysOld - a.daysOld);
      const { html, text, total } = buildEmail(sm, list, monthLabel);
      const subject = `Overdue Invoices — ${sm} — ${list.length} invoice(s), ${fmtRM(total)}`;
      const msg = DRY_RUN_TO
        ? { from, to: DRY_RUN_TO, subject: `[TEST] ${subject}`, html: `<p style="color:#c0392b"><b>TEST</b> — would go to: ${esc(to.join(', '))}; CC: ${esc(ccList.join(', ') || '—')}</p>` + html, text }
        : { from, to, cc: ccList.filter(e => !to.includes(e)), subject, html, text };
      try {
        await transporter.sendMail(msg);
        sent++;
        console.log(`Sent overdue summary for ${sm} (${list.length} invoices, ${fmtRM(total)})${DRY_RUN_TO ? ' [DRY RUN]' : ''}`);
      } catch (e) {
        console.error(`Failed to email ${sm}:`, e.message);
      }
    }
    await db.ref('appSettings/overdueEmailLastRun').set({ at: Date.now(), sent, dryRun: !!DRY_RUN_TO });
    console.log(`Monthly overdue email done: ${sent} sent.`);
  }
);

// =====================================================================
//  Password reset email — POST { "email": "..." }, no sign-in needed
//  Sends our own email linking straight to reset.html, because the link in
//  Firebase's own email is used up by mail scanners. Both apps share the login.
//
//  The answer is the same whether or not the account exists, the request was
//  throttled or sending failed, so it cannot be used to find staff emails.
//  Never log codes, links or email addresses here (mail and Auth error
//  messages can contain them, so only error codes are logged).
//
//  Uses the SMTP settings above. DRY_RUN_TO, EMAIL_EXCLUDE and CC_EXCLUDE do
//  not apply: a reset must reach the person who asked.
// =====================================================================
const RESET_PAGE = 'https://hydrotech3386.github.io/iht-invoices/reset.html';
const RESET_ORIGINS = /^(https:\/\/hydrotech3386\.github\.io|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
const RESET_HOUR_MS = 60 * 60 * 1000;
const RESET_MIN_GAP_MS = 60 * 1000;
const RESET_MAX_PER_EMAIL = 5;      // per rolling hour
const RESET_MAX_GLOBAL = 60;        // per rolling hour, everyone together

// Takes one slot in /resetThrottle/{key}. False when the limit is reached.
async function takeResetSlot(key, max, minGapMs) {
  const now = Date.now();
  let allowed = false;
  // Always returns a value: aborting would decide on this instance's cached copy without asking
  // the server. The last run of this callback is the one the server accepted.
  const { committed } = await getDatabase().ref(`resetThrottle/${key}`).transaction(current => {
    const recent = Object.values(current || {}).filter(t => t > now - RESET_HOUR_MS);
    allowed = recent.length < max && !recent.some(t => t > now - minGapMs);
    return allowed ? [...recent, now] : recent;
  });
  return committed && allowed;
}

function buildResetLink(firebaseLink) {
  const params = new URL(firebaseLink).searchParams;
  const oobCode = params.get('oobCode');
  if (!oobCode) throw new Error('No code in the generated link');
  const apiKey = params.get('apiKey');
  return `${RESET_PAGE}?mode=resetPassword&oobCode=${encodeURIComponent(oobCode)}` +
    (apiKey ? `&apiKey=${encodeURIComponent(apiKey)}` : '') + '&lang=en';
}

function buildResetEmail(email, link) {
  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#222;max-width:520px">
    <p>Hello,</p>
    <p>We received a request to reset the password for <b>${esc(email)}</b>.
       The same login works for Invoice Tracker and Salesman Claim.</p>
    <p style="margin:24px 0"><a href="${esc(link)}" style="display:inline-block;background:#e94560;color:#fff;text-decoration:none;font-weight:700;padding:12px 24px;border-radius:8px">Reset password</a></p>
    <p>If the button doesn't work, open this link:<br>
       <a href="${esc(link)}" style="word-break:break-all">${esc(link)}</a></p>
    <p>This link expires in 1 hour.</p>
    <p style="color:#666;font-size:13px">If you didn't ask for this, you can ignore this email. Your password won't change.</p>
  </div>`;
  const text = `Hello,\n\nWe received a request to reset the password for ${email}.\n` +
    `The same login works for Invoice Tracker and Salesman Claim.\n\n` +
    `Reset your password:\n${link}\n\nThis link expires in 1 hour.\n\n` +
    `If you didn't ask for this, you can ignore this email. Your password won't change.\n`;
  return { subject: 'Reset your Hydrotech app password', html, text };
}

async function sendResetMail(msg) {
  if (process.env.FUNCTIONS_EMULATOR === 'true') {
    // Local emulator: never contact a mail server. Tests read the mail from this file.
    if (!process.env.RESET_MAIL_CAPTURE) throw new Error('RESET_MAIL_CAPTURE is not set');
    const { message } = await nodemailer.createTransport({ jsonTransport: true }).sendMail(msg);
    fs.appendFileSync(process.env.RESET_MAIL_CAPTURE, message + '\n');
    return;
  }
  await nodemailer.createTransport({
    ...smtpOptions(), connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 20000,
  }).sendMail(msg);
}

async function processReset(email) {
  if (!smtpConfigured()) {
    console.error('Password reset: SMTP settings missing in functions/.env — no email sent.');
    return;
  }
  let user;
  try {
    user = await getAuth().getUserByEmail(email);
  } catch (e) {
    if (e.code === 'auth/user-not-found') return;
    throw e;
  }
  if (user.disabled) return;

  // Per-person limit first, so repeated requests for one person cannot use up everyone's limit.
  const key = crypto.createHash('sha256').update(email).digest('hex');
  if (!await takeResetSlot(key, RESET_MAX_PER_EMAIL, RESET_MIN_GAP_MS)) {
    console.log('Password reset: throttled for this address.');
    return;
  }
  if (!await takeResetSlot('_global', RESET_MAX_GLOBAL, 0)) {
    console.warn('Password reset: hourly limit for all addresses reached.');
    return;
  }

  const link = buildResetLink(await getAuth().generatePasswordResetLink(email));
  await sendResetMail({ from: mailFrom(), to: { name: '', address: email }, ...buildResetEmail(email, link) });
  console.log('Password reset: email sent.');
}

exports.sendPasswordReset = onRequest(
  {
    region: 'asia-southeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
    maxInstances: 5,
    invoker: 'public',
    cors: false,                    // handled below; otherwise the emulator allows every origin
  },
  async (req, res) => {
    const origin = req.get('Origin');
    res.set('Vary', 'Origin');
    res.set('Cache-Control', 'no-store');
    if (origin && RESET_ORIGINS.test(origin)) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Methods', 'POST');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
      res.set('Access-Control-Max-Age', '3600');
    }
    if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
    if (req.method !== 'POST') { res.set('Allow', 'POST, OPTIONS').status(405).json({ error: 'Method not allowed' }); return; }

    // JSON only: a plain HTML form on another site can post without a CORS check.
    const raw = req.is('application/json') && req.body ? req.body.email : null;
    const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (email.length > 254 || !isEmail(email)) { res.status(400).json({ error: 'Invalid request' }); return; }

    try {
      await processReset(email);
    } catch (e) {
      console.error('Password reset: failed, no email sent.', (e && e.code) || (e && e.name) || 'unknown');
    }
    res.status(200).json({ ok: true });
  }
);

// Invoice scanning, PDF cost import, Google Places and AI lookups
Object.assign(exports, require('./ai'));

// =====================================================================
//  Telegram alerts — callables used by the web app
//    telegramSend  { event, text, salesman? }                    -> { sent, failed }
//    telegramSend  { event: 'new_registration' }                 -> { sent, failed }  (pending people only)
//    telegramTest  { target: 'user', uid } | { target: 'management' }
//                                        -> { sent, failed, error?, bot? }
//    telegramConnectStart  {}              -> { code, bot }
//    telegramConnectCheck  { code }        -> { status, chatId? }  (chatId: the caller's own)
//
//  The bot token (TELEGRAM_BOT_TOKEN in functions/.env) never leaves the server and the browser
//  never names a chat id: recipients are looked up in /staff from the event.
//  The browser supplies the message text it also puts in the Notification Centre, so the text is
//  limited to the event's own heading, and everything except <b> and <i> is escaped.
//  Never log the token, chat ids or message text.
//
//  There is no event for the salesman overdue summary: monthlyOverdueEmail covers it.
// =====================================================================
const STAFF_ROLES = ['management', 'admin', 'account', 'salesman', 'staff'];
const STOCK_EDITORS = ['management', 'admin', 'account'];
const TG_MAX_TEXT = 4096;             // Telegram's own limit
const TG_MAX_PER_MINUTE = 30;         // per caller; opening Stock can expire several reservations at once
const TG_WINDOW_MS = 60 * 1000;

// from: roles that can do this in the app. to: roles that get the alert.
// toSalesman: goes to the salesman named in the call instead.
// The sender is left out unless includeSender is set.
const TG_EVENTS = {
  invoiceAdded:       { heading: '📄 <b>New Invoice Added</b>',      from: ['account'], to: ['admin'] },
  invoiceUpdated:     { heading: '✏ <b>Invoice Updated</b>',         from: ['account'], to: ['admin'] },
  paymentRecorded:    { heading: '💰 <b>Payment Recorded</b>',       from: ['admin', 'account'], to: ['admin', 'account'] },
  stockReserved:      { heading: '📌 <b>Stock Reserved</b>',         from: [...STOCK_EDITORS, 'salesman'], to: ['account', 'admin'] },
  costReviewRequest:  { heading: '💰 <b>Cost Review Request</b>',    from: ['salesman'], to: ['admin', 'management'] },
  dateAdjNew:         { heading: '📅 <b>New Date Adj Request</b>',   from: ['salesman'], to: ['management'] },
  dateAdjUpdated:     { heading: '📅 <b>Date Adj Request Updated</b>', from: ['salesman'], to: ['management'] },
  comment:            { heading: '💬 <b>New Comment</b>',            from: STAFF_ROLES, to: ['management', 'admin', 'account'] },
  backupReminder:     { heading: '🔔 <b>Monthly Backup Reminder</b>', from: ['management'], to: ['management'], includeSender: true },
  // Written by whoever opens Stock first after the hold date, often the salesman themselves
  reservationExpired:   { heading: '⌛ <b>Stock Reservation Expired</b>',   from: [...STOCK_EDITORS, 'salesman'], toSalesman: true },
  reservationCancelled: { heading: '❌ <b>Stock Reservation Cancelled</b>', from: STOCK_EDITORS, toSalesman: true },
  reservationCollected: { heading: '✅ <b>Reserved Stock Collected</b>',    from: STOCK_EDITORS, toSalesman: true },
};
const TG_CALL_OPTIONS = { region: 'asia-southeast1', memory: '256MiB', timeoutSeconds: 60, maxInstances: 5 };

const tgInvalid = msg => new HttpsError('invalid-argument', msg);
const tgDenied = () => new HttpsError('permission-denied', 'Not allowed.');
const roleOf = u => String((u && u.role) || '').toLowerCase();
const chatIdOf = u => String((u && u.telegramChatId) || '').trim();
const isActiveStaff = u => STAFF_ROLES.includes(roleOf(u));

// Signed in with a real account and a /staff record. Returns { uid, staff, role }.
async function requireStaffRecord(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const { uid, token } = request.auth;
  if (!token.firebase || token.firebase.sign_in_provider === 'anonymous') throw tgDenied();
  const staff = (await getDatabase().ref(`staff/${uid}`).once('value')).val();
  if (!staff) throw tgDenied();
  return { uid, staff, role: roleOf(staff) };
}
async function requireActiveStaff(request) {
  const caller = await requireStaffRecord(request);
  if (!isActiveStaff(caller.staff)) throw tgDenied();
  return caller;
}

// Input is a flat object of strings with known names only, so a chat id cannot be passed in any form.
function requireFields(data, allowed) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw tgInvalid('Missing input.');
  for (const [key, value] of Object.entries(data)) {
    if (!allowed.includes(key)) throw tgInvalid('Unexpected field. Chat ids are not accepted.');
    if (typeof value !== 'string') throw tgInvalid(`${key} must be text.`);
  }
}

// Fixed one-minute window in /telegramThrottle/{key}, which clients cannot read or write.
async function countTelegramCall(key, max = TG_MAX_PER_MINUTE) {
  const now = Date.now();
  let allowed = false;
  // Always returns a value, for the same reason as takeResetSlot.
  const { committed } = await getDatabase().ref(`telegramThrottle/${key}`).transaction(cur => {
    const w = cur && now - cur.windowStart < TG_WINDOW_MS ? cur : { windowStart: now, count: 0 };
    allowed = w.count < max;
    return allowed ? { windowStart: w.windowStart, count: w.count + 1 } : w;
  });
  if (!committed || !allowed) throw new HttpsError('resource-exhausted', 'Too many Telegram messages. Try again in a minute.');
}

// Escapes everything except well-formed <b> and <i> pairs. A stray or repeated tag (typed by a user)
// is shown as text, because Telegram refuses the whole message when tags do not match.
function telegramHtml(text) {
  const parts = text.split(/(<\/?[bi]>)/);
  const open = [];                                  // indexes of tags still waiting for their end tag
  const out = parts.map((part, i) => {
    const m = part.match(/^<(\/?)([bi])>$/);
    if (!m) return esc(part);
    if (!m[1]) {
      if (open.some(j => parts[j] === part)) return esc(part);
      open.push(i);
      return part;
    }
    if (!open.length || parts[open[open.length - 1]] !== `<${m[2]}>`) return esc(part);
    open.pop();
    return part;
  });
  open.forEach(i => { out[i] = esc(parts[i]); });
  return out.join('');
}

// In the emulator only a local stand-in is ever contacted (TELEGRAM_API_BASE), never Telegram itself.
const telegramApiBase = () =>
  process.env.FUNCTIONS_EMULATOR === 'true' ? process.env.TELEGRAM_API_BASE : 'https://api.telegram.org';

// Request URLs contain the token, so nothing from an error is shown or logged before this.
function cleanTelegramError(e) {
  let msg = String((e && e.message) || e);
  if (process.env.TELEGRAM_BOT_TOKEN) msg = msg.split(process.env.TELEGRAM_BOT_TOKEN).join('[token]');
  return msg.replace(/https?:\/\/\S+/g, '[url]').replace(/\d{6,}:[A-Za-z0-9_-]{20,}/g, '[token]')
    .replace(/-?\d{5,}/g, '[number]').slice(0, 200);
}

// Resolves to Telegram's reply, or { ok: false, description }. Never throws.
async function telegramApi(method, body) {
  if (!process.env.TELEGRAM_BOT_TOKEN) return { ok: false, description: 'The bot token is not set on the server.' };
  if (!telegramApiBase()) return { ok: false, description: 'TELEGRAM_API_BASE is not set (emulator).' };
  try {
    const res = await fetch(`${telegramApiBase()}/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(15000),
    });
    const reply = await res.json();
    if (reply && reply.ok === true) return reply;
    return { ok: false, description: cleanTelegramError((reply && reply.description) || `HTTP ${res.status}`) };
  } catch (e) {
    return { ok: false, description: 'Could not reach Telegram: ' + cleanTelegramError(e) };
  }
}

// One message per chat id. Returns { sent, failed, error? } where error is the first refusal.
async function sendToChats(label, chatIds, html) {
  const replies = await Promise.all([...new Set(chatIds)].map(id =>
    telegramApi('sendMessage', { chat_id: id, text: html, parse_mode: 'HTML' })));
  const refused = replies.filter(r => !r.ok);
  const result = { sent: replies.length - refused.length, failed: refused.length };
  console.log(`Telegram ${label}: ${result.sent} sent, ${result.failed} failed`);
  if (refused.length) {
    result.error = refused[0].description;
    console.warn(`Telegram ${label}: ${result.error}`);
  }
  return result;
}

// Someone has just registered: tell Management. The only event a pending person may send, and nobody
// else may. Name and email come from their /staff record, never from the call.
const TG_REGISTRATION = 'new_registration';
async function sendRegistrationAlert(request) {
  const { uid, staff, role } = await requireStaffRecord(request);
  if (role !== 'pending') throw tgDenied();
  requireFields(request.data, ['event']);

  // Once per registration. A pending person cannot change or delete their record, so createdAt is new
  // only when a manager removed them and they registered again.
  const registeredAt = Number(staff.createdAt) || 0;
  let first = false;
  const { committed } = await getDatabase().ref(`telegramThrottle/registration_${uid}`).transaction(cur => {
    first = cur !== registeredAt;
    return registeredAt;
  });
  if (!committed || !first) throw new HttpsError('resource-exhausted', 'Management has already been told.');

  // On one line each, so a name cannot add lines of its own to the message
  const line = s => esc(String(s || '').replace(/\s+/g, ' ').trim());
  const everyone = Object.values((await getDatabase().ref('staff').once('value')).val() || {});
  const { sent, failed } = await sendToChats(`${TG_REGISTRATION} by ${uid}`,
    everyone.filter(u => roleOf(u) === 'management' && chatIdOf(u)).map(chatIdOf),
    `👤 <b>New User Registration</b>\n\nName: ${line(staff.name)}\nEmail: ${line(staff.email)}\nStatus: Pending approval`);
  return { sent, failed };
}

exports.telegramSend = onCall(TG_CALL_OPTIONS, async request => {
  if (request.data && request.data.event === TG_REGISTRATION) return sendRegistrationAlert(request);
  const caller = await requireActiveStaff(request);
  requireFields(request.data, ['event', 'text', 'salesman']);
  const { event, text, salesman } = request.data;
  if (!event || !Object.hasOwn(TG_EVENTS, event)) throw tgInvalid('Unknown event.');
  const rule = TG_EVENTS[event];
  if (!rule.from.includes(caller.role)) throw tgDenied();
  if (!text || !text.startsWith(rule.heading + '\n')) throw tgInvalid('The text does not match the event.');
  if (text.length > TG_MAX_TEXT) throw tgInvalid(`The text is longer than ${TG_MAX_TEXT} characters.`);
  if (rule.toSalesman ? !salesman : salesman !== undefined) throw tgInvalid('salesman is for stock reservation events only.');
  await countTelegramCall(caller.uid);

  const staff = Object.values((await getDatabase().ref('staff').once('value')).val() || {})
    .filter(u => isActiveStaff(u) && chatIdOf(u));
  let chatIds = staff
    .filter(u => rule.toSalesman ? u.salesman === salesman : rule.to.includes(roleOf(u)))
    .map(chatIdOf);
  // By chat id, not uid: the sender may have a second account with the same Telegram
  if (!rule.toSalesman && !rule.includeSender) chatIds = chatIds.filter(id => id !== chatIdOf(caller.staff));
  // The caller's uid makes a misused alert traceable
  const { sent, failed } = await sendToChats(`${event} by ${caller.uid}`, chatIds, telegramHtml(text));
  return { sent, failed };
});

// Anyone may test their own chat id. The other tests are for the people who manage users.
exports.telegramTest = onCall(TG_CALL_OPTIONS, async request => {
  const caller = await requireActiveStaff(request);
  requireFields(request.data, ['target', 'uid']);
  const { target, uid } = request.data;
  const manager = ['management', 'admin'].includes(caller.role);

  if (target === 'management' && uid === undefined) {
    if (!manager) throw tgDenied();
    await countTelegramCall(caller.uid);
    const staff = Object.values((await getDatabase().ref('staff').once('value')).val() || {});
    return sendToChats('test to management',
      staff.filter(u => roleOf(u) === 'management' && chatIdOf(u)).map(chatIdOf),
      `✅ <b>Test Notification</b>\n\nTelegram notifications are working correctly.\n\nSent by: ${esc(caller.staff.name || caller.staff.email)}`);
  }
  if (target === 'user' && uid && uid.length <= 128 && !/[.#$[\]/\x00-\x1f\x7f]/.test(uid)) {
    if (!manager && uid !== caller.uid) throw tgDenied();
    await countTelegramCall(caller.uid);
    const user = (await getDatabase().ref(`staff/${uid}`).once('value')).val();
    if (!chatIdOf(user)) throw new HttpsError('failed-precondition', 'This user has no Telegram Chat ID saved.');
    const result = await sendToChats('test to one user', [chatIdOf(user)],
      `✅ Test from Invoice Tracker for ${esc(user.name || user.email)}. Telegram notifications are working.`);
    if (/chat not found/i.test(result.error || '')) {
      const me = await telegramApi('getMe');        // so the user can be told which bot to start
      if (me.ok && me.result && me.result.username) result.bot = '@' + me.result.username;
    }
    return result;
  }
  throw tgInvalid('Unknown test target.');
});

// Connect Telegram, so nobody has to copy a chat id. The app shows a t.me/<bot>?start=<code> link;
// pressing START sends "/start <code>" to the bot, and the app asks here every 3 seconds whether it
// has arrived. The code is single-use and kept in /telegramConnect/{uid}, closed to clients.
//
// The message is read with getUpdates, which Telegram refuses while the bot has a webhook. This bot
// must not have one (getWebhookInfo shows it, deleteWebhook removes it). If it does, the app asks
// for the chat id to be typed in instead. No offset is sent: nothing is marked as handled.
const TG_CONNECT_MS = 15 * 60 * 1000;         // from opening Profile; the app itself waits 3 minutes after the tap
const TG_CONNECT_MAX_PER_MINUTE = 40;         // counted apart from alerts, so waiting cannot use those up

exports.telegramConnectStart = onCall(TG_CALL_OPTIONS, async request => {
  const { uid } = await requireActiveStaff(request);
  requireFields(request.data || {}, []);
  await countTelegramCall(`connect_${uid}`, TG_CONNECT_MAX_PER_MINUTE);
  if (!process.env.TELEGRAM_BOT_TOKEN) throw new HttpsError('failed-precondition', 'Telegram is not set up on the server.');
  const me = await telegramApi('getMe');
  if (!me.ok || !me.result || !me.result.username) {
    console.warn('Telegram getMe:', me.description || 'no username');
    throw new HttpsError('unavailable', 'Could not reach Telegram.');
  }
  const code = 'iht' + crypto.randomBytes(12).toString('hex');
  await getDatabase().ref(`telegramConnect/${uid}`).set({ code, expiresAt: Date.now() + TG_CONNECT_MS });
  return { code, bot: me.result.username };
});

// status: waiting, connected, expired (get a new code) or blocked (the bot has a webhook)
exports.telegramConnectCheck = onCall(TG_CALL_OPTIONS, async request => {
  const { uid, staff } = await requireActiveStaff(request);
  requireFields(request.data, ['code']);
  const { code } = request.data;
  if (!code) throw tgInvalid('code is required.');
  await countTelegramCall(`connect_${uid}`, TG_CONNECT_MAX_PER_MINUTE);

  const ref = getDatabase().ref(`telegramConnect/${uid}`);
  const pending = (await ref.once('value')).val();
  if (!pending || pending.code !== code || Date.now() > pending.expiresAt) return { status: 'expired' };

  const updates = await telegramApi('getUpdates', { timeout: 0, allowed_updates: ['message'] });
  if (!updates.ok) {
    console.warn('Telegram getUpdates:', updates.description);
    // Any other refusal passes, such as two people connecting at the same moment
    return { status: /webhook/i.test(updates.description) ? 'blocked' : 'waiting' };
  }
  const hit = (Array.isArray(updates.result) ? updates.result : []).map(u => u && u.message).reverse()
    .find(m => m && m.chat && m.chat.type === 'private' && typeof m.text === 'string' && m.text.trim() === `/start ${code}`);
  if (!hit) return { status: 'waiting' };

  // Use the code up first, so two checks at once connect and confirm only once
  let mine = false;
  const { committed } = await ref.transaction(cur => {
    mine = !!cur && cur.code === code;
    return mine ? null : cur;
  });
  if (!committed || !mine) return { status: 'expired' };

  const chatId = String(hit.chat.id);
  await getDatabase().ref(`staff/${uid}/telegramChatId`).set(chatId);
  await sendToChats('connected', [chatId],
    `✅ <b>Telegram connected</b>\n\nHi ${esc(staff.name || '')}, you will now receive Invoice Tracker notifications here.`);
  return { status: 'connected', chatId };
});
