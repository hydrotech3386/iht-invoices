'use strict';
// Daily Telegram reminder for unpaid invoices 30+ days old, repeated every 15 days.
// State is kept in /invoiceNotifications/{invoice id}.
//
// The selection rules and the message text are the same as in the GitHub Actions script this
// replaced; test/telegramReminder.test.js compares the two.
// Never log chat ids or the bot token (Telegram URLs contain the token).

const NOTIFY_AFTER_DAYS = 30;
const RESEND_INTERVAL_DAYS = 15;
const DAY_MS = 86400000;
const SEND_TIMEOUT_MS = 30000;

function amountPaid(inv) {
  const pays = Array.isArray(inv.payments) ? inv.payments : Object.values(inv.payments || {});
  return pays.reduce((s, p) => s + (p.amount || 0), 0);
}
const totalPayable = inv => (inv.amount || 0) + (inv.sst || 0);
const fmtRM = n => 'RM ' + Number(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
// Midnight in the runtime's timezone, which is UTC on Cloud Functions.
const daysSince = (dateStr, now) => Math.floor((now - new Date(dateStr + 'T00:00:00').getTime()) / DAY_MS);

// Salesman name -> chat id, from /staff records that have both. If two records share a salesman
// name, the one with the last uid in sort order is used; `conflicts` lists the names whose ids differ.
function buildChatIdMap(staff) {
  const chatIds = {};
  const conflicts = new Set();
  for (const uid of Object.keys(staff || {}).sort()) {
    const u = staff[uid];
    if (!u || !u.salesman || !u.telegramChatId) continue;
    const chatId = String(u.telegramChatId);
    if (chatIds[u.salesman] && chatIds[u.salesman] !== chatId) conflicts.add(u.salesman);
    chatIds[u.salesman] = chatId;
  }
  return { chatIds, conflicts: [...conflicts] };
}

function buildMessage({ inv, total, paid, days, count }) {
  return `⚠️ <b>Invoice Payment Reminder</b>\n\n` +
    `Invoice No: <b>${inv.invoiceNo || '—'}</b>\n` +
    `Customer: ${inv.customer || '—'}\n` +
    `Amount: ${fmtRM(total)}\n` +
    (paid > 0
      ? `Balance Due: <b>${fmtRM(Math.max(0, total - paid))}</b>\n`
      : `Status: <b>Unpaid</b>\n`) +
    `Days Outstanding: <b>${days} days</b>\n\n` +
    `Please follow up with the customer for payment.\n` +
    `<i>Reminder #${count}</i>`;
}

// Decides what to send at `now` (ms). `invoices` is the list inside the /invoices node, as an array
// or object; `staff` and `notifications` are the whole nodes. No side effects.
function planReminders(invoices, staff, notifications, now) {
  const { chatIds, conflicts } = buildChatIdMap(staff);
  const notifs = notifications || {};
  const reminders = [];
  let skippedNoChatId = 0;

  for (const inv of Object.values(invoices || {})) {
    if (!inv || !inv.id || !inv.invoiceDate || !inv.salesman) continue;

    const chatId = chatIds[inv.salesman];
    if (!chatId) { skippedNoChatId++; continue; }

    const paid = amountPaid(inv);
    const total = totalPayable(inv);
    if (total > 0 && paid >= total) continue;

    const days = daysSince(inv.invoiceDate, now);
    if (days < NOTIFY_AFTER_DAYS) continue;

    const previous = notifs[inv.id];
    const lastNotified = previous ? previous.lastNotifiedAt : null;
    if (lastNotified && now - lastNotified < RESEND_INTERVAL_DAYS * DAY_MS) continue;

    const count = previous ? (previous.count || 0) + 1 : 1;
    reminders.push({
      chatId,
      invoiceId: inv.id,
      days,
      text: buildMessage({ inv, total, paid, days, count }),
      notificationRecord: {
        lastNotifiedAt: now,
        count,
        invoiceNo: inv.invoiceNo || '',
        salesman: inv.salesman,
      },
    });
  }
  return { reminders, skippedNoChatId, conflicts, hasChatIds: Object.keys(chatIds).length > 0 };
}

const scrubToken = (text, token) => {
  const s = String(text);
  return token ? s.split(token).join('[token]') : s;
};

async function sendTelegram(token, chatId, text, fetchImpl) {
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  return res.json();
}

// Dry run unless the flag is empty or clearly off, so that a typo never sends messages.
const isDryRun = value => !/^(|false|0|no|off)$/i.test(String(value || '').trim());

// Reads the database, sends the reminders and records each one that Telegram accepted.
async function runReminders({ db, token, dryRun = false, now = Date.now(), fetchImpl = fetch, log = console }) {
  if (!token) {
    log.warn('TELEGRAM_BOT_TOKEN is not set in functions/.env — no Telegram reminders sent.');
    if (!dryRun) return;
  }

  const [invoiceNode, staff, notifications] = await Promise.all(
    ['invoices', 'staff', 'invoiceNotifications'].map(async p => (await db.ref(p).once('value')).val()));
  const plan = planReminders((invoiceNode && invoiceNode.invoices) || {}, staff, notifications, now);

  for (const salesman of plan.conflicts) {
    log.warn(`More than one staff record for salesman "${salesman}" with different Telegram chat IDs — using the last one by uid.`);
  }
  if (!plan.hasChatIds) {
    log.log('No Telegram chat IDs configured for any salesman. Nothing to send.');
    return;
  }
  if (dryRun) {
    for (const { notificationRecord: r, days } of plan.reminders) {
      log.log(`[DRY RUN] Would send reminder #${r.count} — ${r.invoiceNo} (${days}d outstanding)`);
    }
    log.log(`[DRY RUN] Done. Would send: ${plan.reminders.length} reminder(s). Skipped (no chat ID): ${plan.skippedNoChatId}. Nothing sent or saved.`);
    return;
  }

  let sent = 0;
  for (const { chatId, invoiceId, days, text, notificationRecord: r } of plan.reminders) {
    let accepted = false;
    try {
      const result = await sendTelegram(token, chatId, text, fetchImpl);
      if (!result || !result.ok) {
        log.error(`✗ Telegram error for ${r.invoiceNo}: ${scrubToken(result && result.description, token)}`);
        continue;
      }
      accepted = true;
      sent++;
      await db.ref(`invoiceNotifications/${invoiceId}`).set(r);
      log.log(`✓ Sent reminder #${r.count} to ${r.salesman} — ${r.invoiceNo} (${days}d outstanding)`);
    } catch (e) {
      log.error(`✗ ${accepted ? 'Sent, but could not save the reminder' : 'Error notifying'} for ${r.invoiceNo}: ${scrubToken(e && e.message, token)}`);
    }
  }
  log.log(`Done. Sent: ${sent} reminder(s). Skipped (no chat ID): ${plan.skippedNoChatId}`);
}

module.exports = { buildChatIdMap, planReminders, runReminders, isDryRun };
