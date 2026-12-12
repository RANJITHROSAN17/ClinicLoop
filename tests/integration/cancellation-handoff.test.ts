import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../../src/db/connection.js';
import { seedDatabase } from '../../src/db/seed.js';
import { expireWaitlistOffers } from '../../src/domain/waitlist.js';
import { createApp } from '../../src/server/app.js';
import { createHttpServer, type ClinicLoopHttpServer } from '../../src/server/http.js';
import { MockSmsTransport } from '../../src/services/twilio-sms.js';
import { OutboxDispatcher } from '../../src/services/outbox.js';
import { MockProvider } from '../../src/agent/llm.js';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';

const ENV_KEYS = ['NODE_ENV', 'SKIP_TWILIO_SIGNATURE', 'TWILIO_AUTH_TOKEN', 'TWILIO_PUBLIC_BASE_URL', 'AGENT_MODE', 'OPENAI_API_KEY', 'SMS_MODE'];
const savedEnvironment = new Map<string, string | undefined>();
const tempDirs: string[] = [];

function setM4Environment(): void {
  for (const key of ENV_KEYS) if (!savedEnvironment.has(key)) savedEnvironment.set(key, process.env[key]);
  process.env.NODE_ENV = 'test';
  process.env.SKIP_TWILIO_SIGNATURE = 'true';
  process.env.TWILIO_AUTH_TOKEN = '';
  process.env.TWILIO_PUBLIC_BASE_URL = 'https://clinicloop.example';
  process.env.AGENT_MODE = 'mock';
  process.env.SMS_MODE = 'mock';
  delete process.env.OPENAI_API_KEY;
}

