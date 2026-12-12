import type { AddressInfo } from 'node:net';
import { openDatabase } from '../../src/db/connection.js';
import { SchedulingService } from '../../src/domain/scheduling.js';
import { MockProvider, type AgentProvider } from '../../src/agent/llm.js';
import { createApp } from '../../src/server/app.js';
import { createHttpServer, type ClinicLoopHttpServer } from '../../src/server/http.js';
import { OutboxDispatcher } from '../../src/services/outbox.js';
import { MockSmsTransport } from '../../src/services/twilio-sms.js';
import { DEFAULT_LANGUAGE, BILINGUAL_TAMIL_LOCALES, resolveLanguageConfiguration } from '../../src/config/languages.js';
import { buildSystemPrompt } from '../../src/agent/prompts.js';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';

const savedEnvironment = new Map<string, string | undefined>();
const ENV_KEYS = ['NODE_ENV', 'SKIP_TWILIO_SIGNATURE', 'TWILIO_AUTH_TOKEN', 'TWILIO_PUBLIC_BASE_URL', 'AGENT_MODE', 'OPENAI_API_KEY'];

function useTestEnvironment(): void {
  for (const key of ENV_KEYS) if (!savedEnvironment.has(key)) savedEnvironment.set(key, process.env[key]);
  process.env.NODE_ENV = 'test';
  process.env.SKIP_TWILIO_SIGNATURE = 'true';
  process.env.TWILIO_AUTH_TOKEN = '';
  process.env.TWILIO_PUBLIC_BASE_URL = 'https://clinicloop.example';
  process.env.AGENT_MODE = 'mock';
  delete process.env.OPENAI_API_KEY;
}

/** Mock dispatchers log one line per message; keep test output focused on failures. */
function quietSmsOptions(database: ReturnType<typeof openDatabase>): {
  smsTransport: MockSmsTransport;
  outboxDispatcher: OutboxDispatcher;
} {
  const smsTransport = new MockSmsTransport();
  const outboxDispatcher = new OutboxDispatcher(database, smsTransport, {
    logger: { info: () => undefined, warn: () => undefined },
  });
  return { smsTransport, outboxDispatcher };
}

