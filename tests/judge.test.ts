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

it('checks return callers independently and clears an unfinished cancellation on a status question', async () => {
  const room = createJudgeRoom(undefined, true);
  try {
    const check = async (id: 'A' | 'B' | 'C') => (await room.turn(id, 'voice', 'Check my schedule.')).answer;
    expect(await check('C')).toContain('no upcoming appointment');
    expect(await check('B')).toContain('Your next appointment');
    await room.turn('A', 'voice', 'Cancel my appointment.');
    const first = await check('A');
    expect((await room.turn('A', 'voice', 'yes')).answer).toContain('no change to confirm');
    expect(await check('A')).toBe(first);
    await room.turn('A', 'voice', 'Cancel my appointment.');
    const offer = await room.turn('A', 'voice', 'yes');
    const move = offer.messages.find((m) => m.phone === 'B')!.body.match(/MOVE [A-F0-9]{8}/)![0];
    expect(await check('B')).toContain('temporary offer');
    expect(await check('B')).not.toContain(move.slice(5));
    await room.turn('B', 'sms', move);
    expect(await check('B')).toEqual(first);
    expect(await check('C')).toContain('temporary offer');
  } finally {
    room.close();
  }
});

it('lets B leave an active waitlist by voice, never cancels B’s appointment, and forwards the hold to C', async () => {
  const room = createJudgeRoom(undefined, true);
  try {
    await room.turn('A', 'voice', 'Cancel my appointment.');
    const offer = await room.turn('A', 'voice', 'yes');
    const move = offer.messages.find((m) => m.phone === 'B')!.body.match(/MOVE [A-F0-9]{8}/)![0];
    const ask = () => room.turn('B', 'voice', 'Take me off the waiting list and keep my appointment.');
    expect((await ask()).answer).toContain('release the current offer');
    expect((await room.turn('B', 'voice', 'no')).queue).toHaveLength(2);
    await ask();
    await room.turn('B', 'interrupt', 'stop');
    expect((await room.turn('B', 'voice', 'yes')).queue).toHaveLength(2);
    await ask();
    const done = await room.turn('B', 'voice', 'yes');
    expect(done.queue).toMatchObject([{ ending: '008', status: 'offered' }]);
    expect(done.messages.some((m) => m.phone === 'C' && m.body.includes('YES'))).toBe(true);
    expect(done.slots[5]).toMatchObject({ ending: '007' });
    expect((await room.turn('B', 'sms', move)).answer).toContain('rejected');
  } finally {
    room.close();
  }
});

it('requires another read-back if a new offer arrived during withdrawal', async () => {
  const room = createJudgeRoom(undefined, true);
  try {
    await room.turn('B', 'voice', 'Leave the waitlist');
    await room.turn('A', 'voice', 'Cancel my appointment.');
    await room.turn('A', 'voice', 'yes');
    const result = await room.turn('B', 'voice', 'yes');
    expect(result.answer).toContain('changed during the call');
    expect(result.queue).toHaveLength(2);
  } finally {
    room.close();
  }
});

it('lets a caller leave before an offer and prevents an appointment cancellation on a mixed request', async () => {
  const room = createJudgeRoom(undefined, true);
  try {
    const ambiguous = await room.turn('B', 'voice', 'Cancel the waitlist and my appointment');
    expect(ambiguous.answer).toContain('no change');
    await room.turn('B', 'voice', 'Leave the waitlist');
    const result = await room.turn('B', 'voice', 'yes');
    expect(result.queue).toHaveLength(1);
    expect(result.slots[5]).toMatchObject({ ending: '007' });
    await room.turn('A', 'voice', 'Cancel my appointment.');
    expect((await room.turn('A', 'voice', 'yes')).queue).toMatchObject([
      { ending: '008', status: 'offered' },
    ]);
  } finally {
    room.close();
  }
});

it('does not propose a 9:30–10 visit when the caller must leave at 9:45', async () => {
  const room = createJudgeRoom();
  try {
    const book = (time: string) =>
      room.turn('A', 'voice', `Book a general consultation tomorrow. I have to leave by ${time} am.`);
    expect((await book('9:45')).answer).toContain('could not find');
    expect((await book('10')).answer).toContain('confirm: book');
  } finally {
    room.close();
  }
});

it('offers both picker days and honors the selected afternoon time in a patient rehearsal', async () => {
  const room = createJudgeRoom(undefined, false, true);
  try {
    expect(room.view().slots).toHaveLength(10);
    const draft = await room.turn('A', 'voice', 'Book a follow-up the day after tomorrow at 2:00 PM.');
    expect(draft.pending).toBe(true);
    expect((await room.turn('A', 'voice', 'Yes')).slots[8]).toMatchObject({
      status: 'booked',
      ending: '006',
    });
  } finally {
    room.close();
  }
});
