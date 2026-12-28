'use strict';
// Runs reset-email.test.js and telegram.test.js with the auth, database and functions emulators, and
// keeps everything they print in a file so the tests can check that no secret was logged.
// The SMTP values and bot token are fake. In the emulator the functions write mails to a file, and
// talk to the Telegram stand-in that telegram.test.js runs at TELEGRAM_API_BASE.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const root = path.join(__dirname, '..');
if (!fs.existsSync(path.join(root, 'functions', 'node_modules'))) {
  console.error('Run "npm ci" in functions/ first.');
  process.exit(1);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iht-function-test-'));
const log = path.join(dir, 'emulators.txt');
fs.writeFileSync(log, '');

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

async function main() {
  const child = spawn('firebase', ['emulators:exec', '--project', 'demo-iht-invoices',
    '--only', 'auth,database,functions', 'node --test --test-concurrency=1 tests/reset-email.test.js tests/telegram.test.js'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      RESET_MAIL_CAPTURE: path.join(dir, 'mails.jsonl'), EMULATOR_LOG: log,
      // For demo projects the functions emulator otherwise uses another database than the rules and tests.
      DATABASE_URL: 'https://demo-iht-invoices-default-rtdb.firebaseio.com',
      SMTP_HOST: 'smtp.invalid', SMTP_PORT: '465', SMTP_SECURE: 'true',
      SMTP_USER: 'noreply@example.com', SMTP_PASS: 'not-a-real-password', MAIL_FROM_NAME: 'Test Sender',
      TELEGRAM_BOT_TOKEN: '1234567890:synthetic-token-for-tests-only-0000', TELEGRAM_API_BASE: `http://127.0.0.1:${await freePort()}`,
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
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
