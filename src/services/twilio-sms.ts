import { randomUUID } from 'node:crypto';
import twilio from 'twilio';
import { normalizePhoneE164 } from '../domain/validation.js';

export interface SmsMessage {
  outboxId: string;
  to: string;
  body: string;
  idempotencyKey: string;
}

export interface SmsSendResult {
  providerMessageSid: string;
  mode: 'mock' | 'twilio';
}

export interface SmsTransport {
  readonly mode: 'mock' | 'twilio';
  send(message: SmsMessage): Promise<SmsSendResult>;
}

export interface RecordedMockSms extends SmsMessage {
  providerMessageSid: string;
  sentAt: string;
}

export class MockSmsTransport implements SmsTransport {
  readonly mode = 'mock' as const;
  readonly sentMessages: RecordedMockSms[] = [];
  #nextFailure: Error | null = null;

  failNext(error = new Error('Simulated SMS provider failure.')): void {
    this.#nextFailure = error;
  }

  async send(message: SmsMessage): Promise<SmsSendResult> {
    if (this.#nextFailure) {
      const error = this.#nextFailure;
      this.#nextFailure = null;
      throw error;
    }
    const to = normalizePhoneE164(message.to);
    const providerMessageSid = `SM-MOCK-${randomUUID()}`;
    this.sentMessages.push({
      ...message,
      to,
      providerMessageSid,
      sentAt: new Date().toISOString(),
    });
    return { providerMessageSid, mode: this.mode };
  }
}

export class TwilioSmsTransport implements SmsTransport {
  readonly mode = 'twilio' as const;
  readonly #client: ReturnType<typeof twilio>;
  readonly #from: string;

  constructor(accountSid: string, authToken: string, fromNumber: string) {
    if (!/^AC[0-9a-fA-F]{32}$/.test(accountSid)) throw new Error('TWILIO_ACCOUNT_SID must be a valid Account SID.');
    if (!authToken.trim()) throw new Error('TWILIO_AUTH_TOKEN is required for SMS_MODE=twilio.');
    this.#from = normalizePhoneE164(fromNumber);
    this.#client = twilio(accountSid, authToken);
  }

  async send(message: SmsMessage): Promise<SmsSendResult> {
    const to = normalizePhoneE164(message.to);
    if (typeof message.body !== 'string' || message.body.trim().length === 0 || message.body.length > 1600) {
      throw new Error('SMS body must contain 1 to 1600 characters.');
    }
    const sent = await this.#client.messages.create({
      to,
      from: this.#from,
      body: message.body,
    });
    return { providerMessageSid: sent.sid, mode: this.mode };
  }
}

export function createSmsTransport(env: NodeJS.ProcessEnv = process.env): SmsTransport {
  const mode = env.SMS_MODE?.trim().toLowerCase() || 'mock';
  if (mode === 'mock') return new MockSmsTransport();
  if (mode !== 'twilio') throw new Error('SMS_MODE must be mock or twilio.');
  const accountSid = env.TWILIO_ACCOUNT_SID?.trim() || '';
  const authToken = env.TWILIO_AUTH_TOKEN?.trim() || '';
  const fromNumber = env.TWILIO_FROM_NUMBER?.trim() || '';
  if (!accountSid || !authToken || !fromNumber) {
    throw new Error('TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER are required when SMS_MODE=twilio.');
  }
  return new TwilioSmsTransport(accountSid, authToken, fromNumber);
}

export function maskPhone(phone: string): string {
  const normalized = normalizePhoneE164(phone);
  return `${normalized.slice(0, 4)}••••${normalized.slice(-3)}`;
}
