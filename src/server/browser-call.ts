import { resolveLanguageConfiguration } from '../config/languages.js';
import { randomInt, createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import express from 'express';
import twilio from 'twilio';
import { signatureBypassEnabled } from './twilio-signature.js';
import { demoLimits } from './limits.js';

// No user-supplied identity, destination or PSTN dial verb. The dedicated TwiML App
// must point directly to /voice. Synthetic scheduling identities never use live SMS.
export function browserConfig(env: NodeJS.ProcessEnv = process.env) {
  if (!env.BROWSER_CALL_PASSWORD) return null;
  const {
    BROWSER_CALL_PASSWORD: password,
    TWILIO_ACCOUNT_SID: account,
    TWILIO_API_KEY_SID: key,
    TWILIO_API_KEY_SECRET: secret,
    TWILIO_TWIML_APP_SID: application,
  } = env;
  if (
    password.length < 16 ||
    password === env.DASHBOARD_PASSWORD ||
    env.SMS_MODE !== 'mock' ||
    signatureBypassEnabled(env) ||
    !env.TWILIO_AUTH_TOKEN ||
    !env.TWILIO_PUBLIC_BASE_URL?.startsWith('https://') ||
    !account ||
    !/^AC[0-9a-f]{32}$/i.test(account) ||
    !key ||
    !/^SK[0-9a-f]{32}$/i.test(key) ||
    !secret ||
    !application ||
    !/^AP[0-9a-f]{32}$/i.test(application)
  ) {
    throw new Error(
      'Browser calls require a separate 16+ character password, signed HTTPS, SMS_MODE=mock, Account SID, API key pair and TwiML App SID.',
    );
  }
  return { password, account, key, secret, application };
}

export function browserCallRoutes(config: NonNullable<ReturnType<typeof browserConfig>>) {
  const router = express.Router();
  const hash = (s: string) => createHash('sha256').update(s).digest();
  const expected = hash('Basic ' + Buffer.from(`judge:${config.password}`).toString('base64'));
  const limit = demoLimits().hourly;
  let issued: number[] = [];
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self' https://*.twilio.com wss://*.twilio.com; media-src 'self' blob: https://*.twilio.com; frame-ancestors 'none'; object-src 'none'",
    );
    if (!timingSafeEqual(hash(req.header('authorization') ?? ''), expected)) {
      res.set('WWW-Authenticate', 'Basic realm="ClinicLoop judge call"').sendStatus(401);
      return;
    }
    next();
  });
  router.post('/token', (req, res) => {
    if (
      req.header('x-clinicloop-call') !== 'start' ||
      req.header('origin') !== new URL(process.env.TWILIO_PUBLIC_BASE_URL!).origin
    ) {
      res.sendStatus(403);
      return;
    }
    issued = issued.filter((at) => at > Date.now() - 3_600_000);
    if (issued.length >= limit) {
      res.sendStatus(429);
      return;
    }
    issued.push(Date.now());
    const AccessToken = twilio.jwt.AccessToken;
    const identity = `clinic_${randomInt(100_000_000_000, 1_000_000_000_000)}`;
    const token = new AccessToken(config.account, config.key, config.secret, { identity, ttl: 90 });
    token.addGrant(
      new AccessToken.VoiceGrant({ outgoingApplicationSid: config.application, incomingAllow: false }),
    );
    res.json({ token: token.toJwt(), bilingual: resolveLanguageConfiguration().bilingualEnabled });
  });
  router.get('/sdk.js', (_req, res) =>
    res.sendFile(path.resolve('node_modules/@twilio/voice-sdk/dist/twilio.min.js')),
  );
  router.use(express.static(path.resolve('call')));
  return router;
}