afterEach(() => {
  for (const [key, value] of savedEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnvironment.clear();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  database: ReturnType<typeof openDatabase>;
  databasePath: string;
  ownerPhone: string;
  appointmentId: string;
  slotId: string;
  waitlistPhone: string;
  waitlistId: string;
  provider: MockSmsTransport;
  app: ReturnType<typeof createApp>;
  server: ClinicLoopHttpServer;
}

function createSeededFixture(options: { failNextSms?: boolean; secondWaitlist?: boolean } = {}): Fixture {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clinicloop-m4-'));
  tempDirs.push(dir);
  const databasePath = path.join(dir, 'clinicloop.sqlite');
  seedDatabase(databasePath, new Date());
  const database = openDatabase({ databasePath });
  const appointment = database.prepare(`
    SELECT a.id AS appointmentId, a.patient_phone_e164 AS ownerPhone, a.slot_id AS slotId,
           s.appointment_type AS appointmentType, s.starts_at_utc AS startsAtUtc, s.ends_at_utc AS endsAtUtc
    FROM appointments AS a JOIN slots AS s ON s.id = a.slot_id
    WHERE a.status = 'booked' ORDER BY s.starts_at_utc ASC LIMIT 1
  `).get() as { appointmentId: string; ownerPhone: string; slotId: string; appointmentType: string; startsAtUtc: string; endsAtUtc: string };

  // The earliest seeded general-consultation waitlist row shares the seeded caller's
  // number. Withdraw it so the independent seeded waitlist caller receives the offer.
  database.prepare("UPDATE waitlist SET status = 'withdrawn' WHERE patient_phone_e164 = ? AND appointment_type = ? AND status = 'waiting'")
    .run(appointment.ownerPhone, appointment.appointmentType);
  const waiting = database.prepare(`
    SELECT id, patient_phone_e164 FROM waitlist
    WHERE appointment_type = ? AND status = 'waiting' AND sms_consent = 1
      AND window_start_utc < ? AND window_end_utc > ?
    ORDER BY created_at_utc ASC, id ASC LIMIT 1
  `).get(appointment.appointmentType, appointment.endsAtUtc, appointment.startsAtUtc) as { id: string; patient_phone_e164: string } | undefined;
  if (!waiting) throw new Error('The fictional seed did not produce an eligible distinct waitlist caller.');

  if (options.secondWaitlist) {
    const start = new Date(Date.parse(appointment.startsAtUtc) - 60 * 60_000).toISOString();
    const end = new Date(Date.parse(appointment.endsAtUtc) + 3 * 86_400_000).toISOString();
    database.prepare(`
      INSERT INTO waitlist (id, patient_phone_e164, appointment_type, window_start_utc, window_end_utc, sms_consent, status, created_at_utc)
      VALUES ('m4-second-waiter', '+12125550100', ?, ?, ?, 1, 'waiting', ?)
    `).run(appointment.appointmentType, start, end, new Date().toISOString());
  }

  const provider = new MockSmsTransport();
  if (options.failNextSms) provider.failNext();
  // Quiet dispatcher: mock dispatch logs one line per message; assertions cover outcomes.
  const outboxDispatcher = new OutboxDispatcher(database, provider, {
    logger: { info: () => undefined, warn: () => undefined },
  });
  const app = createApp({ database, provider: new MockProvider(), smsTransport: provider, outboxDispatcher });
  const server = createHttpServer(app);
  return {
    database, databasePath, ownerPhone: appointment.ownerPhone, appointmentId: appointment.appointmentId,
    slotId: appointment.slotId, waitlistPhone: waiting.patient_phone_e164, waitlistId: waiting.id,
    provider, app, server,
  };
}

async function listen(server: ClinicLoopHttpServer): Promise<{ wsUrl: string; httpUrl: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve, reject) => {
    server.server.once('error', reject);
    server.server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.server.address() as AddressInfo;
  const host = `127.0.0.1:${address.port}`;
  return {
    wsUrl: `ws://${host}/relay`,
    httpUrl: `http://${host}`,
    close: () => new Promise<void>((resolve, reject) => server.server.close((error) => error ? reject(error) : resolve())),
  };
}

async function connectCaller(wsUrl: string, phone: string): Promise<WebSocket> {
  const socket = new WebSocket(wsUrl, { perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  socket.send(JSON.stringify({
    type: 'setup', callSid: `M4SIM${Math.random().toString(16).slice(2).padEnd(28, '0').slice(0, 28)}`,
    from: phone, customParameters: { source: 'cancellation-handoff-test' },
  }));
  return socket;
}

function nextRelayText(socket: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for Relay text.')); }, 5_000);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
    };
    const onMessage = (raw: WebSocket.RawData): void => {
      try {
        const message = JSON.parse(raw.toString()) as { type?: string; token?: string; last?: boolean };
        if (message.type !== 'text' || message.last !== true || typeof message.token !== 'string') return;
        cleanup();
        resolve(message.token);
      } catch { /* ignore non-JSON frames */ }
    };
    const onError = (error: Error): void => { cleanup(); reject(error); };
    socket.on('message', onMessage);
    socket.once('error', onError);
  });
}

async function callPrompt(socket: WebSocket, text: string): Promise<string> {
  const response = nextRelayText(socket);
  socket.send(JSON.stringify({ type: 'prompt', voicePrompt: text, lang: 'en-US', last: true }));
  return response;
}

async function closeSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
    socket.close(1000, 'M4 integration complete');
  });
}

async function cancelSeededAppointment(fixture: Fixture, wsUrl: string): Promise<{ offerId: string; code: string; outboxId: string; socket: WebSocket }> {
  const socket = await connectCaller(wsUrl, fixture.ownerPhone);
  const readback = await callPrompt(socket, 'Cancel my appointment.');
  expect(readback).toContain('Please confirm: cancel your');
  expect(readback).toContain('Say yes to cancel it');
  const response = await callPrompt(socket, 'Yes.');
  expect(response).toContain('Your appointment is cancelled.');
  const offer = fixture.database.prepare(`
    SELECT o.id AS offerId, m.id AS outboxId, m.body
    FROM waitlist_offers o JOIN sms_outbox m ON m.idempotency_key = 'waitlist-offer:' || o.id
    WHERE o.slot_id = ? ORDER BY o.created_at_utc DESC LIMIT 1
  `).get(fixture.slotId) as { offerId: string; outboxId: string; body: string };
  const codeMatch = /\bYES\s+([A-F0-9]{8})\b/i.exec(offer.body);
  if (!codeMatch?.[1]) throw new Error('The queued offer SMS did not contain a claim code.');
  return { offerId: offer.offerId, code: codeMatch[1].toUpperCase(), outboxId: offer.outboxId, socket };
}

