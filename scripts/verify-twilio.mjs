// Live, offline verification of the Twilio integration contract.
// Starts the real compiled server with a seeded temporary database and checks the
// signed webhook surface exactly as Twilio would call it — without any real phone
// traffic or provider credentials (mock agent, mock SMS, signatures fully enforced).
//
// Usage: npm run build && node scripts/verify-twilio.mjs
import { spawn } from 'node:child_process';
import { request } from 'node:http';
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
    BROWSER_CALL_PASSWORD: '',
    DEMO_CALLERS: '',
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


  // Second instance: the configured browser-call path judges will use.
  console.log('\nBrowser-call judge access (Basic auth + token gating):');
  const PORT2 = 3312;
  const BASE2 = 'http://127.0.0.1:' + PORT2;
  const DB2 = '/tmp/clinicloop-verify-call.db';
  const CALLPASS = 'verify-browser-secret-1234';
  rmSync(DB2, { force: true });
  await new Promise((resolve, reject) => {
    const seed2 = spawn('node', ['dist/db/seed.js', '--slots-only'], {
      env: { ...process.env, DATABASE_PATH: DB2, SMS_MODE: 'mock' },
      stdio: 'ignore',
    });
    seed2.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('seed2 failed'))));
  });
  const server2 = spawn('node', ['dist/server/http.js'], {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(PORT2),
      DATABASE_PATH: DB2,
      TWILIO_AUTH_TOKEN: TOKEN,
      TWILIO_PUBLIC_BASE_URL: PUBLIC + '/',
      SKIP_TWILIO_SIGNATURE: 'false',
      AGENT_MODE: 'mock',
      SMS_MODE: 'mock',
      DASHBOARD_PASSWORD: PASS,
      DEMO_CALLERS: '',
      BROWSER_CALL_PASSWORD: CALLPASS,
      TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32),
      TWILIO_API_KEY_SID: 'SK' + '1'.repeat(32),
      TWILIO_API_KEY_SECRET: 'verify-api-secret',
      TWILIO_TWIML_APP_SID: 'AP' + '2'.repeat(32),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let server2Log = '';
  server2.stdout.on('data', (d) => (server2Log += d));
  server2.stderr.on('data', (d) => (server2Log += d));
  const callAuth = (pw) => 'Basic ' + Buffer.from('judge:' + pw).toString('base64');
  const postToken = (headers) =>
    new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: PORT2, path: '/call/token', method: 'POST', headers },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on('error', reject);
      req.end();
    });
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try {
        up = (await fetch(BASE2 + '/healthz')).ok;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!up) throw new Error('browser-call instance did not start');
    const noCreds = await fetch(BASE2 + '/call/');
    check('browser call page requires the judge password (401)', noCreds.status === 401, String(noCreds.status));
    const wrong = await fetch(BASE2 + '/call/', { headers: { authorization: callAuth('wrong-password-12345') } });
    check('browser call page rejects a wrong password (401)', wrong.status === 401, String(wrong.status));
    const page = await fetch(BASE2 + '/call/', { headers: { authorization: callAuth(CALLPASS) } });
    const pageText = await page.text();
    check('browser call page opens for the authenticated judge (200)', page.status === 200 && pageText.includes('Voice consultation line'), page.status + ' ' + pageText.slice(0, 80));
    const tokNoCreds = await postToken({ 'x-clinicloop-call': 'start', origin: PUBLIC });
    check('call token requires the judge password (401)', tokNoCreds.status === 401, String(tokNoCreds.status));
    const tokNoHeader = await postToken({ authorization: callAuth(CALLPASS), origin: PUBLIC });
    check('call token requires the app header (403 without)', tokNoHeader.status === 403, String(tokNoHeader.status));
    const tok = await postToken({ authorization: callAuth(CALLPASS), 'x-clinicloop-call': 'start', origin: PUBLIC });
    let tokOk = false;
    try {
      tokOk = tok.status === 200 && JSON.parse(tok.body).token.split('.').length === 3;
    } catch {
      tokOk = false;
    }
    check('call token mints a Voice grant for the judge page (200)', tokOk, tok.status + ' ' + tok.body.slice(0, 120));
  } catch (error) {
    check('browser-call verification completes', false, String(error));
    console.error('\nBrowser-call server log:\n' + server2Log.slice(-2000));
  } finally {
    server2.kill('SIGTERM');
    rmSync(DB2, { force: true });
  }

  console.log(failures.length ? '\nFAILURES: ' + failures.join(', ') : '\nAll Twilio integration checks passed.');
} finally {
  server.kill('SIGTERM');
  rmSync(DB, { force: true });
  if (failures.length) {
    console.error('\nServer log:\n' + serverLog.slice(-2000));
    process.exit(1);
  }
}
