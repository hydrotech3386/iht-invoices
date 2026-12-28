# IHT Invoice Tracker

Single-page app (`index.html`) on GitHub Pages, backed by the `iht-invoices` Firebase project.
The [Salesman Claim app](https://github.com/hydrotech3386/iht-salesman-claim) uses the same
project, accounts and rules.

**This repo is public.** Never commit customer data, staff details, exports, keys or passwords.

## Signing in

Firebase Email/Password. After sign-in the app reads `/staff/{auth.uid}`; the role there
decides what the person can do, and `database.rules.json` enforces it.

| Role | Access |
|---|---|
| `management`, `admin` | Everything, including `/staff` and reading all salesman claims |
| `account` | Invoices, payments, stock, shared settings |
| `salesman` | Shown own invoices, own claims, stock reservations |
| `staff` | Views invoices and can comment; own claims |
| `pending`, `suspended` | Refused |

There is no self-registration. An administrator creates accounts with the
[migration script](migration/README.md) or in the Firebase Console (add the user under
Authentication, then add `/staff/{uid}` with `name`, `email`, `role`, and `salesman` for salesmen).
Staff set their own password with **Forgot password?**.

`reset.html` is the page for the emailed reset link. It does not contact Firebase until **Continue**
is tapped, so email link scanners cannot use up the code. **Forgot password?** calls the
`sendPasswordReset` function, which emails a link straight to that page using the SMTP settings in
`functions/.env`. It always gives the same answer, whether or not the account exists. Limits: one email
per minute and five per hour per address, 60 per hour in total (`/resetThrottle`).

A sign-in lasts until the browser tab is closed.

**Known limit:** all invoices are one database node that every active staff member can read and
write (comments are saved into it). The "own invoices only" view for salesmen is a display
filter, not a security rule, until that node is split per invoice.

## Daily Telegram reminder

The `dailyTelegramReminder` Cloud Function runs at 9:00 AM Malaysia time. It messages the salesman of
each unpaid invoice that is 30 or more days old, and again every 15 days. The chat ID comes from the
`/staff` record with the same `salesman` name; the bot token is `TELEGRAM_BOT_TOKEN` in `functions/.env`.

To see the messages without sending anything, run the script on a JSON file with `invoices`, `staff`
and `invoiceNotifications`, such as a nightly backup kept **outside this repo**:

```sh
cd functions
node scripts/telegram-reminder-dry-run.js test/fixtures/telegram-reminder.json --now 2026-06-30T01:00:00Z
```

With `TELEGRAM_REMINDER_DRY_RUN=true` in `functions/.env`, the deployed function only logs the invoice
numbers it would send.

## Temporarily disabled features

Features that needed an API key or bot token in the browser are off until they move to Cloud
Functions: see [migration/DISABLED-FEATURES.md](migration/DISABLED-FEATURES.md).

## Local testing

Needs Node 20+, the Firebase CLI and Java 21. Everything runs on the local emulators under the
`demo-iht-invoices` project; nothing contacts the live one.

```sh
cd functions && npm ci && cd ../migration && npm install && cd ../tests && npm install
npm test                       # rules + migration script + reset email
cd ../functions && npm test    # Telegram reminder; needs no emulators
```

To open the app against the emulators:

```sh
export RESET_MAIL_CAPTURE=/tmp/reset-mail.jsonl SMTP_HOST=smtp.invalid SMTP_USER=noreply@example.com SMTP_PASS=x
export DATABASE_URL=https://demo-iht-invoices-default-rtdb.firebaseio.com
firebase emulators:start --project demo-iht-invoices --only auth,database,functions
python3 -m http.server 8000    # then open http://localhost:8000/?emulator=1
```

In the emulator reset emails are never sent: each one is added to the `RESET_MAIL_CAPTURE` file. To
follow its link locally, open `reset.html` on your own server with the same parameters plus `&emulator=1`.

`?emulator=1` works only on `localhost` / `127.0.0.1`. Other ports: `&authPort=…&dbPort=…`.

## Deploying

- **App:** GitHub Pages serves `main`.
- **Rules:** `firebase deploy --only database`. Do this only at the step given in
  [migration/README.md](migration/README.md); too early and everyone is locked out.
- **Functions:** `firebase deploy --only functions`. `sendPasswordReset` must be live **before** the app
  that calls it, or **Forgot password?** shows an error. On its own:
  `firebase deploy --only functions:sendPasswordReset`.

A plain `firebase deploy` now publishes the rules as well. Always use `--only`.
