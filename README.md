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

## Telegram alerts

The app calls the `telegramSend` function with an event name and the message text. The function checks
that the caller's role may trigger that event, looks up the recipients' `telegramChatId` in `/staff`,
and sends with the bot token from `functions/.env`. The app never gets the token or anyone else's chat id,
and cannot choose a chat to send to. `telegramTest` is behind the Test buttons. Limit: 30 calls a minute per person
(`/telegramThrottle`). To add an alert, add its event to `TG_EVENTS` in `functions/index.js` first.

Staff link their own Telegram in ⚙ Profile, with **Connect Telegram** or by typing the chat id. Connect uses
`telegramConnectStart` and `telegramConnectCheck`: a one-time code (`/telegramConnect`) that the person sends to
the bot by pressing START. It reads `getUpdates`, so the bot must not have a webhook.

## Temporarily disabled features

Features that needed the Claude or Google API key in the browser are off until they move to Cloud
Functions: see [migration/DISABLED-FEATURES.md](migration/DISABLED-FEATURES.md).

## Local testing

Needs Node 20+, the Firebase CLI and Java 21. Everything runs on the local emulators under the
`demo-iht-invoices` project; nothing contacts the live one.

```sh
cd functions && npm ci && cd ../migration && npm install && cd ../tests && npm install
npm test                       # rules + migration script + reset email + Telegram
```

To open the app against the emulators:

```sh
export RESET_MAIL_CAPTURE=/tmp/reset-mail.jsonl SMTP_HOST=smtp.invalid SMTP_USER=noreply@example.com SMTP_PASS=x
export DATABASE_URL=https://demo-iht-invoices-default-rtdb.firebaseio.com
firebase emulators:start --project demo-iht-invoices --only auth,database,functions
python3 -m http.server 8000    # then open http://localhost:8000/?emulator=1
```

Telegram is never contacted from the emulator: messages go to `TELEGRAM_API_BASE` (a local stand-in,
with any `TELEGRAM_BOT_TOKEN`), or nowhere if it is not set.

In the emulator reset emails are never sent: each one is added to the `RESET_MAIL_CAPTURE` file. To
follow its link locally, open `reset.html` on your own server with the same parameters plus `&emulator=1`.

`?emulator=1` works only on `localhost` / `127.0.0.1`. Other ports: `&authPort=…&dbPort=…`.

## Deploying

- **App:** GitHub Pages serves `main`.
- **Rules:** `firebase deploy --only database`. Do this only at the step given in
  [migration/README.md](migration/README.md); too early and everyone is locked out.
- **Functions:** `firebase deploy --only functions`. `sendPasswordReset` must be live **before** the app
  that calls it, or **Forgot password?** shows an error. On its own:
  `firebase deploy --only functions:sendPasswordReset`. Telegram alerts need `TELEGRAM_BOT_TOKEN` in
  `functions/.env` when deploying.

A plain `firebase deploy` now publishes the rules as well. Always use `--only`.