async function postInboundSms(httpUrl: string, input: { from: string; body: string; messageSid?: string; signature?: string }) {
  const form = new URLSearchParams({ From: input.from, Body: input.body, MessageSid: input.messageSid ?? 'SM-M4-TEST' });
  return fetch(`${httpUrl}/sms/inbound`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(input.signature ? { 'x-twilio-signature': input.signature } : {}),
    },
    body: form,
  });
}

async function dispose(fixture: Fixture, local: { close: () => Promise<void> }, socket?: WebSocket): Promise<void> {
  if (socket) await closeSocket(socket);
  await local.close();
  fixture.database.close();
}

describe('M4 cancellation-to-waitlist SMS handoff', () => {
  it('cancels a seeded appointment, dispatches the offer, accepts YES code, and sends a confirmation SMS', async () => {
    setM4Environment();
    const fixture = createSeededFixture();
    const local = await listen(fixture.server);
    let socket: WebSocket | undefined;
    try {
      const cancelled = await cancelSeededAppointment(fixture, local.wsUrl);
      socket = cancelled.socket;
      expect(fixture.database.prepare('SELECT status FROM appointments WHERE id = ?').get(fixture.appointmentId)).toEqual({ status: 'cancelled' });
      expect(fixture.database.prepare('SELECT status FROM slots WHERE id = ?').get(fixture.slotId)).toEqual({ status: 'held' });
      expect(fixture.database.prepare('SELECT status, claim_code_hash FROM waitlist_offers WHERE id = ?').get(cancelled.offerId)).toEqual({
        status: 'queued',
        claim_code_hash: createHash('sha256').update(cancelled.code).digest('hex'),
      });
      expect(fixture.database.prepare('SELECT status, attempt_count, provider_message_sid FROM sms_outbox WHERE id = ?').get(cancelled.outboxId)).toMatchObject({ status: 'queued', attempt_count: 1 });
      const offerSms = fixture.provider.sentMessages.find((message) => message.outboxId === cancelled.outboxId);
      expect(offerSms?.to).toBe(fixture.waitlistPhone);
      expect(offerSms?.body).toContain('Tambaram Care Clinic');
      expect(offerSms?.body).toContain('Asia/Kolkata');
      expect(offerSms?.body).toContain(`YES ${cancelled.code}`);

      const inbound = await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: `  yEs   ${cancelled.code.toLowerCase()}  `, messageSid: 'SM-M4-CLAIM-1' });
      expect(inbound.status).toBe(200);
      expect(await inbound.text()).toContain('<Response/>');
      expect(fixture.database.prepare('SELECT status FROM slots WHERE id = ?').get(fixture.slotId)).toEqual({ status: 'booked' });
      expect(fixture.database.prepare('SELECT status FROM waitlist_offers WHERE id = ?').get(cancelled.offerId)).toEqual({ status: 'accepted' });
      expect(fixture.database.prepare('SELECT status FROM waitlist WHERE id = ?').get(fixture.waitlistId)).toEqual({ status: 'booked' });
      const waitlistAppointment = fixture.database.prepare('SELECT patient_phone_e164, status FROM appointments WHERE slot_id = ? AND status = \'booked\'').get(fixture.slotId) as { patient_phone_e164: string; status: string };
      expect(waitlistAppointment).toEqual({ patient_phone_e164: fixture.waitlistPhone, status: 'booked' });
      const confirmation = fixture.provider.sentMessages.find((message) => message.idempotencyKey === 'sms-claim:SM-M4-CLAIM-1');
      expect(confirmation?.to).toBe(fixture.waitlistPhone);
      expect(confirmation?.body).toContain('confirmed');
      expect(fixture.database.prepare("SELECT message_type, status, attempt_count FROM sms_outbox WHERE idempotency_key = 'sms-claim:SM-M4-CLAIM-1'").get())
        .toMatchObject({ message_type: 'waitlist_accepted', status: 'queued', attempt_count: 1 });
    } finally {
      await dispose(fixture, local, socket);
    }
  });

  it('rejects wrong sender and invalid code without changing offer or slot state', async () => {
    setM4Environment();
    const fixture = createSeededFixture();
    const local = await listen(fixture.server);
    let socket: WebSocket | undefined;
    try {
      const cancelled = await cancelSeededAppointment(fixture, local.wsUrl);
      socket = cancelled.socket;
      const beforeMessages = fixture.provider.sentMessages.length;
      const wrongSender = await postInboundSms(local.httpUrl, { from: '+12125550101', body: `YES ${cancelled.code}` });
      expect(wrongSender.status).toBe(200);
      const invalidCode = await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: 'YES DEADBEEF' });
      expect(invalidCode.status).toBe(200);
      expect(fixture.database.prepare('SELECT status FROM slots WHERE id = ?').get(fixture.slotId)).toEqual({ status: 'held' });
      expect(fixture.database.prepare('SELECT status FROM waitlist_offers WHERE id = ?').get(cancelled.offerId)).toEqual({ status: 'queued' });
      expect(fixture.database.prepare('SELECT COUNT(*) AS count FROM appointments WHERE slot_id = ? AND status = \'booked\'').get(fixture.slotId)).toEqual({ count: 0 });
      expect(fixture.provider.sentMessages).toHaveLength(beforeMessages);
    } finally {
      await dispose(fixture, local, socket);
    }
  });

  it('expires an offer, releases/rolls the slot to the next eligible waitlist caller, and dispatches the replacement', async () => {
    setM4Environment();
    const fixture = createSeededFixture({ secondWaitlist: true });
    const local = await listen(fixture.server);
    let socket: WebSocket | undefined;
    try {
      const cancelled = await cancelSeededAppointment(fixture, local.wsUrl);
      socket = cancelled.socket;
      fixture.database.prepare("UPDATE waitlist_offers SET expires_at_utc = ? WHERE id = ?")
        .run(new Date(Date.now() - 1_000).toISOString(), cancelled.offerId);
      const expiredReply = await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: `YES ${cancelled.code}` });
      expect(expiredReply.status).toBe(200);
      expect(await expiredReply.text()).toContain('expired');
      expect(fixture.database.prepare('SELECT status FROM waitlist_offers WHERE id = ?').get(cancelled.offerId)).toEqual({ status: 'expired' });
      const nextOffer = fixture.database.prepare(`
        SELECT o.id AS id, o.waitlist_id AS waitlistId, o.status, m.status AS smsStatus, w.patient_phone_e164 AS phone
        FROM waitlist_offers o JOIN waitlist w ON w.id = o.waitlist_id
        JOIN sms_outbox m ON m.idempotency_key = 'waitlist-offer:' || o.id
        WHERE o.slot_id = ? AND o.status = 'queued'
      `).get(fixture.slotId) as { id: string; waitlistId: string; status: string; smsStatus: string; phone: string };
      expect(nextOffer.waitlistId).toBe('m4-second-waiter');
      expect(nextOffer).toMatchObject({ status: 'queued', smsStatus: 'queued', phone: '+12125550100' });
      expect(fixture.database.prepare('SELECT status FROM slots WHERE id = ?').get(fixture.slotId)).toEqual({ status: 'held' });
      expect(fixture.database.prepare('SELECT status FROM waitlist WHERE id = ?').get(fixture.waitlistId)).toEqual({ status: 'expired' });
    } finally {
      await dispose(fixture, local, socket);
    }
  });

  it('replies plainly when the sender claims an offer that a prior cleanup already expired', async () => {
    setM4Environment();
    const fixture = createSeededFixture();
    const local = await listen(fixture.server);
    let socket: WebSocket | undefined;
    try {
      const cancelled = await cancelSeededAppointment(fixture, local.wsUrl);
      socket = cancelled.socket;
      // Simulate a concurrent mutation expiring the offer before the SMS reply arrives.
      fixture.database.prepare('UPDATE waitlist_offers SET expires_at_utc = ? WHERE id = ?')
        .run(new Date(Date.now() - 1_000).toISOString(), cancelled.offerId);
      const cleanup = expireWaitlistOffers(fixture.database, new Date());
      expect(cleanup.expiredOfferIds).toContain(cancelled.offerId);
      expect(fixture.database.prepare('SELECT status FROM waitlist_offers WHERE id = ?').get(cancelled.offerId)).toEqual({ status: 'expired' });

      const sentBefore = fixture.provider.sentMessages.length;
      const reply = await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: `YES ${cancelled.code}` });
      expect(reply.status).toBe(200);
      expect(await reply.text()).toContain('expired');
      expect(fixture.database.prepare('SELECT status FROM waitlist_offers WHERE id = ?').get(cancelled.offerId)).toEqual({ status: 'expired' });
      expect(fixture.database.prepare("SELECT COUNT(*) AS count FROM appointments WHERE slot_id = ? AND status = 'booked'").get(fixture.slotId)).toEqual({ count: 0 });
      expect(fixture.provider.sentMessages).toHaveLength(sentBefore);
    } finally {
      await dispose(fixture, local, socket);
    }
  });

  it('rejects duplicate YES replay without creating a second appointment or confirmation SMS', async () => {
    setM4Environment();
    const fixture = createSeededFixture();
    const local = await listen(fixture.server);
    let socket: WebSocket | undefined;
    try {
      const cancelled = await cancelSeededAppointment(fixture, local.wsUrl);
      socket = cancelled.socket;
      const first = await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: `YES ${cancelled.code}`, messageSid: 'SM-M4-REPLAY' });
      expect(first.status).toBe(200);
      const sentCount = fixture.provider.sentMessages.length;
      const replay = await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: `YES ${cancelled.code}`, messageSid: 'SM-M4-REPLAY' });
      expect(replay.status).toBe(200);
      expect(await replay.text()).toContain('already been used');
      expect(fixture.database.prepare('SELECT COUNT(*) AS count FROM appointments WHERE slot_id = ? AND status = \'booked\'').get(fixture.slotId)).toEqual({ count: 1 });
      expect(fixture.provider.sentMessages).toHaveLength(sentCount);
    } finally {
      await dispose(fixture, local, socket);
    }
  });

  it('allows only one winner when two simultaneous YES claims race', async () => {
    setM4Environment();
    const fixture = createSeededFixture();
    const local = await listen(fixture.server);
    let socket: WebSocket | undefined;
    try {
      const cancelled = await cancelSeededAppointment(fixture, local.wsUrl);
      socket = cancelled.socket;
      const requests = await Promise.all([
        postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: `YES ${cancelled.code}`, messageSid: 'SM-M4-RACE-A' }),
        postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: `YES ${cancelled.code}`, messageSid: 'SM-M4-RACE-B' }),
      ]);
      expect(requests.map((response) => response.status)).toEqual([200, 200]);
      expect(fixture.database.prepare('SELECT COUNT(*) AS count FROM appointments WHERE slot_id = ? AND status = \'booked\'').get(fixture.slotId)).toEqual({ count: 1 });
      expect(fixture.database.prepare("SELECT COUNT(*) AS count FROM waitlist_offers WHERE id = ? AND status = 'accepted'").get(cancelled.offerId)).toEqual({ count: 1 });
      expect(fixture.provider.sentMessages.filter((message) => message.idempotencyKey.startsWith('sms-claim:'))).toHaveLength(1);
    } finally {
      await dispose(fixture, local, socket);
    }
  });

  it('marks a failed SMS outbox row failed without rolling back the committed cancellation', async () => {
    setM4Environment();
    const fixture = createSeededFixture({ failNextSms: true });
    const local = await listen(fixture.server);
    let socket: WebSocket | undefined;
    try {
      const cancelled = await cancelSeededAppointment(fixture, local.wsUrl);
      socket = cancelled.socket;
      expect(fixture.database.prepare('SELECT status FROM appointments WHERE id = ?').get(fixture.appointmentId)).toEqual({ status: 'cancelled' });
      expect(fixture.database.prepare('SELECT status FROM slots WHERE id = ?').get(fixture.slotId)).toEqual({ status: 'held' });
      expect(fixture.database.prepare('SELECT status, attempt_count FROM sms_outbox WHERE id = ?').get(cancelled.outboxId)).toEqual({ status: 'failed', attempt_count: 1 });
      expect(fixture.database.prepare("SELECT status, attempt_count FROM sms_outbox WHERE message_type = 'appointment_cancellation'").get()).toMatchObject({ status: 'queued', attempt_count: 1 });
      expect(fixture.database.prepare('SELECT status FROM waitlist_offers WHERE id = ?').get(cancelled.offerId)).toEqual({ status: 'queued' });
      expect(fixture.database.prepare("SELECT COUNT(*) AS count FROM sms_outbox WHERE status = 'failed'").get()).toEqual({ count: 1 });
      expect(fixture.provider.sentMessages.some((message) => message.to === fixture.ownerPhone)).toBe(true);
    } finally {
      await dispose(fixture, local, socket);
    }
  });
});

