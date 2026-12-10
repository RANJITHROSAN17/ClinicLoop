import twilio from 'twilio';
import { describe, expect, it } from 'vitest';
import {
  assertTwilioSignatureConfiguration,
  publicHttpUrl,
  publicWebSocketRequestUrl,
  publicWebSocketUrl,
  signatureBypassEnabled,
  validateTwilioSignature,
} from '../src/server/twilio-signature.js';

const TOKEN = 'unit-test-auth-token';

describe('Twilio request signature validation', () => {
  it('validates signed HTTP POST parameters against the configured public URL', () => {
    const url = 'https://clinic.example/voice';
    const params = { CallSid: 'CA123', From: '+15005550006', To: '+15005550006' };
    const signature = twilio.getExpectedTwilioSignature(TOKEN, url, params);
    expect(validateTwilioSignature({ signature, publicUrl: url, params, env: { NODE_ENV: 'test', TWILIO_AUTH_TOKEN: TOKEN } })).toBe(true);
    expect(validateTwilioSignature({ signature, publicUrl: `${url}?changed=1`, params, env: { NODE_ENV: 'test', TWILIO_AUTH_TOKEN: TOKEN } })).toBe(false);
    expect(validateTwilioSignature({ signature: 'forged', publicUrl: url, params, env: { NODE_ENV: 'test', TWILIO_AUTH_TOKEN: TOKEN } })).toBe(false);
  });

  it('validates the configured WSS URL for a WebSocket upgrade and preserves its query string', () => {
    const publicUrl = publicWebSocketRequestUrl('https://clinic.example', '/relay?tenant=demo');
    expect(publicUrl).toBe('wss://clinic.example/relay?tenant=demo');
    const signature = twilio.getExpectedTwilioSignature(TOKEN, publicUrl, {});
    expect(validateTwilioSignature({ signature, publicUrl, env: { NODE_ENV: 'test', TWILIO_AUTH_TOKEN: TOKEN } })).toBe(true);
    expect(publicWebSocketUrl('https://clinic.example', '/relay')).toBe('wss://clinic.example/relay');
    expect(publicHttpUrl('https://clinic.example', '/voice?source=phone')).toBe('https://clinic.example/voice?source=phone');
    expect(() => publicWebSocketRequestUrl('https://clinic.example', 'wss://attacker.example/relay')).toThrow(/origin-relative/);
  });

  it('allows only an explicit non-production bypass and rejects it in production', () => {
    expect(signatureBypassEnabled({ NODE_ENV: 'development', SKIP_TWILIO_SIGNATURE: 'true' })).toBe(true);
    expect(validateTwilioSignature({
      signature: undefined, publicUrl: 'wss://localhost/relay',
      env: { NODE_ENV: 'development', SKIP_TWILIO_SIGNATURE: 'true' },
    })).toBe(true);
    expect(() => signatureBypassEnabled({ NODE_ENV: 'production', SKIP_TWILIO_SIGNATURE: 'true' })).toThrow(/prohibited/);
    expect(() => validateTwilioSignature({
      signature: undefined, publicUrl: 'wss://clinic.example/relay',
      env: { NODE_ENV: 'production', SKIP_TWILIO_SIGNATURE: 'true' },
    })).toThrow(/prohibited/);
  });

  it('fails closed when a signature or auth token is missing', () => {
    expect(validateTwilioSignature({ signature: undefined, publicUrl: 'https://clinic.example/voice', env: { NODE_ENV: 'test', TWILIO_AUTH_TOKEN: TOKEN } })).toBe(false);
    expect(validateTwilioSignature({ signature: 'anything', publicUrl: 'https://clinic.example/voice', env: { NODE_ENV: 'test' } })).toBe(false);
    expect(() => assertTwilioSignatureConfiguration({ NODE_ENV: 'production', SKIP_TWILIO_SIGNATURE: 'false' })).toThrow(/TWILIO_AUTH_TOKEN/);
  });
});
