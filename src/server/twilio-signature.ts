import twilio from 'twilio';

export interface SignatureEnvironment {
  NODE_ENV?: string;
  SKIP_TWILIO_SIGNATURE?: string;
  TWILIO_AUTH_TOKEN?: string;
}

export interface ValidateSignatureInput {
  signature: string | undefined;
  publicUrl: string;
  params?: Record<string, unknown>;
  env?: SignatureEnvironment;
}

function isTruthy(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'true';
}

export function isProductionSignatureBypass(env: SignatureEnvironment = process.env): boolean {
  return env.NODE_ENV?.trim().toLowerCase() === 'production' && isTruthy(env.SKIP_TWILIO_SIGNATURE);
}

export function signatureBypassEnabled(env: SignatureEnvironment = process.env): boolean {
  if (isProductionSignatureBypass(env)) {
    throw new Error('SKIP_TWILIO_SIGNATURE=true is prohibited when NODE_ENV=production.');
  }
  return isTruthy(env.SKIP_TWILIO_SIGNATURE);
}

export function assertTwilioSignatureConfiguration(env: SignatureEnvironment = process.env): void {
  const bypass = signatureBypassEnabled(env);
  if (!bypass && !env.TWILIO_AUTH_TOKEN?.trim()) {
    throw new Error('TWILIO_AUTH_TOKEN is required unless the explicit non-production signature bypass is enabled.');
  }
}

export function validateTwilioSignature(input: ValidateSignatureInput): boolean {
  const env = input.env ?? process.env;
  if (signatureBypassEnabled(env)) return true;
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  if (!authToken || !input.signature?.trim() || !input.publicUrl) return false;
  try {
    return twilio.validateRequest(
      authToken,
      input.signature.trim(),
      input.publicUrl,
      (input.params ?? {}) as Record<string, string>,
    );
  } catch {
    return false;
  }
}

function parsePublicBase(baseUrl: string): URL {
  const base = new URL(baseUrl);
  if ((base.protocol !== 'https:' && base.protocol !== 'http:') || !base.hostname ||
      base.username || base.password || base.search || base.hash) {
    throw new Error('TWILIO_PUBLIC_BASE_URL must be an HTTPS origin without credentials, query, or fragment (HTTP is allowed only for local development).');
  }
  return base;
}

function parseRequestTarget(requestTarget: string): URL {
  if (!requestTarget.startsWith('/') || requestTarget.startsWith('//')) {
    throw new Error('Request target must be an origin-relative path.');
  }
  return new URL(requestTarget, 'https://configured-origin.invalid');
}

export function publicHttpUrl(baseUrl: string, requestTarget: string): string {
  const base = parsePublicBase(baseUrl);
  const target = parseRequestTarget(requestTarget);
  const result = new URL(`${target.pathname}${target.search}`, base.origin);
  result.protocol = base.protocol;
  return result.toString();
}

export function publicWebSocketUrl(baseUrl: string, routePath = '/relay'): string {
  const base = parsePublicBase(baseUrl);
  const target = parseRequestTarget(routePath);
  const result = new URL(`${target.pathname}${target.search}`, base.origin);
  result.protocol = 'wss:';
  return result.toString();
}

export function publicWebSocketRequestUrl(baseUrl: string, requestTarget: string): string {
  const base = parsePublicBase(baseUrl);
  const target = parseRequestTarget(requestTarget);
  const result = new URL(`${target.pathname}${target.search}`, base.origin);
  result.protocol = 'wss:';
  return result.toString();
}