it('reassigns a hold immediately on sender-bound PASS without reoffering the same slot on replay', async () => {
  setM4Environment();
  const fixture = createSeededFixture({ secondWaitlist: true });
  const local = await listen(fixture.server);
  let socket: WebSocket | undefined;
  try {
    const cancelled = await cancelSeededAppointment(fixture, local.wsUrl);
    socket = cancelled.socket;
    const body = `pass ${cancelled.code}`;
    await postInboundSms(local.httpUrl, { from: fixture.ownerPhone, body });
    const status = () =>
      fixture.database
        .prepare('SELECT status FROM waitlist_offers WHERE id=?')
        .pluck()
        .get(cancelled.offerId);
    expect(status()).toBe('queued');
    await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body });
    await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body });
    expect(status()).toBe('declined');
    expect(
      fixture.database.prepare('SELECT status FROM waitlist WHERE id=?').pluck().get(fixture.waitlistId),
    ).toBe('waiting');
    expect(fixture.provider.sentMessages.filter((m) => m.to === '+12125550100')).toHaveLength(1);
    expect(
      fixture.database
        .prepare("SELECT COUNT(*) FROM waitlist_offers WHERE slot_id=? AND status='queued'")
        .pluck()
        .get(fixture.slotId),
    ).toBe(1);
  } finally {
    await dispose(fixture, local, socket);
  }
});

