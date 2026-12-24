import '../config.js';
import { DATABASE_PATH } from '../config.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import twilio from 'twilio';
import { createAgentProvider } from '../agent/llm.js';
import { createSmsTransport } from '../services/twilio-sms.js';
import { validateRuntime } from '../server/runtime.js';
import { normalizePhoneE164 } from '../domain/validation.js';

async function check() {
  if (process.argv.includes('--model-only')) {
    const agent = createAgentProvider();
    if (agent.mode === 'mock') throw new Error('Select AGENT_MODE=gemini or openai first.');
    return checkModel(agent);
  }
  const { origin, production, liveSms, browser } = validateRuntime();
  if (!production) throw new Error('Set NODE_ENV=production for release checks.');
  const agent = createAgentProvider();
  const sms = createSmsTransport();
  if (!browser) normalizePhoneE164(process.env.TWILIO_FROM_NUMBER);
  if (browser) {
    // /call/ serves the Twilio Voice SDK and its page from the runtime tree; verify both shipped.
    if (!existsSync(resolve('node_modules/@twilio/voice-sdk/dist/twilio.min.js')))
      throw new Error('Twilio Voice SDK bundle missing. Keep production dependencies installed for /call/sdk.js.');
    if (!existsSync(resolve('call/index.html')))
      throw new Error('Keep the call/ directory in the runtime for /call/.');
  }
  console.log(
    `Configuration valid: ${agent.mode}, SMS ${sms.mode}, browser calling ${browser ? 'enabled' : 'off'}.`,
  );
  if (!existsSync(DATABASE_PATH))
    throw new Error('Database missing. Run npm run seed:demo on the persistent volume.');
  const db = new Database(DATABASE_PATH, { readonly: true, fileMustExist: true });
  try {
    const mode = db.prepare('SELECT mode FROM sms_environment').pluck().get();
    if (
      (mode && mode !== sms.mode) ||
      (!mode &&
        liveSms &&
        db
          .prepare(
            'SELECT 1 FROM appointments UNION ALL SELECT 1 FROM waitlist UNION ALL SELECT 1 FROM sms_outbox LIMIT 1',
          )
          .get())
    )
      throw new Error('Use a fresh database for this SMS environment.');
    const available = db
      .prepare("SELECT count(*) FROM slots WHERE status='available' AND starts_at_utc > ?")
      .pluck()
      .get(new Date().toISOString());
    if (!available) throw new Error('No future appointments available. Refresh the demo schedule.');
    if (
      db.pragma('quick_check', { simple: true }) !== 'ok' ||
      (db.pragma('foreign_key_check') as unknown[]).length
    )
      throw new Error('Database integrity check failed.');
    console.log(`Database OK: ${available} future slots.`);
  } finally {
    db.close();
  }
  if (!process.argv.includes('--providers')) {
    console.log('Offline check only: no live providers or phone traffic tested.');
    return;
  }
  // Opt-in only. Never initiate a call, send a text or mutate a provider configuration.
  const health = await fetch(new URL('/healthz', origin), {
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  const body = (await health.json()) as { service: string; agentMode: string; smsMode: string };
  if (
    !health.ok ||
    body.service !== 'clinicloop' ||
    body.agentMode !== agent.mode ||
    body.smsMode !== sms.mode
  )
    throw new Error('Deployed health or provider modes did not match.');
  const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN, { timeout: 8000 });
  if (browser) {
    const app = await client.applications(process.env.TWILIO_TWIML_APP_SID!).fetch();
    if (app.voiceUrl !== new URL('/voice', origin).href || app.voiceMethod !== 'POST')
      throw new Error('Check the TwiML App voice webhook.');
  } else {
    const [number] = await client.incomingPhoneNumbers.list({
      phoneNumber: normalizePhoneE164(process.env.TWILIO_FROM_NUMBER),
      limit: 1,
    });
    if (
      !number?.capabilities.voice ||
      number.voiceUrl !== new URL('/voice', origin).href ||
      number.voiceMethod !== 'POST'
    )
      throw new Error('Check voice capability and the number voice webhook.');
    if (
      liveSms &&
      (!number.capabilities.sms ||
        number.smsUrl !== new URL('/sms/inbound', origin).href ||
        number.smsMethod !== 'POST')
    )
      throw new Error('Check SMS capability and the number messaging webhook.');
  }
  console.log('Deployed health and Twilio webhook settings match.');
  return checkModel(agent);
}

async function checkModel(agent: ReturnType<typeof createAgentProvider>) {
  console.log(`Checking ${agent.mode} with streaming and scheduling tools...`);
  const begin = Date.now();
  const result = await agent.complete(
    [{ role: 'user', content: 'Check availability for general consultations tomorrow. Do not book.' }],
    AbortSignal.timeout(10000),
  );
  if (result.toolCalls[0]?.name !== 'check_slots')
    throw new Error('Model responded but did not request check_slots.');
  console.log(
    `${agent.mode} returned check_slots in ${Date.now() - begin}ms. Still test a real call and SMS manually.`,
  );
}
check().catch((error) => {
  // Provider errors can include account URLs, destination numbers and response bodies.
  const safe =
    error instanceof Error &&
    error.constructor === Error &&
    !process.argv.includes('--providers') &&
    !process.argv.includes('--model-only');
  if (process.argv.includes('--model-only')) {
    const known = new Set([
      'Model responded but did not request check_slots.',
      'Incomplete Gemini response: token limit reached.',
      'Gemini returned a malformed tool call.',
      'Incomplete Gemini response.',
      'Unexpected Gemini tool call.',
      'Select AGENT_MODE=gemini or openai first.',
    ]);
    const hints: Record<number, string> = {
      400: 'Provider rejected the request. Check model compatibility with the scheduling tools.',
      401: 'Check your API key.',
      403: 'Check project permissions and key restrictions.',
      404: 'Model or endpoint unavailable. Check the model ID and generation access.',
      429: 'Model quota or rate limit reached.',
    };
    const status = error?.status;
    if (Number.isInteger(status) && status >= 400 && status <= 599)
      console.error(`Model API HTTP ${status}: ${hints[status] ?? 'Provider request failed.'}`);
    else if (error instanceof Error && known.has(error.message)) console.error(error.message);
    else if (['TimeoutError', 'AbortError', 'APIConnectionTimeoutError'].includes(error?.name))
      console.error('Model request timed out or was interrupted.');
    else console.error('Model check failed. Verify AGENT_MODE, key, model ID and network access.');
    process.exitCode = 1;
    return;
  }
  console.error(
    safe
      ? error.message
      : 'Preflight failed. Check runtime secrets, database, provider access and webhook settings.',
  );
  process.exitCode = 1;
});
