import { describe, expect, it } from 'vitest';
import { evaluateJudgeAccess, formatDevpostField } from '../src/cli/judge-access.js';

const dialInEnv = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  SMS_MODE: 'twilio',
  TWILIO_PUBLIC_BASE_URL: 'https://clinic.example.com',
  JUDGE_DIAL_IN_NUMBER: '+919876543210',
  ...over,
});

const browserEnv = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  SMS_MODE: 'mock',
  SKIP_TWILIO_SIGNATURE: 'false',
  TWILIO_AUTH_TOKEN: 'test-auth-token',
  TWILIO_PUBLIC_BASE_URL: 'https://clinic.example.com',
  BROWSER_CALL_PASSWORD: 'test-browser-password-16ch',
  DASHBOARD_PASSWORD: 'test-dashboard-password-1',
  TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32),
  TWILIO_API_KEY_SID: 'SK' + '1'.repeat(32),
  TWILIO_API_KEY_SECRET: 'test-api-secret',
  TWILIO_TWIML_APP_SID: 'AP' + '2'.repeat(32),
  ...over,
});

describe('evaluateJudgeAccess', () => {
  it('prints a dial-in-only field when only the number is configured', () => {
    const evaluation = evaluateJudgeAccess(dialInEnv());
    expect(evaluation.errors).toEqual([]);
    expect(evaluation.dialInNumber).toBe('+919876543210');
    expect(evaluation.browserCallUrl).toBeNull();
    const block = formatDevpostField(evaluation);
    expect(block).toContain('Dial-in number: +919876543210');
    expect(block).not.toContain('Browser call:');
  });

  it('prints a browser-call-only field with the judge credentials', () => {
    const evaluation = evaluateJudgeAccess(browserEnv());
    expect(evaluation.errors).toEqual([]);
    expect(evaluation.browserCallUrl).toBe('https://clinic.example.com/call/');
    expect(evaluation.browserUsername).toBe('judge');
    const block = formatDevpostField(evaluation);
    expect(block).toContain('Browser call: https://clinic.example.com/call/');
    expect(block).toContain('username: judge');
    expect(block).toContain('password: test-browser-password-16ch');
    expect(block).not.toContain('Dial-in number:');
  });

  it('refuses to format a field when nothing is configured', () => {
    const evaluation = evaluateJudgeAccess({ TWILIO_PUBLIC_BASE_URL: 'https://clinic.example.com' });
    expect(evaluation.errors.length).toBeGreaterThan(0);
    expect(formatDevpostField(evaluation)).toBeNull();
  });

  it('rejects a dial-in number that is not E.164', () => {
    const evaluation = evaluateJudgeAccess(dialInEnv({ JUDGE_DIAL_IN_NUMBER: '98765' }));
    expect(evaluation.errors.join(' ')).toContain('JUDGE_DIAL_IN_NUMBER');
    expect(formatDevpostField(evaluation)).toBeNull();
  });

  it('rejects a non-public HTTPS origin for judge access', () => {
    const http = evaluateJudgeAccess(dialInEnv({ TWILIO_PUBLIC_BASE_URL: 'http://clinic.example.com' }));
    expect(http.errors.join(' ')).toContain('TWILIO_PUBLIC_BASE_URL');
    const placeholder = evaluateJudgeAccess(
      dialInEnv({ TWILIO_PUBLIC_BASE_URL: 'https://clinic.example.invalid' }),
    );
    expect(placeholder.errors.join(' ')).toContain('TWILIO_PUBLIC_BASE_URL');
  });

  it('rejects a weak or reused browser-call password', () => {
    const weak = evaluateJudgeAccess(browserEnv({ BROWSER_CALL_PASSWORD: 'short' }));
    expect(weak.errors.join(' ')).toContain('Browser call:');
    const reused = evaluateJudgeAccess(
      browserEnv({ BROWSER_CALL_PASSWORD: 'test-dashboard-password-1' }),
    );
    expect(reused.errors.join(' ')).toContain('Browser call:');
  });

  it('rejects browser calling on a live-SMS deployment (profiles must be separate)', () => {
    const evaluation = evaluateJudgeAccess(browserEnv({ SMS_MODE: 'twilio' }));
    expect(evaluation.errors.join(' ')).toContain('Browser call:');
    expect(formatDevpostField(evaluation)).toBeNull();
  });

  it('errors when a caller allowlist would lock judges out of the browser path', () => {
    const evaluation = evaluateJudgeAccess(browserEnv({ DEMO_CALLERS: '+919876543210' }));
    expect(evaluation.errors.join(' ')).toContain('DEMO_CALLERS');
  });

  it('warns when the dial-in allowlist or mock SMS would affect judges', () => {
    const allowlisted = evaluateJudgeAccess(dialInEnv({ DEMO_CALLERS: '+919876543210' }));
    expect(allowlisted.errors).toEqual([]);
    expect(allowlisted.warnings.join(' ')).toContain('unlisted numbers');
    const mockSms = evaluateJudgeAccess(dialInEnv({ SMS_MODE: 'mock' }));
    expect(mockSms.warnings.join(' ')).toContain('SMS_MODE is not "twilio"');
  });
});
