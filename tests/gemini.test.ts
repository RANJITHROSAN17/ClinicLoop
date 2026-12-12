import { afterEach, describe, it, expect, vi } from 'vitest';
import { createAgentProvider } from '../src/agent/llm.js';
import { CallSession } from '../src/agent/call-state.js';
import { openDatabase } from '../src/db/connection.js';
import { extendDemoSchedule } from '../src/db/seed.js';
import { createApp, type ClinicLoopAppContext } from '../src/server/app.js';
import { MockSmsTransport } from '../src/services/twilio-sms.js';

const config = { AGENT_MODE: 'gemini', GEMINI_API_KEY: 'test-key', GEMINI_MODEL: 'models/gemini-test-flash' };
function stream(parts: unknown[], reason = 'STOP') {
  const content = parts
    .map(
      (part, i) =>
        'data: ' +
        JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [part] },
              ...(i === parts.length - 1 ? { finishReason: reason } : {}),
            },
          ],
        }) +
        '\n\n',
    )
    .join('');
  return new Response(content, { headers: { 'content-type': 'text/event-stream' } });
}
afterEach(() => vi.unstubAllGlobals());
describe('Gemini Developer API (offline SDK fixtures)', () => {
  it('requires explicit configuration and does not silently enable Gemini', () => {
    expect(createAgentProvider({ ...config, AGENT_MODE: 'auto' }).mode).toBe('mock');
    expect(() => createAgentProvider({ ...config, GEMINI_API_KEY: '' })).toThrow('GEMINI_API_KEY');
    expect(() => createAgentProvider({ ...config, GEMINI_MODEL: '' })).toThrow('GEMINI_MODEL');
  });
  it('reads slots, preserves signed tool context, then books only after confirmation', async () => {
    const database = openDatabase({ databasePath: ':memory:' });
    try {
      extendDemoSchedule(database);
      const slotId = database
        .prepare("SELECT id FROM slots WHERE appointment_type='vaccination' ORDER BY starts_at_utc")
        .pluck()
        .get();
      const args = {
        appointmentType: 'vaccination',
        windowStart: new Date().toISOString(),
        windowEnd: new Date(Date.now() + 7 * 86400000).toISOString(),
        limit: 2,
      };
      const lookup = { functionCall: { name: 'check_slots', args, id: 'check-1' }, thoughtSignature: 'YWJj' };
      const draft = {
        action: 'book',
        slotId,
        appointmentType: 'vaccination',
        appointmentId: '',
        newSlotId: '',
        windowStart: '',
        windowEnd: '',
        smsConsent: false,
      };
      const fetchStub = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(stream([lookup]))
        .mockResolvedValueOnce(stream([{ functionCall: { name: 'prepare_confirmation', args: draft } }]));
      vi.stubGlobal('fetch', fetchStub);
      const app = createApp({
        database,
        provider: createAgentProvider(config),
        smsTransport: new MockSmsTransport(),
      });
      const { orchestrator } = app.locals.clinicLoop as ClinicLoopAppContext;
      const session = new CallSession({ callSid: 'demo', fromPhone: '+15005550009' });
      const progress = vi.fn();
      const ask = (text: string) =>
        orchestrator.handleTurn(session, text, session.beginTurn().signal, progress);
      expect(await ask('Book a vaccination')).toContain('Please confirm: book');
      expect(progress).toHaveBeenCalledWith('check_slots');
      for (const [, init] of fetchStub.mock.calls) {
        expect(new Headers(init?.headers).has('X-Server-Timeout')).toBe(false);
        expect(init?.signal).toBeTruthy();
      }
      const request = JSON.parse(String(fetchStub.mock.calls[1]![1]!.body));
      expect(request.contents[1].parts[0]).toMatchObject(lookup);
      expect(request.contents[2].parts[0].functionResponse).toMatchObject({
        id: 'check-1',
        name: 'check_slots',
        response: { ok: true },
      });
      expect(JSON.stringify(request)).not.toContain(session.fromPhone);
      expect(request.tools[0].functionDeclarations.map((x: { name: string }) => x.name)).toEqual([
        'check_slots',
        'find_my_appointments',
        'prepare_confirmation',
      ]);
      const [lookupSchema, findSchema, draftSchema] = request.tools[0].functionDeclarations;
      expect(lookupSchema.parameters).toMatchObject({
        type: 'OBJECT',
        properties: { limit: { type: 'INTEGER' }, appointmentType: { type: 'STRING' } },
      });
      expect(lookupSchema).not.toHaveProperty('parametersJsonSchema');
      expect(findSchema).not.toHaveProperty('parameters');
      const types = ['general_consultation', 'follow_up', 'vaccination'];
      expect(lookupSchema.parameters.properties.appointmentType.enum).toEqual(types);
      expect(draftSchema.parameters.properties.appointmentType.enum).toEqual([...types, 'not_applicable']);
      expect(draftSchema.parameters.properties.smsConsent.type).toBe('BOOLEAN');
      expect(draftSchema.parameters.required).toContain('smsConsent');
      expect(database.prepare('SELECT id FROM appointments').all()).toHaveLength(0);
      expect(await ask('yes')).toContain('is booked');
      expect(fetchStub).toHaveBeenCalledTimes(2);
      expect(database.prepare('SELECT slot_id FROM appointments').get()).toEqual({ slot_id: slotId });
    } finally {
      database.close();
    }
  });
  it.each(['cancel', 'reschedule'])('normalizes the unused appointment type for %s', async (action) => {
    const args = { action, appointmentType: 'not_applicable', appointmentId: 'existing' };
    const stub = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(stream([{ functionCall: { name: 'prepare_confirmation', args } }]));
    vi.stubGlobal('fetch', stub);
    const result = await createAgentProvider(config).complete(
      [{ role: 'user', content: action }],
      new AbortController().signal,
    );
    expect(JSON.parse(result.toolCalls[0]!.arguments)).toEqual({ ...args, appointmentType: '' });
  });
  it('streams text, discards incomplete responses and respects caller abort', async () => {
    const stub = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(stream([{ text: 'One ' }, { text: 'question.' }]))
      .mockResolvedValueOnce(stream([{ text: 'Incomplete' }], 'MAX_TOKENS'));
    vi.stubGlobal('fetch', stub);
    const agent = createAgentProvider(config);
    const ctrl = new AbortController();
    const run = () => agent.complete([{ role: 'user', content: 'Hello' }], ctrl.signal);
    expect(await run()).toEqual({ text: 'One question.', toolCalls: [] });
    await expect(run()).rejects.toThrow('Incomplete');
    ctrl.abort();
    await expect(run()).rejects.toMatchObject({ name: 'AbortError' });
    expect(stub).toHaveBeenCalledTimes(2);
  });
  it('accepts an unspecified intermediate finish but still requires a final STOP', async () => {
    const partial = {
      candidates: [{ finishReason: 'FINISH_REASON_UNSPECIFIED', content: { parts: [{ text: 'One' }] } }],
    };
    const stop = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: ' question.' }] } }] };
    const sse = (...chunks: unknown[]) =>
      new Response(chunks.map((chunk) => 'data: ' + JSON.stringify(chunk) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(sse(partial, stop)).mockResolvedValueOnce(sse(partial)),
    );
    const agent = createAgentProvider(config);
    const run = () => agent.complete([{ role: 'user', content: 'Hello' }], new AbortController().signal);
    expect(await run()).toEqual({ text: 'One question.', toolCalls: [] });
    await expect(run()).rejects.toThrow('Incomplete');
  });
  it('does not retry a quota error or fall back to another model', async () => {
    const stub = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('{"error":{"code":429,"message":"limit"}}', { status: 429 }));
    vi.stubGlobal('fetch', stub);
    await expect(
      createAgentProvider(config).complete([{ role: 'user', content: 'Hi' }], new AbortController().signal),
    ).rejects.toMatchObject({ status: 429 });
    expect(stub).toHaveBeenCalledTimes(1);
  });
});
