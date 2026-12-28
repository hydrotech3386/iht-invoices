# Moving to Firebase Email/Password

`migrate.js` creates a Firebase Auth user and a `/staff/{uid}` record for each person in a CSV,
and copies their `salesmanClaims` to the new uid. It only reads the old `invoiceUsers` and
`salesmanClaims/{legacyId}` nodes, so rolling back is safe.

Without `--apply` it changes nothing: no database writes, no Auth users, no files.

## Before you start

- Node 20+, then `npm install` in this folder.
- A service account key (Firebase Console → Project settings → Service accounts), saved
  **outside this repo**. Delete it when finished.
- `staff.csv` in this folder, same columns as [staff-example.csv](staff-example.csv). It is
  git-ignored.

| Column | |
|---|---|
| `name`, `email` | Required. The email must be a real mailbox: the password reset goes there. |
| `role` | `management`, `admin`, `account`, `salesman` or `staff` |
| `salesman` | Required for salesmen. Must match the agent name on the invoices exactly. |
| `legacyId` | The person's key under `invoiceUsers`. Empty for someone new. |
| `telegramChatId` | Optional. Empty keeps the old one. |

Leave out anyone who should not have access. The dry run lists every old account that is not in
the CSV.

## Run order

Pick a quiet time. Claims entered in the old app after step 3 are not in the copy, so do steps
3–6 in one sitting, and first ask salesmen to open the claim app with signal so that entries
saved only on their phones are uploaded.

1. **Enable Email/Password** in Firebase Console → Authentication → Sign-in method. Leave
   Anonymous on for now.
2. **Dry run**, and read every line starting with `!`:

   ```sh
   export GOOGLE_APPLICATION_CREDENTIALS=/safe/place/service-account.json
   DB=https://iht-invoices-default-rtdb.asia-southeast1.firebasedatabase.app
   node migrate.js --csv staff.csv --database-url $DB
   ```
3. **Apply.** This writes the backup first, then the mapping file you need for a rollback. Keep both.

   ```sh
   node migrate.js --csv staff.csv --database-url $DB --apply
   ```
4. **Deploy the reset email:** `firebase deploy --only functions:sendPasswordReset`. Then
   **publish both apps** (merge the `auth/email-password-migration` branches). Ask staff to
   hard-refresh, choose **Forgot password?**, and set a new password. New accounts get a random
   password that nobody knows.
5. **Test** sign-in as management, account and salesman, in both apps.
6. **Publish the rules** from the repo root: `firebase deploy --only database`. From here
   the old app versions stop working and the three API keys are out of reach.
7. **Deploy the functions:** `firebase deploy --only functions`. The monthly email now reads `/staff`.
8. **Clean up:**
   - Disable Anonymous sign-in and delete the anonymous users.
   - Rotate the Telegram, Claude and Google keys and delete the three from `appSettings`. Treat
     the old ones as leaked.
   - The daily Telegram reminder now runs as the `dailyTelegramReminder` Cloud Function and reads
     chat IDs from `staff`. Once it is live, delete the `FIREBASE_DB_SECRET` GitHub secret and
     retire that database secret.
   - After a few weeks without problems, delete `invoiceUsers` and the old `salesmanClaims` keys.

## Rolling back

```sh
node migrate.js --rollback mappings/mapping-<timestamp>.json --database-url $DB          # dry run
node migrate.js --rollback mappings/mapping-<timestamp>.json --database-url $DB --apply
```

This deletes the `/staff` records, claim copies and Auth users that this run created. Auth users
that existed before are kept. It takes another backup first, because claims edited since the
migration exist only under the new uids; the dry run names whose. Put the old rules and the old
app versions back **before** the rollback, or nobody can sign in.

## Options

| Option | |
|---|---|
| `--csv <file>` | Migrate the people in this file |
| `--rollback <mapping.json>` | Undo one migration run |
| `--apply` | Really write. `--dry-run` is the default. |
| `--backup <file>` | Default `./backups/rtdb-pre-migration-<timestamp>.json` |
| `--mapping <file>` | Default `./mappings/mapping-<timestamp>.json` |
| `--database-url <url>` | Required for the live project |
| `--project <id>` | Only if the credentials do not name the project |

- Backups and mappings are created with mode `0600` and are git-ignored. The backup is the **whole**
  database, including old password hashes and API keys. Store it encrypted, off GitHub.
- Running it twice is safe: existing `/staff` records and claims are left alone. To take a fresh
  copy of the claims, roll back and apply again.
- If a run stops part-way, the mapping covers what was done. The script prints the rollback command.

## Trying it on the emulators

With `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099` and `FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9000`
set, the script uses the emulators and needs no credentials. It refuses to run with only one set.
`npm test` in `../tests` covers dry run, apply and rollback.
