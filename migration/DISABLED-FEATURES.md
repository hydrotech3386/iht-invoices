# Temporarily disabled features

These needed `telegramBotToken`, `claudeApiKey` or `googleApiKey` from `appSettings`, which
every signed-in browser could read. The apps no longer read, write or store those keys, and the
rules deny them to everyone. Each feature shows *"Temporarily disabled until moved to a
server-side Cloud Function"* and has a `// TODO:` in the code.

In the Invoice Tracker only Telegram is still off. The rest is back: see [Restored](#restored).

## Invoice Tracker

| Feature | What to use meanwhile |
|---|---|
| Telegram messages (new invoice, payment, comment, requests, stock, overdue summary, backup reminder) | The in-app 🔔 Notification Centre still gets all of them |
| Connect Telegram, and the Test buttons in Users | Management/admin can still type their own chat ID in ⚙ Profile |
| Bot token, Claude key and Google key boxes in Users | Removed for good: keys belong on the server, in `functions/.env` |

## Salesman Claim

| Feature | What to use meanwhile |
|---|---|
| Read the odometer from a photo | Type the reading in |
| Scan parking / F&E / other receipts | Enter manually |
| Scan Touch 'n Go statement | Type the toll charge in per trip |

## Changed by the new rules, not by the keys

| Feature | Now |
|---|---|
| Entering your own Telegram chat ID | Management/admin only. The rules let people write only `activeSession`, `lastNotifRead`, `linkedDesktop` and `linkedMobile` on their own record. |

## Restored

The three Cloud Functions are in `functions/ai.js`. They check the sign-in and role on every call and
read `ANTHROPIC_API_KEY` and `GOOGLE_MAPS_API_KEY` from `functions/.env`. No key reaches the browser.

| Invoice Tracker feature | Now |
|---|---|
| Scan Invoice — Auto Fill, and Rescan Invoice Image for Notes | `scanInvoice` (Account). Takes PDFs as well as photos. |
| Cost import from PDF | `scanCostPdf` (Management, Admin) |
| Google Places in 🔍 Find and the map search | `routeLookup`, mode `places` (Management, Admin) |
| AI city lookup in 🔍 Find | `routeLookup`, mode `aiCity` |
| AI route estimate for stops without a location | `routeLookup`, mode `aiRoute` |
| "Request to change" device in ⚙ Profile | Stored in `/deviceRequests/{uid}`. Staff can write only their own request; Management/Admin approve or reject it in Users. |
| Register / request access | Creates a login and a `/staff` record that the rules accept only as `pending`. It gives no access until Management/Admin activate it in Users. |

## Still working

- `monthlyOverdueEmail` and `scheduledBackup` Cloud Functions.

The daily Telegram payment reminder is retired and removed. The monthly overdue email
(`monthlyOverdueEmail`) covers outstanding payments.

## Bringing the rest back

Keep the keys on the server, never in `appSettings`. Suggested functions: `sendTelegram`,
`readReceipt`. The Salesman Claim prompts and review screens are still in its `index.html`.
