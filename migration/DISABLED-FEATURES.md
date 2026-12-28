# Temporarily disabled features

These needed `telegramBotToken`, `claudeApiKey` or `googleApiKey` from `appSettings`, which
every signed-in browser could read. The apps no longer read, write or store those keys, and the
rules deny them to everyone. Each feature shows *"Temporarily disabled until moved to a
server-side Cloud Function"* and has a `// TODO:` in the code.

## Invoice Tracker

| Feature | What to use meanwhile |
|---|---|
| Telegram messages (new invoice, payment, comment, requests, stock, overdue summary, backup reminder) | The in-app 🔔 Notification Centre still gets all of them |
| Connect Telegram, and the Test buttons in Users | Management/admin can still type their own chat ID in ⚙ Profile |
| Scan Invoice — Auto Fill | Type the invoice in |
| Rescan Invoice Image for Notes | Type the notes in |
| Cost import from PDF | Import Excel or CSV, or type the lines in |
| Google Places in 🔍 Find and the map search | OpenStreetMap search still works; or paste coordinates from Google Maps |
| AI city lookup in 🔍 Find | Map pin, or enter km |
| AI route estimate for stops without a location | Set a pin 📍 for an exact route, or enter km |
| Bot token, Claude key and Google key boxes in Users | None: keys belong in Functions secrets |

## Salesman Claim

| Feature | What to use meanwhile |
|---|---|
| Read the odometer from a photo | Type the reading in |
| Scan parking / F&E / other receipts | Enter manually |
| Scan Touch 'n Go statement | Type the toll charge in per trip |

## Changed by the new rules, not by the keys

| Feature | Now |
|---|---|
| "Request to change" device in ⚙ Profile | Staff ask Management, who unlinks the device in Users. The rules let people write only `activeSession`, `lastNotifRead`, `linkedDesktop` and `linkedMobile` on their own record. |
| Entering your own Telegram chat ID | Management/admin only, for the same reason |
| Register / request access | Removed. An administrator creates accounts. |

## Still working

- `monthlyOverdueEmail` and `scheduledBackup` Cloud Functions.
- The daily Telegram reminder, now the `dailyTelegramReminder` Cloud Function. Its bot token is
  `TELEGRAM_BOT_TOKEN` in `functions/.env`.

## Bringing them back

Put the keys in Functions secrets (`defineSecret`), never in `appSettings`. Suggested functions:
`sendTelegram`, `readInvoice`, `readCostPdf`, `lookupPlace`, `readReceipt`. The Salesman Claim
prompts and review screens are still in its `index.html`; the Invoice Tracker prompts are in git
history, in the commit before this change (`24795f7`).