afterEach(() => {
  for (const [key, value] of savedEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnvironment.clear();
});

async function startServer(server: ClinicLoopHttpServer): Promise<{ url: string; close: () => Promise<void> }> {
  await new Promise<void>((resolve, reject) => {
    server.server.once('error', reject);
    server.server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${address.port}/relay`,
    close: () => new Promise<void>((resolve, reject) => {
      server.server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function connect(url: string, from = '+15005550006'): Promise<WebSocket> {
  const socket = new WebSocket(url, { perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  socket.send(JSON.stringify({
    type: 'setup',
    callSid: `SIM${Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32)}`,
    from,
    customParameters: { source: 'test', shouldNotBeLogged: 'sanitized' },
  }));
  return socket;
}

function receiveText(socket: WebSocket, timeoutMs = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for ConversationRelay text.'));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
    };
    const onMessage = (raw: WebSocket.RawData): void => {
      try {
        const message = JSON.parse(raw.toString()) as { type?: string; token?: string; last?: boolean };
        if (message.type !== 'text' || typeof message.token !== 'string' || message.last !== true) return;
        cleanup();
        resolve(message.token);
      } catch {
        // Ignore non-text frames in the test harness.
      }
    };
    const onError = (error: Error): void => { cleanup(); reject(error); };
    socket.on('message', onMessage);
    socket.once('error', onError);
  });
}

async function prompt(socket: WebSocket, text: string): Promise<string> {
  const response = receiveText(socket);
  socket.send(JSON.stringify({ type: 'prompt', voicePrompt: text, lang: 'en-US', last: true }));
  return response;
}

async function closeSocket(socket: WebSocket, server: ClinicLoopHttpServer): Promise<void> {
  // The client can close before the server records connection_closed. Each test
  // owns one server and one client; subscribe to both before starting the handshake.
  const closed = [socket, ...server.websocketServer.clients]
    .filter((peer) => peer.readyState !== WebSocket.CLOSED)
    .map((peer) => new Promise<void>((resolve) => peer.once('close', () => resolve())));
  if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'test complete');
  await Promise.all(closed);
}

function insertSlot(database: ReturnType<typeof openDatabase>, id: string, start: Date): void {
  const startUtc = start.toISOString();
  database.prepare(`
    INSERT INTO slots (id, appointment_type, starts_at_utc, ends_at_utc, status, created_at_utc)
    VALUES (?, 'general_consultation', ?, ?, 'available', ?)
  `).run(id, startUtc, new Date(start.getTime() + 30 * 60_000).toISOString(), new Date().toISOString());
}

describe('ConversationRelay local integration', () => {
  it('keeps English as the guaranteed language default and gates Tamil bilingual mode behind opt-in and provider verification', () => {
    expect(DEFAULT_LANGUAGE).toBe('en');
    const defaults = resolveLanguageConfiguration({});
    expect(defaults).toMatchObject({
      defaultLanguage: 'en', relayLanguage: 'en-US', bilingualRequested: false,
      bilingualEnabled: false, providerVerificationRequired: false,
    });
    expect(defaults.bilingualLocales).toEqual([]);
    expect(buildSystemPrompt(defaults)).toContain('Optional Tamil/Indian-English bilingual mode is disabled');

    const optedInButUnverified = resolveLanguageConfiguration({ ENABLE_BILINGUAL_TAMIL: 'true' });
    expect(optedInButUnverified).toMatchObject({
      defaultLanguage: 'en', relayLanguage: 'en-US', bilingualRequested: true,
      bilingualEnabled: false, providerVerificationRequired: true,
    });
    expect(buildSystemPrompt(optedInButUnverified)).toContain('Use English only');

    const verified = resolveLanguageConfiguration({
      ENABLE_BILINGUAL_TAMIL: 'true',
      CONVERSATION_RELAY_BILINGUAL_VERIFIED: 'true',
    });
    expect(verified.bilingualEnabled).toBe(true);
    expect(verified.bilingualLocales).toEqual(BILINGUAL_TAMIL_LOCALES);
    expect(buildSystemPrompt(verified)).toContain('ta-IN');
  });

  it('serves valid TwiML and completes booking, exact read-back, cancellation, and waitlist queue locally', async () => {
    useTestEnvironment();
    const database = openDatabase({ databasePath: ':memory:' });
    const now = new Date();
    const slotStart = new Date(now.getTime() + 2 * 86_400_000);
    insertSlot(database, 'integration-slot', slotStart);
    const waitStart = new Date(now.getTime() + 86_400_000).toISOString();
    const waitEnd = new Date(now.getTime() + 7 * 86_400_000).toISOString();
    database.prepare(`
      INSERT INTO waitlist (id, patient_phone_e164, appointment_type, window_start_utc, window_end_utc, sms_consent, status, created_at_utc)
      VALUES ('integration-waitlist', '+15005550007', 'general_consultation', ?, ?, 1, 'waiting', ?)
    `).run(waitStart, waitEnd, new Date(now.getTime() - 60_000).toISOString());

    const scheduling = new SchedulingService(database);
    const app = createApp({ database, scheduling, provider: new MockProvider(), ...quietSmsOptions(database) });
    const server = createHttpServer(app);
    const local = await startServer(server);
    let socket: WebSocket | undefined;
    try {
      const voiceResponse = await fetch(local.url.replace('ws://', 'http://').replace('/relay', '/voice'), { method: 'POST' });
      expect(voiceResponse.status).toBe(200);
      const twiml = await voiceResponse.text();
      expect(twiml).toContain('<Connect>');
      expect(twiml).toContain('<ConversationRelay');
      expect(twiml).toContain('url="wss://clinicloop.example/relay"');
      expect(twiml).toContain('name="timezone" value="Asia/Kolkata"');

      socket = await connect(local.url);
      const bookingReadback = await prompt(socket, 'I want to book a general consultation.');
      expect(bookingReadback).toContain('Please confirm: book a general consultation');
      expect(bookingReadback).toContain('India time');
      expect(bookingReadback).toMatch(/\d{1,2}:\d{2}/);
      expect(database.prepare("SELECT COUNT(*) AS count FROM appointments WHERE status = 'booked'").get()).toEqual({ count: 0 });

      const bookedResponse = await prompt(socket, 'Yes, please.');
      expect(bookedResponse).toContain('is booked for');
      const appointment = database.prepare("SELECT id, slot_id, status FROM appointments WHERE patient_phone_e164 = '+15005550006'").get() as {
        id: string; slot_id: string; status: string;
      };
      expect(appointment.status).toBe('booked');

      const cancellationReadback = await prompt(socket, 'Cancel my appointment.');
      expect(cancellationReadback).toContain('Please confirm: cancel your general consultation');
      expect(cancellationReadback).toContain('Say yes to cancel it');
      expect(database.prepare('SELECT status FROM appointments WHERE id = ?').get(appointment.id)).toEqual({ status: 'booked' });

      const cancelledResponse = await prompt(socket, 'Yes.');
      expect(cancelledResponse).toContain('appointment is cancelled');
      expect(cancelledResponse).not.toContain('waitlist');
      expect(database.prepare('SELECT status FROM appointments WHERE id = ?').get(appointment.id)).toEqual({ status: 'cancelled' });
      expect(database.prepare('SELECT status FROM slots WHERE id = ?').get(appointment.slot_id)).toEqual({ status: 'held' });
      expect(database.prepare("SELECT COUNT(*) AS count FROM waitlist_offers WHERE status = 'queued'").get()).toEqual({ count: 1 });
      expect(database.prepare("SELECT COUNT(*) AS count FROM sms_outbox WHERE message_type = 'waitlist_offer' AND status = 'queued'").get()).toEqual({ count: 1 });

      await closeSocket(socket, server);
      socket = undefined;
      const log = database.prepare('SELECT metadata_json FROM call_logs LIMIT 1').get() as { metadata_json: string };
      const metadata = JSON.parse(log.metadata_json) as { events: Array<{ type: string }> };
      expect(metadata.events.map((event) => event.type)).toEqual(expect.arrayContaining([
        'setup', 'prompt_received', 'turn_completed', 'connection_closed',
      ]));
      expect(log.metadata_json).not.toContain('book a general consultation');
    } finally {
      if (socket) await closeSocket(socket, server);
      await local.close();
      database.close();
    }
  });

  it('requires a fresh read-back after barge-in and moves rather than cancelling', async () => {
    useTestEnvironment();
    const database = openDatabase({ databasePath: ':memory:' });
    insertSlot(database, 'first', new Date(Date.now() + 86_400_000));
    insertSlot(database, 'second', new Date(Date.now() + 2 * 86_400_000));
    const server = createHttpServer(createApp({ database, ...quietSmsOptions(database) }));
    const local = await startServer(server);
    const socket = await connect(local.url);
    try {
      expect(await prompt(socket, 'Any general consultation openings?')).toContain('next opening');
      expect(await prompt(socket, 'Book a general consultation')).toContain('Please confirm');
      socket.send(JSON.stringify({type: 'interrupt', utteranceUntilInterrupt: 'Please confirm'}));
      await prompt(socket, 'Yes');
      expect(database.prepare('SELECT id FROM appointments').all()).toHaveLength(0);
      await prompt(socket, 'Book a general consultation');
      await prompt(socket, 'yes');
      expect(await prompt(socket, 'Reschedule my appointment')).toContain('confirm: move');
      expect(await prompt(socket, 'yes')).toContain('has been moved');
      expect(database.prepare('SELECT slot_id,status FROM appointments').all()).toEqual([{slot_id:'second',status:'booked'}]);
      await prompt(socket, 'Cancel my appointment');
      socket.send(JSON.stringify({type: 'dtmf', digit: '0'}));
      await receiveText(socket);
      await prompt(socket, 'yes');
      expect(database.prepare('SELECT status FROM appointments').get()).toEqual({status:'booked'});
      expect(await prompt(socket,'Waitlist for a vaccination for the next seven days. I consent to SMS offers.')).toContain('join the SMS waitlist');
      expect(database.prepare('SELECT id FROM waitlist').all()).toHaveLength(0);
      expect(await prompt(socket,'yes')).toContain('on the SMS waitlist');
      expect(database.prepare('SELECT sms_consent FROM waitlist').get()).toEqual({sms_consent:1});
      expect(await prompt(socket, 'Check my schedule')).toContain('You are on the waitlist');
      expect(await prompt(socket, 'Leave the waitlist')).toContain('Any booked visit stays in place');
      expect(await prompt(socket, 'yes')).toContain('left the waitlist');
      expect(await prompt(socket, 'When is my appointment?')).toContain('Your next appointment is');
      expect(database.prepare('SELECT status FROM waitlist').get()).toEqual({status:'withdrawn'});
    } finally {
      await closeSocket(socket, server);
      await local.close();
      database.close();
    }
  });

  it('discards an in-flight LLM result on interrupt and accepts the next turn', async () => {
    useTestEnvironment();
    const database = openDatabase({ databasePath: ':memory:' });
    let invocations = 0;
    const slowProvider: AgentProvider = {
      mode: 'mock',
      complete: async (_messages, signal) => {
        invocations += 1;
        if (invocations > 1) return { text: 'Fresh response after interruption.', toolCalls: [] };
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ text: 'STALE response must never be sent.', toolCalls: [] }), 250);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('aborted for test', 'AbortError'));
          }, { once: true });
        });
      },
    };
    const app = createApp({ database, provider: slowProvider, ...quietSmsOptions(database) });
    const server = createHttpServer(app);
    const local = await startServer(server);
    let socket: WebSocket | undefined;
    try {
      socket = await connect(local.url);
      const received: string[] = [];
      socket.on('message', (raw) => {
        try {
          const message = JSON.parse(raw.toString()) as { type?: string; token?: string };
          if (message.type === 'text' && message.token) received.push(message.token);
        } catch { /* ignore */ }
      });
      socket.send(JSON.stringify({ type: 'prompt', voicePrompt: 'Please help me.', last: true }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      socket.send(JSON.stringify({ type: 'interrupt', utteranceUntilInterrupt: 'barge in' }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(received).toEqual([]);

      const fresh = await prompt(socket, 'Continue.');
      expect(fresh).toBe('Fresh response after interruption.');
      expect(received).toContain('Fresh response after interruption.');
      expect(received).not.toContain('STALE response must never be sent.');
      await closeSocket(socket, server);
      socket = undefined;
    } finally {
      if (socket) await closeSocket(socket, server);
      await local.close();
      database.close();
    }
  });

  it('ignores interim prompts and safely handles malformed and unexpected frames', async () => {
    useTestEnvironment();
    const database = openDatabase({ databasePath: ':memory:' });
    const app = createApp({ database, provider: new MockProvider(), ...quietSmsOptions(database) });
    const server = createHttpServer(app);
    const local = await startServer(server);
    let socket: WebSocket | undefined;
    try {
      socket = await connect(local.url);
      socket.send(JSON.stringify({ type: 'prompt', voicePrompt: 'interim words', last: false }));
      const malformedResponse = receiveText(socket);
      socket.send('{');
      expect(await malformedResponse).toContain('could not understand that message');
      const unexpectedResponse = receiveText(socket);
      socket.send(JSON.stringify({ type: 'unknown_type' }));
      expect(await unexpectedResponse).toContain('could not process that message');
      await closeSocket(socket, server);
      socket = undefined;
    } finally {
      if (socket) await closeSocket(socket, server);
      await local.close();
      database.close();
    }
  });
});
