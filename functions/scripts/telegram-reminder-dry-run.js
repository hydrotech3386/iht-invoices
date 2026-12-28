'use strict';
// Prints the Telegram reminders that would be sent for a JSON file shaped like the database:
//   { invoices: { invoices: {...} }, staff: {...}, invoiceNotifications: {...} }
// Only reads that file: no Firebase, no network, no bot token. Chat ids are not printed.
//
//   node scripts/telegram-reminder-dry-run.js <file.json> [--now 2026-06-30T01:00:00Z]
//
// Keep real exports outside this repo. It is public.
process.env.TZ = 'UTC';   // count days as Cloud Functions does

const fs = require('node:fs');
const { parseArgs } = require('node:util');
const { planReminders } = require('../telegramReminder');

function main() {
  const { values, positionals } = parseArgs({ options: { now: { type: 'string' } }, allowPositionals: true });
  if (positionals.length !== 1) throw new Error('Usage: telegram-reminder-dry-run.js <file.json> [--now <ISO time>]');
  const now = values.now ? Date.parse(values.now) : Date.now();
  if (Number.isNaN(now)) throw new Error(`Not a valid time: ${values.now}`);

  const data = JSON.parse(fs.readFileSync(positionals[0], 'utf8'));
  if (!data || !data.invoices || !data.invoices.invoices) throw new Error('The file has no invoices.invoices.');

  const plan = planReminders(data.invoices.invoices, data.staff, data.invoiceNotifications, now);
  for (const r of plan.reminders) {
    console.log(`--- To ${r.notificationRecord.salesman} (invoice id ${r.invoiceId})\n${r.text}\n`);
  }
  for (const s of plan.conflicts) console.log(`! More than one chat ID for salesman "${s}"; the last one by uid is used.`);
  console.log(`DRY RUN at ${new Date(now).toISOString()}: ${plan.reminders.length} reminder(s), ` +
    `${plan.skippedNoChatId} invoice(s) skipped (no chat ID). Nothing sent or saved.`);
}

try { main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