it('requires MOVE rather than YES at the SMS webhook and preserves the original appointment ID', async () => {
  setM4Environment();
  const fixture = createSeededFixture();
  const db = fixture.database;
  const local = await listen(fixture.server);
  let socket: WebSocket | undefined;
  try {
    const later = db
      .prepare(
        "SELECT id FROM slots WHERE appointment_type='general_consultation' AND status='available' ORDER BY starts_at_utc LIMIT 1",
      )
      .pluck()
      .get();
    db.prepare("UPDATE slots SET status='booked' WHERE id=?").run(later);
    db.prepare(
      `INSERT INTO appointments(id,slot_id,patient_phone_e164,appointment_type,status,created_at_utc,updated_at_utc)
      SELECT 'original',id,?,'general_consultation','booked',created_at_utc,created_at_utc FROM slots WHERE id=?`,
    ).run(fixture.waitlistPhone, later);
    socket = await connectCaller(local.wsUrl, fixture.ownerPhone);
    await callPrompt(socket, 'Cancel my appointment.');
    await callPrompt(socket, 'Yes.');
    const code = fixture.provider.sentMessages
      .find((m) => m.to === fixture.waitlistPhone)!
      .body.match(/MOVE ([A-F0-9]{8})/)![1];
    const booked = () => db.prepare("SELECT slot_id FROM appointments WHERE id='original'").pluck().get();
    await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: `YES ${code}` });
    expect(booked()).toBe(later);
    const moved = await postInboundSms(local.httpUrl, { from: fixture.waitlistPhone, body: `move ${code}` });
    expect(await moved.text()).toContain('<Response/>');
    expect(booked()).toBe(fixture.slotId);
    expect(db.prepare('SELECT status FROM slots WHERE id=?').pluck().get(later)).toBe('available');
    expect(
      db
        .prepare(
          "SELECT count(*) FROM appointments WHERE patient_phone_e164=? AND appointment_type='general_consultation' AND status='booked'",
        )
        .pluck()
        .get(fixture.waitlistPhone),
    ).toBe(1);
  } finally {
    await dispose(fixture, local, socket);
  }
});
