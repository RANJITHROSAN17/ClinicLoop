import '../config.js';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { browserConfig } from '../server/browser-call.js';
import { normalizePhoneE164 } from '../domain/validation.js';

/**
 * Generates the exact text for Devpost's private phone-number / hosted-trigger
 * field from the deployment environment, and validates that the configured
 * judge-access path(s) can actually work. Run on the deployed machine:
 *
 *   npm run judge-access            # prints the paste-ready field text (stdout)
 *   npm run judge-access -- --check # validates only; never prints the password
 *
 * The printed block contains live credentials for the /call/ page. It belongs
 * in Devpost's private field only — never commit it, share it, or log it.
 */
export interface JudgeAccessEvaluation {
  errors: string[];
  warnings: string[];
  dialInNumber: string | null;
  browserCallUrl: string | null;
  browserUsername: 'judge' | null;
  browserPassword: string | null;
}

const PLACEHOLDER_HOST = /(^|\.)(example|invalid|localhost|local|test)$/;
const LOOPBACK_HOSTS = ['127.0.0.1', '0.0.0.0', '[::1]'];

function publicOrigin(raw: string | undefined): string | null {
  try {
    const url = new URL(raw ?? '');
    if (
      url.protocol !== 'https:' ||
      PLACEHOLDER_HOST.test(url.hostname) ||
      LOOPBACK_HOSTS.includes(url.hostname) ||
      url.pathname !== '/'
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function evaluateJudgeAccess(
  env: NodeJS.ProcessEnv = process.env,
): JudgeAccessEvaluation {
  const errors: string[] = [];
  const warnings: string[] = [];
  let dialInNumber: string | null = null;
  let browserCallUrl: string | null = null;
  let browserPassword: string | null = null;

  const rawNumber = env.JUDGE_DIAL_IN_NUMBER?.trim();
  if (rawNumber) {
    try {
      dialInNumber = normalizePhoneE164(rawNumber);
    } catch (error) {
      errors.push(
        `JUDGE_DIAL_IN_NUMBER: ${error instanceof Error ? error.message : 'invalid number.'}`,
      );
    }
  }

  let browser: ReturnType<typeof browserConfig> = null;
  if (env.BROWSER_CALL_PASSWORD?.trim()) {
    try {
      browser = browserConfig(env);
    } catch (error) {
      errors.push(
        `Browser call: ${error instanceof Error ? error.message : 'invalid configuration.'}`,
      );
    }
  }
  if (browser) browserPassword = browser.password;

  // Whichever path is configured, Twilio must reach this service over public HTTPS.
  let origin: string | null = null;
  if (dialInNumber || browser) {
    origin = publicOrigin(env.TWILIO_PUBLIC_BASE_URL);
    if (!origin) {
      errors.push(
        'TWILIO_PUBLIC_BASE_URL must be a public HTTPS origin (no placeholder host, path, or loopback) for judge access.',
      );
    }
  }
  if (browser && origin) browserCallUrl = `${origin}/call/`;

  const hasAllowlist = Boolean(env.DEMO_CALLERS?.trim());
  if (browser && hasAllowlist) {
    errors.push(
      'DEMO_CALLERS must be empty for the browser-call deployment (the server refuses to start with a phone allowlist).',
    );
  }
  if (dialInNumber && hasAllowlist) {
    warnings.push(
      'DEMO_CALLERS is set: judges calling from unlisted numbers will be rejected. Clear it before submitting.',
    );
  }
  if (dialInNumber && env.SMS_MODE?.trim().toLowerCase() !== 'twilio') {
    warnings.push(
      'SMS_MODE is not "twilio": the dial-in voice agent works, but SMS offers will not be delivered to judges (mock mode).',
    );
  }
  if (browser && !dialInNumber) {
    warnings.push(
      'Browser-call profile only: SMS offers are simulated in this deployment (SMS_MODE=mock by design).',
    );
  }

  if (!dialInNumber && !browser && errors.length === 0) {
    errors.push(
      'Nothing is configured. Set JUDGE_DIAL_IN_NUMBER for the dial-in path and/or the browser-call variables (BROWSER_CALL_PASSWORD, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET, TWILIO_TWIML_APP_SID) for the /call/ path. See docs/launch.md.',
    );
  }

  return {
    errors,
    warnings,
    dialInNumber,
    browserCallUrl,
    browserUsername: browser ? 'judge' : null,
    browserPassword,
  };
}

/** The exact text for Devpost's private phone/trigger field, or null when not ready. */
export function formatDevpostField(evaluation: JudgeAccessEvaluation): string | null {
  if (evaluation.errors.length) return null;
  const lines: string[] = [];
  if (evaluation.dialInNumber) {
    lines.push(
      `Dial-in number: ${evaluation.dialInNumber} — call from any phone (English; clinic times in India time). No login needed.`,
    );
  }
  if (evaluation.browserCallUrl && evaluation.browserPassword) {
    lines.push(
      `Browser call: ${evaluation.browserCallUrl} — username: ${evaluation.browserUsername}, password: ${evaluation.browserPassword}`,
    );
  }
  return lines.length ? lines.join('\n') : null;
}

function main(): void {
  const evaluation = evaluateJudgeAccess();
  if (process.argv.includes('--check')) {
    console.log(
      `Dial-in path: ${evaluation.dialInNumber ? `configured (${evaluation.dialInNumber})` : 'not configured'}`,
    );
    console.log(
      `Browser-call path (/call/): ${evaluation.browserCallUrl ? `configured (${evaluation.browserCallUrl})` : 'not configured'}`,
    );
    for (const warning of evaluation.warnings) console.log(`Warning: ${warning}`);
    for (const error of evaluation.errors) console.log(`Error: ${error}`);
    console.log(
      evaluation.errors.length
        ? `Judge access NOT ready (${evaluation.errors.length} problem${evaluation.errors.length === 1 ? '' : 's'}).`
        : 'Judge access ready. Run without --check to print the Devpost field text.',
    );
    if (evaluation.errors.length) process.exitCode = 1;
    return;
  }
  if (evaluation.errors.length) {
    console.error('Judge access is not ready:');
    for (const error of evaluation.errors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  for (const warning of evaluation.warnings) console.error(`Warning: ${warning}`);
  const block = formatDevpostField(evaluation);
  if (!block) {
    console.error('Judge access is not ready.');
    process.exitCode = 1;
    return;
  }
  console.error(
    'Paste everything below into Devpost\'s private phone/trigger field (judges and organizers only). Never commit or share it:',
  );
  console.log(block);
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (entry === import.meta.url) main();
