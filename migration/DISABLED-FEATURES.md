# Temporarily disabled features

These needed `telegramBotToken`, `claudeApiKey` or `googleApiKey` from `appSettings`, which
every signed-in browser could read. The apps no longer read, write or store those keys, and the
rules deny them to everyone. Telegram is back, sent by a Cloud Function (see below). Each feature
still listed here shows *"Temporarily disabled until moved to a
server-side Cloud Function"* and has a `// TODO:` in the code.

## Invoice Tracker

| Feature | What to use meanwhile |
|---|---|
| Scan Invoice — Auto Fill | Type the invoice in |
| Rescan Invoice Image for Notes | Type the notes in |
| Cost import from PDF | Import Excel or CSV, or type the lines in |
| Google Places in 🔍 Find and the map search | OpenStreetMap search still works; or paste coordinates from Google Maps |
| AI city lookup in 🔍 Find | Map pin, or enter km |
| AI route estimate for stops without a location | Set a pin 📍 for an exact route, or enter km |
| Claude key and Google key boxes in Users | None: keys belong on the server |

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
- Telegram alerts (new or updated invoice, payment, comment, requests, stock reservations, backup
  reminder) and both Test buttons in Users. The `telegramSend` and `telegramTest` functions send them;
  the bot token is only in `functions/.env`.

Telegram features that stay removed:

- The salesman overdue summary is in-app only.
- "Connect Telegram" and the bot token box are gone. Management/admin type their own chat ID in
  ⚙ Profile; for anyone else an administrator sets `telegramChatId` on their `/staff` record.

The daily Telegram payment reminder is retired and removed. The monthly overdue email
(`monthlyOverdueEmail`) covers outstanding payments.

## Bringing them back

Keep the keys on the server, never in `appSettings`. Suggested functions: `readInvoice`, `readCostPdf`, `lookupPlace`, `readReceipt`. The Salesman Claim
prompts and review screens are still in its `index.html`; the Invoice Tracker prompts are in git
history, in the commit before this change (`24795f7`).
