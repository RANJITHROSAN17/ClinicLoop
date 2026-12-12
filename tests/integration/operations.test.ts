import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import twilio from 'twilio';
import { openDatabase } from '../../src/db/connection.js';
import { extendDemoSchedule, seedFictionalFixtures } from '../../src/db/seed.js';
import { MockProvider } from '../../src/agent/llm.js';
import { CallSession } from '../../src/agent/call-state.js';
import { buildSystemPrompt } from '../../src/agent/prompts.js';
import { createApp, type ClinicLoopAppContext } from '../../src/server/app.js';
import { startMaintenance } from '../../src/services/maintenance.js';
import { OutboxDispatcher } from '../../src/services/outbox.js';
import { MockSmsTransport, type SmsTransport } from '../../src/services/twilio-sms.js';

const sid = `SM${'a'.repeat(32)}`;
const fakeLive: SmsTransport = {
  mode: 'twilio',
  send: async () => ({ mode: 'twilio', providerMessageSid: sid }),
};
const memory = () => openDatabase({ databasePath: ':memory:' });
afterEach(() => vi.unstubAllEnvs());

describe('demo operations', () => {
  it('anchors the prompt to the clinic day even around UTC midnight', () => {
    const prompt = buildSystemPrompt(undefined, new Date('2026-12-31T19:15:00Z'));
    expect(prompt).toContain('1 January 2027');
    expect(prompt).toContain('2026-12-31T19:15:00.000Z');
  });

  it('isolates fictional fixtures and refuses a transport switch in either direction', () => {
    const db = memory();
    const live = memory();
    try {
      seedFictionalFixtures(db, new Date());
      expect(() => new OutboxDispatcher(db, fakeLive)).toThrow(/environment mismatch/);
      new OutboxDispatcher(live, fakeLive);
      expect(() => seedFictionalFixtures(live, new Date())).toThrow(/environment mismatch/);
      expect(() => new OutboxDispatcher(live, new MockSmsTransport())).toThrow(/environment mismatch/);
    } finally {
      db.close();
      live.close();
    }
  });

  it('adds 30 days without contacts, preserves bookings and leaves network sends to the worker', async () => {
    const database = memory();
    const send = vi.fn(fakeLive.send);
    const app = createApp({ database, provider: new MockProvider(), smsTransport: { mode: 'twilio', send } });
    const context = app.locals.clinicLoop as ClinicLoopAppContext;
    const call = new CallSession({ callSid: 'test', fromPhone: '+15005550009' });
    const ask = (text: string) => context.orchestrator.handleTurn(call, text, call.beginTurn().signal);
    try {
      expect(extendDemoSchedule(database)).toBe(150);
      expect(database.prepare('SELECT id FROM waitlist').all()).toHaveLength(0);
      await ask('Book a general consultation');
      expect(await ask('yes')).toContain('is booked');
      expect(send).not.toHaveBeenCalled();
      expect(extendDemoSchedule(database)).toBe(0);
      expect(database.prepare("SELECT id FROM slots WHERE status='booked'").all()).toHaveLength(1);
      const stop = startMaintenance(context, false);
      try {
        await vi.waitFor(() =>
          expect(database.prepare('SELECT status FROM sms_outbox').get()).toEqual({ status: 'sent' }),
        );
        await context.outboxDispatcher.dispatchQueued();
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        stop();
      }
    } finally {
      database.close();
    }
  });

  it('protects dashboard data and records only signed terminal delivery updates', async () => {
    const base = 'https://clinic.example';
    const token = 'test-only-twilio';
    const password = 'test-only-passphrase';
    vi.stubEnv('TWILIO_PUBLIC_BASE_URL', base);
    vi.stubEnv('TWILIO_AUTH_TOKEN', token);
    vi.stubEnv('SKIP_TWILIO_SIGNATURE', 'false');
    vi.stubEnv('DASHBOARD_PASSWORD', password);
    const database = memory();
    seedFictionalFixtures(database, new Date());
    const app = createApp({ database, provider: new MockProvider(), smsTransport: new MockSmsTransport() });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const params = { MessageSid: sid, MessageStatus: 'delivered' };
      const post = (signature: string) =>
        fetch(`${local}/sms/status`, {
          method: 'POST',
          body: new URLSearchParams(params),
          headers: { 'X-Twilio-Signature': signature },
        });
      expect((await post('invalid')).status).toBe(403);
      expect(database.prepare('SELECT delivery FROM sms_receipts').get()).toBeUndefined();
      const signature = twilio.getExpectedTwilioSignature(token, base + '/sms/status', params);
      expect((await post(signature)).status).toBe(204);
      expect((await post(signature)).status).toBe(204);
      expect(database.prepare('SELECT delivery FROM sms_receipts').all()).toEqual([
        { delivery: 'delivered' },
      ]);
      const url = local + '/dashboard/data';
      expect((await fetch(url)).status).toBe(401);
      const response = await fetch(url, {
        headers: { authorization: `Basic ${Buffer.from(`clinic:${password}`).toString('base64')}` },
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain('+1500555');
      expect(text).not.toContain(sid);
      expect(JSON.parse(text).slots).toHaveLength(50);
    } finally {
      server.close();
      database.close();
    }
  });
});
