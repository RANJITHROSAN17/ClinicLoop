// Live, offline verification of the Twilio integration contract.
// Starts the real compiled server with a seeded temporary database and checks the
// signed webhook surface exactly as Twilio would call it — without any real phone
// traffic or provider credentials (mock agent, mock SMS, signatures fully enforced).
//
// Usage: npm run build && node scripts/verify-twilio.mjs
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';

const PORT = 3311;
const BASE = 'http://127.0.0.1:' + PORT;
const PUBLIC = 'https://clinic.example.com';
const TOKEN = 'local_verify_token_' + randomBytes(8).toString('hex');
const DB = '/tmp/clinicloop-verify-twilio.db';
const PASS = 'verify-dashboard-secret-1234';

// Twilio request signature: base64(HMAC-SHA1(authToken, url + concat(sorted key+value))).
function twilioSignature(url, params) {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key], url);
  return createHmac('sha1', TOKEN).update(Buffer.from(data, 'utf8')).digest('base64');
}
async function post(path, params, signaturePath) {
  const body = new URLSearchParams(params).toString();
  const signature = twilioSignature(PUBLIC + signaturePath, params);
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-twilio-signature': signature,
    },
    body,
  });
  return { status: res.status, text: await res.text() };
}

const failures = [];
const check = (name, ok, detail = '') => {
  console.log((ok ? '  ✓ ' : '  ✗ ') + name + (ok ? '' : ' — ' + detail));
  if (!ok) failures.push(name);
};

// Fresh seeded database.
rmSync(DB, { force: true });
await new Promise((resolve, reject) => {
  const seed = spawn('node', ['dist/db/seed.js', '--slots-only'], {
    env: { ...process.env, DATABASE_PATH: DB, SMS_MODE: 'mock' },
    stdio: 'inherit',
  });
  seed.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('seed failed'))));
});

const server = spawn('node', ['dist/server/http.js'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    DATABASE_PATH: DB,
    TWILIO_AUTH_TOKEN: TOKEN,
    TWILIO_PUBLIC_BASE_URL: PUBLIC + '/',
    SKIP_TWILIO_SIGNATURE: 'false',
    AGENT_MODE: 'mock',
    SMS_MODE: 'mock',
    DASHBOARD_PASSWORD: PASS,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

try {
  // Wait for the listener.
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(BASE + '/healthz');
      if (res.ok) break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  console.log('Twilio webhook contract (signatures fully enforced):');

  const health = await (await fetch(BASE + '/healthz')).json();
  check('healthz reports mock agent + mock SMS', health.ok && health.agentMode === 'mock' && health.smsMode === 'mock', JSON.stringify(health));

  const voice = await post('/voice', { CallSid: 'CA' + '0'.repeat(32), From: '+15005550006' }, '/voice');
  check('POST /voice with valid signature returns TwiML', voice.status === 200 && voice.text.startsWith('<?xml'), voice.status + ' ' + voice.text.slice(0, 120));
  check('TwiML connects ConversationRelay over WSS', /<ConversationRelay url="wss:\/\/clinic\.example\.com\/relay"/.test(voice.text), voice.text.slice(0, 200));
  check('greeting is product wording (no "demo")', voice.text.includes('AI scheduling assistant') && !voice.text.includes('for this demo'), voice.text.slice(0, 300));

  const badVoice = await fetch(BASE + '/voice', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'bm90LXRoZS1zaWduYXR1cmU=' }, body: 'From=%2B15005550006' });
  check('POST /voice with forged signature is rejected (403)', badVoice.status === 403, String(badVoice.status));

  const inbound = await post('/sms/inbound', { MessageSid: 'SM' + '1'.repeat(32), From: '+15005550007', Body: 'YES ABCDEF12' }, '/sms/inbound');
  check('POST /sms/inbound with valid signature answers TwiML', inbound.status === 200 && inbound.text.startsWith('<?xml'), inbound.status + ' ' + inbound.text.slice(0, 120));

  const badInbound = await fetch(BASE + '/sms/inbound', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'bad' }, body: 'From=%2B15005550007&Body=YES' });
  check('POST /sms/inbound with forged signature is rejected (403)', badInbound.status === 403, String(badInbound.status));

  const status = await post('/sms/status', { MessageSid: 'SM' + '2'.repeat(32), MessageStatus: 'delivered' }, '/sms/status');
  check('POST /sms/status delivery receipt accepted (204)', status.status === 204, String(status.status));

  const dashNo = await fetch(BASE + '/dashboard/data');
  check('dashboard data requires the staff password (401)', dashNo.status === 401, String(dashNo.status));
  const dashYes = await fetch(BASE + '/dashboard/data', { headers: { authorization: 'Basic ' + Buffer.from('clinic:' + PASS).toString('base64') } });
  check('dashboard data opens with the staff password (200)', dashYes.status === 200, String(dashYes.status));

  const call = await fetch(BASE + '/call/');
  check('browser call is off unless configured (404)', call.status === 404, String(call.status));

  console.log(failures.length ? '\nFAILURES: ' + failures.join(', ') : '\nAll Twilio integration checks passed.');
} finally {
  server.kill('SIGTERM');
  rmSync(DB, { force: true });
  if (failures.length) {
    console.error('\nServer log:\n' + serverLog.slice(-2000));
    process.exit(1);
  }
}
