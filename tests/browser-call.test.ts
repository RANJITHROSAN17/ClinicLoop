import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { browserCallRoutes, browserConfig } from '../src/server/browser-call.js';

const PASSWORD = 'test-browser-password-16ch';
const ORIGIN = 'https://judge.example.com';

function validEnv(over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'development',
    SMS_MODE: 'mock',
    SKIP_TWILIO_SIGNATURE: 'false',
    TWILIO_AUTH_TOKEN: 'test-auth-token',
    TWILIO_PUBLIC_BASE_URL: ORIGIN,
    BROWSER_CALL_PASSWORD: PASSWORD,
    DASHBOARD_PASSWORD: 'test-dashboard-password-1',
    TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32),
    TWILIO_API_KEY_SID: 'SK' + '1'.repeat(32),
    TWILIO_API_KEY_SECRET: 'test-api-secret',
    TWILIO_TWIML_APP_SID: 'AP' + '2'.repeat(32),
    ...over,
  };
}

describe('browserConfig', () => {
  it('stays off (null) until a browser-call password is configured', () => {
    const env = validEnv();
    delete env.BROWSER_CALL_PASSWORD;
    expect(browserConfig(env)).toBeNull();
  });

  it('accepts a complete, separate browser-call configuration', () => {
    const config = browserConfig(validEnv());
    expect(config?.password).toBe(PASSWORD);
    expect(config?.application).toBe('AP' + '2'.repeat(32));
  });

  it.each([
    ['a password shorter than 16 characters', { BROWSER_CALL_PASSWORD: 'short' }],
    ['the dashboard password reused', { BROWSER_CALL_PASSWORD: 'test-dashboard-password-1' }],
    ['live SMS mode', { SMS_MODE: 'twilio' }],
    ['a malformed account SID', { TWILIO_ACCOUNT_SID: 'AC123' }],
    ['a malformed TwiML App SID', { TWILIO_TWIML_APP_SID: 'AP123' }],
    ['a non-HTTPS public base URL', { TWILIO_PUBLIC_BASE_URL: 'http://judge.example.com' }],
  ])('rejects %s', (_name, over) => {
    expect(() => browserConfig(validEnv(over))).toThrow(/Browser calls require/);
  });
});

describe('browser call routes (judge access gate)', () => {
  let port = 0;
  const auth = (password: string) =>
    'Basic ' + Buffer.from(`judge:${password}`).toString('base64');

  function raw(
    method: string,
    path: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
    return new Promise((resolvePromise, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
      req.on('error', reject);
      req.end();
    });
  }

  beforeAll(async () => {
    vi.stubEnv('TWILIO_PUBLIC_BASE_URL', ORIGIN);
    const config = browserConfig(validEnv());
    if (!config) throw new Error('test browser configuration missing');
    const app = express();
    app.use('/call', browserCallRoutes(config));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolvePromise) => server.once('listening', resolvePromise));
    port = (server.address() as AddressInfo).port;
    afterAll(async () => {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
      vi.unstubAllEnvs();
    });
  });

  it('demands the judge password for the call page (401 + no-store)', async () => {
    const res = await raw('GET', '/call/');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('ClinicLoop judge call');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('rejects a wrong password', async () => {
    const res = await raw('GET', '/call/', { authorization: auth('wrong-password-123456') });
    expect(res.status).toBe(401);
  });

  it('serves the call page to the authenticated judge', async () => {
    const res = await raw('GET', '/call/', { authorization: auth(PASSWORD) });
    expect(res.status).toBe(200);
    expect(res.body).toContain('Voice consultation line');
  });

  it('gates the SDK bundle behind the same password', async () => {
    const denied = await raw('GET', '/call/sdk.js');
    expect(denied.status).toBe(401);
    const allowed = await raw('GET', '/call/sdk.js', { authorization: auth(PASSWORD) });
    expect(allowed.status).toBe(200);
    expect(allowed.body.length).toBeGreaterThan(10_000);
  });

  it('never mints a token without the judge password', async () => {
    const res = await raw('POST', '/call/token', {
      'x-clinicloop-call': 'start',
      origin: ORIGIN,
    });
    expect(res.status).toBe(401);
  });

  it('requires the app header and same-origin referer before minting (403s)', async () => {
    const noHeader = await raw('POST', '/call/token', {
      authorization: auth(PASSWORD),
      origin: ORIGIN,
    });
    expect(noHeader.status).toBe(403);
    const wrongOrigin = await raw('POST', '/call/token', {
      authorization: auth(PASSWORD),
      'x-clinicloop-call': 'start',
      origin: 'https://attacker.example.com',
    });
    expect(wrongOrigin.status).toBe(403);
  });

  it('mints a short-lived Voice grant for the authenticated judge page', async () => {
    const res = await raw('POST', '/call/token', {
      authorization: auth(PASSWORD),
      'x-clinicloop-call': 'start',
      origin: ORIGIN,
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { token?: string; bilingual?: boolean };
    expect(body.token?.split('.')).toHaveLength(3);
    expect(body.bilingual).toBe(false);
  });
});
