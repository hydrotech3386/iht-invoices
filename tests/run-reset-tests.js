'use strict';
// Runs reset-email.test.js with the auth, database and functions emulators, and keeps everything
// they print in a file so the test can check that no reset code was logged.
// The SMTP values are fake. In the emulator the function writes mails to a file and never connects.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
if (!fs.existsSync(path.join(root, 'functions', 'node_modules'))) {
  console.error('Run "npm ci" in functions/ first.');
  process.exit(1);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iht-reset-test-'));
const log = path.join(dir, 'emulators.txt');
fs.writeFileSync(log, '');

const child = spawn('firebase', ['emulators:exec', '--project', 'demo-iht-invoices',
  '--only', 'auth,database,functions', 'node --test tests/reset-email.test.js'], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    ...process.env,
    RESET_MAIL_CAPTURE: path.join(dir, 'mails.jsonl'), EMULATOR_LOG: log,
    // For demo projects the functions emulator otherwise uses another database than the rules and tests.
    DATABASE_URL: 'https://demo-iht-invoices-default-rtdb.firebaseio.com',
    SMTP_HOST: 'smtp.invalid', SMTP_PORT: '465', SMTP_SECURE: 'true',
    SMTP_USER: 'noreply@example.com', SMTP_PASS: 'not-a-real-password', MAIL_FROM_NAME: 'Test Sender',
    // Must have no effect on reset emails.
    DRY_RUN_TO: 'dryrun@example.com', EMAIL_EXCLUDE: 'person@example.com', CC_EXCLUDE: 'person@example.com',
  },
});
for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
  from.on('data', d => { fs.appendFileSync(log, d); to.write(d); });
}
child.on('error', e => { console.error(e.message); process.exitCode = 1; });
child.on('close', code => {
  fs.rmSync(dir, { recursive: true, force: true });
  process.exitCode = code === null ? 1 : code;
});
