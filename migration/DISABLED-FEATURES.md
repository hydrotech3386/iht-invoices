# Temporarily disabled features

These needed `telegramBotToken`, `claudeApiKey` or `googleApiKey` from `appSettings`, which
every signed-in browser could read. The apps no longer read, write or store those keys, and the
rules deny them to everyone.

In the Invoice Tracker everything is back, through Cloud Functions: see [Restored](#restored). In the
Salesman Claim app the features below still show *"Temporarily disabled until moved to a server-side
Cloud Function"* and have a `// TODO:` in the code.

## Salesman Claim

| Feature | What to use meanwhile |
|---|---|
| Read the odometer from a photo | Type the reading in |
| Scan parking / F&E / other receipts | Enter manually |
| Scan Touch 'n Go statement | Type the toll charge in per trip |

## Restored

The functions check the sign-in and role on every call and read their keys from `functions/.env`:
`ANTHROPIC_API_KEY`, `GOOGLE_MAPS_API_KEY` and `TELEGRAM_BOT_TOKEN`. No key reaches the browser.

| Invoice Tracker feature | Now |
|---|---|
| Scan Invoice — Auto Fill, and Rescan Invoice Image for Notes | `scanInvoice` (Account). Takes PDFs as well as photos. |
| Cost import from PDF | `scanCostPdf` (Management, Admin) |
| Google Places in 🔍 Find and the map search | `routeLookup`, mode `places` (Management, Admin) |
| AI city lookup in 🔍 Find | `routeLookup`, mode `aiCity` |
| AI route estimate for stops without a location | `routeLookup`, mode `aiRoute` |
| Telegram alerts (new or updated invoice, payment, comment, requests, stock reservations, backup reminder) | `telegramSend` |
| Telegram alert to Management for a new registration | `telegramSend`, event `new_registration`. Only the pending person can send it, once per registration. |
| Both Telegram Test buttons in Users | `telegramTest` |
| Connect Telegram in ⚙ Profile | `telegramConnectStart`, `telegramConnectCheck`. Needs a bot without a webhook. Everyone can also type in, change or clear their own chat ID there. |
| "Request to change" device in ⚙ Profile | Stored in `/deviceRequests/{uid}`. Staff can write only their own request; Management/Admin approve or reject it in Users. |
| Register / request access | Creates a login and a `/staff` record that the rules accept only as `pending`. It gives no access until Management/Admin activate it in Users. |

`monthlyOverdueEmail` and `scheduledBackup` were never off.

## Removed for good

- The bot token, Claude key and Google key boxes in Users: keys belong on the server.
- The Telegram message with the salesman overdue summary: it is in-app only.
- The daily Telegram payment reminder. The monthly overdue email (`monthlyOverdueEmail`) covers
  outstanding payments.

## Bringing the rest back

Keep the keys on the server, never in `appSettings`. Suggested function: `readReceipt`. The Salesman Claim
prompts and review screens are still in its `index.html`.
