import { localJudgeAccess, limitJudgeRequests } from '../src/simulator/judge-access.js';
import { it, expect } from 'vitest';
import { createJudgeRoom } from '../src/simulator/judge.js';

it('requires consent and a separate confirmation, then binds the claim to phone B exactly once', async () => {
  const room = createJudgeRoom();
  try {
    const book = () => room.turn('A', 'voice', 'Book a general consultation tomorrow.');
    const yes = () => room.turn('A', 'voice', 'Yes');
    await book();
    await room.turn('A', 'interrupt', 'Interrupt');
    expect((await yes()).slots[0]).toMatchObject({ status: 'available' });
    await book();
    expect((await yes()).slots[0]).toMatchObject({ status: 'booked', ending: '006' });
    const wait = 'Waitlist for a general consultation for the next seven days.';
    await room.turn('B', 'voice', wait);
    expect((await room.turn('B', 'voice', 'yes')).queue).toHaveLength(0);
    await room.turn('B', 'voice', wait + ' I consent to SMS offers.');
    expect((await room.turn('B', 'voice', 'yes')).queue).toHaveLength(1);
    await room.turn('A', 'voice', 'Cancel my appointment.');
    const held = await yes();
    expect(held.slots[0]).toMatchObject({ status: 'held' });
    const code = held.messages.find((m) => m.phone === 'B')?.body.match(/YES [A-F0-9]{8}/)?.[0];
    expect(code).toBeTruthy();
    expect((await room.turn('B', 'sms', 'YES bad')).recovered).toBe(0);
    expect((await room.turn('A', 'sms', code!)).recovered).toBe(0);
    const recovered = await room.turn('B', 'sms', code!);
    expect(recovered.slots[0]).toMatchObject({ status: 'booked', ending: '007' });
    expect(recovered.recovered).toBe(1);
    expect((await room.turn('B', 'sms', code!)).answer).toContain('rejected');
  } finally {
    room.close();
  }
});

it('restricts Gemini WebSockets to direct local browsers on the judge origin', () => {
  const origin = 'http://localhost:3200';
  expect(localJudgeAccess(3200, '::ffff:127.0.0.1', 'localhost:3200', origin)).toBe(true);
  expect(localJudgeAccess(3200, '192.168.1.2', 'localhost:3200', origin)).toBe(false);
  expect(localJudgeAccess(3200, '127.0.0.1', 'localhost:3200', 'https://example.org')).toBe(false);
  expect(localJudgeAccess(3200, '127.0.0.1', 'example.org:3200', 'http://example.org:3200')).toBe(false);
  expect(localJudgeAccess(3200, '127.0.0.1', 'localhost:3200')).toBe(false);
});

it('counts model requests across room resets and never sends SMS to a live provider', async () => {
  const provider = limitJudgeRequests(
    {
      mode: 'gemini',
      async complete() {
        return { text: 'Which appointment type?', toolCalls: [] };
      },
    },
    1,
  );
  const a = createJudgeRoom(provider);
  const b = createJudgeRoom(provider);
  try {
    expect(a.view().agent).toBe('gemini');
    expect((await a.turn('A', 'voice', 'Book an appointment')).answer).toContain('Which appointment');
    expect((await b.turn('B', 'voice', 'Book an appointment')).answer).toContain('quota');
    expect((await b.turn('A', 'sms', 'YES ABCDEF00')).answer).toContain('No matching');
  } finally {
    a.close();
    b.close();
  }
});

it.each(['MOVE', 'PASS'] as const)('keeps B booked until %s, then gives C a real claim', async (command) => {
  const room = createJudgeRoom(undefined, true);
  try {
    await room.turn('A', 'voice', 'Cancel my appointment');
    const held = await room.turn('A', 'voice', 'yes');
    const code = held.messages.find((m) => m.phone === 'B')!.body.match(/MOVE ([A-F0-9]{8})/)![1];
    expect(held.slots[5]).toMatchObject({ ending: '007', status: 'booked' });
    for (const [id, text] of [
      ['C', `${command} ${code}`],
      ['B', `YES ${code}`],
    ] as const) {
      const denied = await room.turn(id, 'sms', text);
      expect(denied.slots[0]).toMatchObject({ status: 'held' });
      expect(denied.slots[5]).toMatchObject({ ending: '007' });
    }
    const handoff = await room.turn('B', 'sms', `${command} ${code}`);
    expect(handoff.recovered).toBe(0);
    expect(handoff.minutesEarlier).toBe(command === 'MOVE' ? 1440 : 0);
    expect(handoff.slots[command === 'MOVE' ? 0 : 5]).toMatchObject({ ending: '007' });
    expect((await room.turn('B', 'sms', `${command} ${code}`)).answer).toContain('rejected');
    const claim = handoff.messages.find((m) => m.phone === 'C')!.body.match(/YES [A-F0-9]{8}/)![0];
    const done = await room.turn('C', 'sms', claim);
    expect(done.slots[command === 'MOVE' ? 5 : 0]).toMatchObject({ ending: '008' });
    expect(done.recovered).toBe(1);
    expect(done.moved).toBe(command === 'MOVE' ? 1 : 0);
    expect(done.queue.length).toBe(command === 'MOVE' ? 0 : 1);
  } finally {
    room.close();
  }
});

it('rejects a move when B has cancelled the original appointment since the offer', async () => {
  const room = createJudgeRoom(undefined, true);
  try {
    await room.turn('A', 'voice', 'Cancel my appointment');
    const held = await room.turn('A', 'voice', 'yes');
    const move = held.messages.find((m) => m.phone === 'B')!.body.match(/MOVE [A-F0-9]{8}/)![0];
    await room.turn('B', 'voice', 'Cancel my appointment');
    await room.turn('B', 'voice', 'yes');
    const stale = await room.turn('B', 'sms', move);
    expect(stale.answer).toContain('rejected');
    expect(stale.moved).toBe(0);
    expect(stale.slots[0]).toMatchObject({ status: 'held' });
  } finally {
    room.close();
  }
});
