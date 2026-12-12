import { buildConversationRelayTwiml } from './twiml.js';
import {
  assertTwilioSignatureConfiguration,
  publicWebSocketUrl,
  signatureBypassEnabled,
} from './twilio-signature.js';
import { browserConfig } from './browser-call.js';
import { demoLimits } from './limits.js';
import { resolveLanguageConfiguration } from '../config/languages.js';

/** Shared startup and preflight validation. No requests or database writes. */
export function validateRuntime() {
  assertTwilioSignatureConfiguration();
  const origin = process.env.TWILIO_PUBLIC_BASE_URL?.trim() || 'https://example.invalid';
  const relay = publicWebSocketUrl(origin, '/relay');
  const production = process.env.NODE_ENV?.trim().toLowerCase() === 'production';
  const liveSms = process.env.SMS_MODE?.trim().toLowerCase() === 'twilio';
  const browser = browserConfig();
  const limits = demoLimits();
  if (production || liveSms || browser) {
    const base = new URL(origin);
    if (
      base.protocol !== 'https:' ||
      /(^|\.)(example|invalid|localhost|local|test)$/.test(base.hostname) ||
      ['127.0.0.1', '0.0.0.0', '[::1]'].includes(base.hostname) ||
      base.pathname !== '/'
    ) {
      throw new Error('Live traffic requires a public HTTPS TWILIO_PUBLIC_BASE_URL origin.');
    }
    if (
      signatureBypassEnabled() ||
      !process.env.DATABASE_PATH?.trim() ||
      process.env.DATABASE_PATH === ':memory:'
    ) {
      throw new Error('Live traffic requires signature validation and a dedicated persistent DATABASE_PATH.');
    }
  }
  const liveAgent = ['gemini', 'openai'].includes(process.env.AGENT_MODE?.trim().toLowerCase() ?? '');
  if (production && !liveAgent)
    throw new Error('Set AGENT_MODE=gemini or openai explicitly for the live agent.');
  if (browser && limits.allowed.size)
    throw new Error('Use a separate browser demo without a phone allowlist.');
  if (resolveLanguageConfiguration().bilingualEnabled && !liveAgent)
    throw new Error('Tamil calls require the live language model.');
  if (process.env.DASHBOARD_PASSWORD && process.env.DASHBOARD_PASSWORD.length < 16)
    throw new Error('Use a dashboard password of at least 16 characters.');
  buildConversationRelayTwiml(relay);
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('PORT must be an integer between 1 and 65535.');
  return { port, production, liveSms, origin, browser: Boolean(browser) };
}
