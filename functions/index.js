const { onSchedule } = require('firebase-functions/v2/scheduler');
const { initializeApp } = require('firebase-admin/app');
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
    const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, MAIL_FROM_NAME, DRY_RUN_TO, EMAIL_EXCLUDE, CC_EXCLUDE } = process.env;
    if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
      console.error('SMTP settings missing in functions/.env — no emails sent.');
      return;
    }
    const db = getDatabase();
    const [invSnap, usersSnap] = await Promise.all([
      db.ref('invoices').once('value'),
      db.ref('invoiceUsers').once('value'),
    ]);
    const invState = invSnap.val() || {};
    const invoices = Object.values(invState.invoices || {});
    const users = Object.values(usersSnap.val() || {});

    // Salesman name -> login email(s); CC = everyone in CC_ROLES
    const smEmails = {};
    const cc = new Set();
    users.forEach(u => {
      const role = String(u.role || '').toLowerCase();
      const email = String(u.email || u.username || '').trim();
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

    const transporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: Number(SMTP_PORT) || 465,
      secure: String(SMTP_SECURE || (Number(SMTP_PORT) === 465 ? 'true' : 'false')).toLowerCase() === 'true',
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    });
    const from = `"${MAIL_FROM_NAME || 'Hydrotech Invoice Tracker'}" <${SMTP_USER}>`;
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
