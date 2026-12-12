import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { handleConversationRelayConnection } from '../src/server/conversation-relay.js';
import { reserveSms } from '../src/server/limits.js';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import twilio from 'twilio';
import WebSocket from 'ws';
import { OpenAIProvider, MockProvider } from '../src/agent/llm.js';
import { CallSession } from '../src/agent/call-state.js';
import { openDatabase } from '../src/db/connection.js';
import { extendDemoSchedule } from '../src/db/seed.js';
import { requestedWindow } from '../src/domain/calendar.js';
import { createApp, type ClinicLoopAppContext } from '../src/server/app.js';
import { createHttpServer } from '../src/server/http.js';
import { demoLimits, withinCallBudget } from '../src/server/limits.js';
import { validateRuntime } from '../src/server/runtime.js';
import { buildConversationRelayTwiml } from '../src/server/twiml.js';
import { MockSmsTransport } from '../src/services/twilio-sms.js';
import { createRehearsal } from '../src/simulator/rehearsal.js';

const host = 'https://demo.example.org';
const token = 'unit-test-only-token';
function configure() {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('AGENT_MODE', 'openai');
  vi.stubEnv('DATABASE_PATH', 'data/demo.sqlite');
  vi.stubEnv('SMS_MODE', 'mock');
  vi.stubEnv('TWILIO_PUBLIC_BASE_URL', host);
  vi.stubEnv('TWILIO_AUTH_TOKEN', token);
  vi.stubEnv('SKIP_TWILIO_SIGNATURE', 'false');
}
function application() {
  const database = openDatabase({ databasePath: ':memory:' });
  const app = createApp({ database, provider: new MockProvider(), smsTransport: new MockSmsTransport() });
  return { database, app, ctx: app.locals.clinicLoop as ClinicLoopAppContext };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Voice launch checks', () => {
  it('resolves clinic dates across local and UTC year boundaries', () => {
    expect(requestedWindow('tomorrow morning', new Date('2026-12-31T18:45:00Z'))).toEqual({
      windowStart: '2027-01-01T18:30:00.000Z',
      windowEnd: '2027-01-02T06:30:00.000Z',
    });
    expect(requestedWindow('next week', new Date('2026-12-31T18:45:00Z')).windowStart).toBe(
      '2027-01-03T18:30:00.000Z',
    );
  });
  it('keeps rehearsal sessions isolated and requires fresh confirmation on a correction', async () => {
    const room = await createRehearsal(),
      other = await createRehearsal();
    try {
      await room.ask('Book a follow up tomorrow');
      const original = room.view().rehearsal.answer;
      room.interrupt();
      await room.ask('Actually make that next week');
      const updated = room.view().rehearsal.answer;
      expect(updated).not.toBe(original);
      expect(updated).toContain('confirm: book a follow up');
      await room.ask('repeat');
      expect(room.view().rehearsal.answer).toBe(updated);
      await room.ask('no');
      await room.ask('Cancel my appointment');
      await room.ask('yes');
      expect(room.view().rehearsal.canClaim).toBe(true);
      await room.claim();
      await room.claim();
      expect(room.view().recovered).toBe(1);
      expect(other.view().recovered).toBe(0);
    } finally {
      room.close();
      other.close();
    }
  });
  it('uses the OpenAI SDK to assemble fragmented SSE tool arguments without speaking raw deltas', async () => {
    const delta = (part: unknown, finish: string | null = null) =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`;
    const content =
      delta({
        content: 'unverified words',
        tool_calls: [{ index: 0, id: 'read-1', function: { name: 'check_slots', arguments: '{"limit":' } }],
      }) +
      delta({ tool_calls: [{ index: 0, function: { arguments: '2}' } }] }, 'tool_calls') +
      'data: [DONE]\n\n';
    const fetchStub = vi.fn(
      async () => new Response(content, { headers: { 'content-type': 'text/event-stream' } }),
    );
    vi.stubGlobal('fetch', fetchStub);
    const progress = vi.fn();
    const agent = new OpenAIProvider('local-test-key');
    const result = await agent.complete([], new AbortController().signal, progress);
    expect(result).toEqual({
      text: null,
      toolCalls: [{ id: 'read-1', name: 'check_slots', arguments: '{"limit":2}' }],
    });
    expect(progress).toHaveBeenCalledExactlyOnceWith('check_slots');
    fetchStub.mockResolvedValueOnce(
      new Response(delta({ content: 'I have booked' }) + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    await expect(agent.complete([], new AbortController().signal)).rejects.toThrow('Incomplete model turn');
  });
  it('rejects an unverified voice pair and uses Tamil server readbacks and confirmations when opted in', async () => {
    configure();
    vi.stubEnv('ENABLE_BILINGUAL_TAMIL', 'true');
    expect(buildConversationRelayTwiml('wss://demo.example.org/relay')).not.toContain('<Language');
    vi.stubEnv('CONVERSATION_RELAY_BILINGUAL_VERIFIED', 'true');
    expect(() => validateRuntime()).toThrow(/TAMIL/);
    for (const key of ['TAMIL', 'INDIAN_ENGLISH']) {
      vi.stubEnv(`${key}_STT_PROVIDER`, 'verified');
      vi.stubEnv(`${key}_TTS_PROVIDER`, 'verified');
      vi.stubEnv(`${key}_VOICE`, 'voice');
    }
    expect(buildConversationRelayTwiml('wss://demo.example.org/relay')).toContain('code="ta-IN"');
    const { database, ctx } = application();
    try {
      extendDemoSchedule(database);
      const call = new CallSession({ callSid: 'tamil', fromPhone: '+15005550009' });
      call.tamil = true;
      const ask = (text: string) => ctx.orchestrator.handleTurn(call, text, call.beginTurn().signal);
      expect(await ask('Book a vaccination')).toContain('தடுப்பூசி');
      expect(await ask('ஆம்')).toContain('உறுதி செய்யப்பட்டது');
      expect(await ask('தலைவலி')).toContain('மருத்துவ ஆலோசனை');
    } finally {
      database.close();
    }
  });
  it('refuses live startup with placeholder URLs, mock AI or unsafe configuration', () => {
    configure();
    expect(validateRuntime().production).toBe(true);
    vi.stubEnv('AGENT_MODE', 'auto');
    expect(() => validateRuntime()).toThrow('openai');
    configure();
    vi.stubEnv('TWILIO_PUBLIC_BASE_URL', 'https://example.invalid');
    expect(() => validateRuntime()).toThrow('HTTPS');
    configure();
    vi.stubEnv('SKIP_TWILIO_SIGNATURE', 'true');
    expect(() => validateRuntime()).toThrow('prohibited');
    expect(() => demoLimits({ CALL_MAX_TURNS: '0' })).toThrow('CALL_MAX_TURNS');
  });
  it('accepts a signed voice webhook and WSS upgrade, enforces a turn limit and records caller budgets', async () => {
    configure();
    vi.stubEnv('CALL_MAX_TURNS', '1');
    vi.stubEnv('CALLER_HOURLY_LIMIT', '1');
    const { database, app } = application();
    const { server } = createHttpServer(app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    const sign = (url: string, params: Record<string, string>) => ({
      'x-twilio-signature': twilio.getExpectedTwilioSignature(token, url, params),
    });
    const params = { From: '+15005550009', CallSid: 'CA123' };
    let socket: WebSocket | undefined;
    try {
      const voice = await fetch(`http://${base}/voice`, {
        method: 'POST',
        body: new URLSearchParams(params),
        headers: sign(host + '/voice', params),
      });
      expect(await voice.text()).toContain('wss://demo.example.org/relay');
      socket = new WebSocket(`ws://${base}/relay`, { headers: sign('wss://demo.example.org/relay', {}) });
      await once(socket, 'open');
      socket.send(JSON.stringify({ type: 'setup', callSid: params.CallSid, from: params.From }));
      const prompt = async () => {
        socket!.send(JSON.stringify({ type: 'prompt', last: true, voicePrompt: 'Book' }));
        return JSON.parse((await once(socket!, 'message'))[0].toString()).token;
      };
      expect(await prompt()).toContain('Which appointment');
      expect(await prompt()).toContain('all the turns');
      expect(withinCallBudget(database, params.From, demoLimits())).toBe(false);
      expect(withinCallBudget(database, '+15005550007', demoLimits())).toBe(true);
    } finally {
      if (socket?.readyState === WebSocket.OPEN) {
        socket.close();
        await once(socket, 'close');
      }
      server.close();
      database.close();
    }
  });
  it('issues short-lived browser grants only with dedicated authentication and same origin', async () => {
    configure();
    vi.stubEnv('BROWSER_CALL_PASSWORD', 'only-for-testing-1234');
    vi.stubEnv('TWILIO_ACCOUNT_SID', 'AC' + '1'.repeat(32));
    vi.stubEnv('TWILIO_API_KEY_SID', 'SK' + '2'.repeat(32));
    vi.stubEnv('TWILIO_API_KEY_SECRET', 'test-only-signing-key-1234567890123456789');
    vi.stubEnv('TWILIO_TWIML_APP_SID', 'AP' + '3'.repeat(32));
    vi.stubEnv('CALL_HOURLY_LIMIT', '1');
    const { app, database } = application();
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/call/token`;
      const auth = {
        authorization: 'Basic ' + Buffer.from('judge:only-for-testing-1234').toString('base64'),
      };
      expect((await fetch(url, { method: 'POST' })).status).toBe(401);
      expect((await fetch(url, { method: 'POST', headers: auth })).status).toBe(403);
      const post = () =>
        fetch(url, { method: 'POST', headers: { ...auth, origin: host, 'x-clinicloop-call': 'start' } });
      const response = await post();
      expect(response.status).toBe(200);
      const jwt = ((await response.json()) as { token: string }).token;
      const payload = JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString());
      expect(payload.exp - payload.iat).toBe(90);
      expect(payload.grants.identity).toMatch(/^clinic_\d{12}$/);
      expect(payload.grants.voice.outgoing.application_sid).toBe(process.env.TWILIO_TWIML_APP_SID);
      expect((await post()).status).toBe(429);
      vi.stubEnv('SMS_MODE', 'twilio');
      expect(() => validateRuntime()).toThrow('SMS_MODE=mock');
    } finally {
      server.close();
      database.close();
    }
  });
  it('reprompts after silence, invalidates a pending action, then ends the call', async () => {
    vi.useFakeTimers();
    const { database, ctx } = application();
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
    });
    try {
      extendDemoSchedule(database);
      handleConversationRelayConnection(socket as unknown as WebSocket, {} as IncomingMessage, ctx);
      const send = (frame: unknown) => socket.emit('message', Buffer.from(JSON.stringify(frame)));
      send({ type: 'setup', from: '+15005550009', callSid: 'silent' });
      send({ type: 'prompt', voicePrompt: 'Book a vaccination', last: true });
      await vi.advanceTimersByTimeAsync(40_010);
      expect(socket.send).toHaveBeenCalledWith(expect.stringContaining('still there'), expect.any(Function));
      send({ type: 'prompt', voicePrompt: 'yes', last: true });
      await vi.advanceTimersByTimeAsync(64_010);
      expect(database.prepare('SELECT id FROM appointments').all()).toHaveLength(0);
      expect(socket.close).toHaveBeenCalledWith(1000, 'Call complete');
    } finally {
      socket.emit('close');
      database.close();
    }
  });
  it('reserves SMS attempts across outbox and webhook replies until the UTC day changes', () => {
    const db = openDatabase({ databasePath: ':memory:' });
    try {
      const today = new Date('2026-12-01T23:59:59Z');
      expect(reserveSms(db, today, 1)).toBe(true);
      expect(reserveSms(db, today, 1)).toBe(false);
      expect(reserveSms(db, new Date(today.getTime() + 1000), 1)).toBe(true);
    } finally {
      db.close();
    }
  });
  it('prevents the model from staging a slot it never looked up', async () => {
    const { database, ctx } = application();
    try {
      extendDemoSchedule(database);
      const slotId = database
        .prepare("SELECT id FROM slots WHERE appointment_type='vaccination' LIMIT 1")
        .pluck()
        .get();
      const request = {
        action: 'book',
        slotId,
        appointmentType: 'vaccination',
        appointmentId: '',
        newSlotId: '',
        windowStart: '',
        windowEnd: '',
        smsConsent: false,
      };
      const mock = vi
        .spyOn(MockProvider.prototype, 'complete')
        .mockResolvedValueOnce({
          text: null,
          toolCalls: [{ id: 'bad', name: 'prepare_confirmation', arguments: JSON.stringify(request) }],
        });
      const session = new CallSession({ callSid: 'blind', fromPhone: '+15005550009' });
      expect(await ctx.orchestrator.handleTurn(session, 'book', session.beginTurn().signal)).toContain(
        'check availability',
      );
      expect(session.pendingConfirmation).toBeNull();
      mock.mockRestore();
    } finally {
      database.close();
      vi.restoreAllMocks();
    }
  });
});

describe('Rolling waitlist confirmation', () => {
  const now = '2026-12-12T08:30:45.000Z';
  function setup(start: string, end: string) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(now));
    const database = openDatabase({ databasePath: ':memory:' });
    const app = createApp({
      database,
      smsTransport: new MockSmsTransport(),
      provider: {
        mode: 'gemini',
        async complete() {
          return {
            text: null,
            toolCalls: [
              {
                id: 'wait',
                name: 'prepare_confirmation',
                arguments: JSON.stringify({
                  action: 'join_waitlist',
                  appointmentType: 'general_consultation',
                  slotId: '',
                  appointmentId: '',
                  newSlotId: '',
                  windowStart: start,
                  windowEnd: end,
                  smsConsent: true,
                }),
              },
            ],
          };
        },
      },
    });
    const session = new CallSession({ callSid: 'rolling', fromPhone: '+15005550007' });
    const { orchestrator } = app.locals.clinicLoop as ClinicLoopAppContext;
    const ask = (text: string) => orchestrator.handleTurn(session, text, session.beginTurn().signal);
    return { database, ask, session };
  }
  it.each(['2026-12-11T18:30:00.000Z', now, '2026-12-12T08:31:00.000Z'])(
    'stages only a future interval when the requested start is %s',
    async (start) => {
      const end = '2026-12-19T08:30:45.000Z';
      const { database, ask } = setup(start, end);
      try {
        const readback = await ask('Join the waitlist for the next seven days. I consent to SMS offers.');
        expect(readback).toMatch(/2:03\s*pm/i);
        expect(database.prepare('SELECT id FROM waitlist').get()).toBeUndefined();
        vi.advanceTimersByTime(119000);
        expect(await ask('yes')).toContain('on the SMS waitlist');
        expect(database.prepare('SELECT window_start_utc, window_end_utc FROM waitlist').get()).toEqual({
          window_start_utc: '2026-12-12T08:33:00.000Z',
          window_end_utc: end,
        });
      } finally {
        database.close();
      }
    },
  );
  it.each([now, '2026-12-12T08:31:00.000Z'])(
    'does not extend expired or short windows ending %s',
    async (end) => {
      const { database, ask, session } = setup('2026-12-12T08:00:00.000Z', end);
      try {
        await ask('Join the waitlist. I consent to SMS offers.');
        expect(session.pendingConfirmation).toBeNull();
      } finally {
        database.close();
      }
    },
  );
});
