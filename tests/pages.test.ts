import { stalePages } from '../scripts/version-pages.js';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';

// Exercise the published script with no browser storage, server, or networking globals.
const script = readFileSync(new URL('../pages/simulation.js', import.meta.url), 'utf8');
const createDemo = () => runInNewContext(`${script}\ncreatePagesDemo()`, { Date });
afterEach(() => {
  vi.useRealTimers();
});

it('isolates browser demos and counts only accepted offers', () => {
  const demo = createDemo();
  const other = createDemo();
  expect(demo.turn({ text: 'Cancel my appointment.' }).slots[0].status).toBe('booked');
  expect(demo.turn({ text: 'Yes.' }).slots[0].status).toBe('held');
  expect(demo.view().recovered).toBe(0);
  expect(demo.turn({ action: 'claim' }).slots[0]).toMatchObject({ status: 'booked', ending: '007' });
  expect(demo.turn({ action: 'claim' }).recovered).toBe(1);
  expect(other.view().slots[0].ending).toBe('006');
});

it('does not apply an expired reply to the next recipient', () => {
  vi.useFakeTimers();
  const demo = createDemo();
  demo.turn({ text: 'Cancel my appointment' });
  demo.turn({ text: 'yes' });
  vi.advanceTimersByTime(900000);
  const next = demo.turn({ action: 'claim' });
  expect(next.recovered).toBe(0);
  expect(next.slots[0].status).toBe('held');
  vi.advanceTimersByTime(900000);
  expect(demo.expire()).toBe(true);
  expect(demo.view().slots[0].status).toBe('available');
});

it('drops pending proposals when interrupted', () => {
  const demo = createDemo();
  demo.turn({ text: 'Cancel my appointment' });
  demo.turn({ action: 'interrupt' });
  expect(demo.turn({ text: 'yes' }).slots[0].status).toBe('booked');
});

const roomScript = readFileSync(new URL('../pages/room.js', import.meta.url), 'utf8');
function browserRoom(chain = false) {
  const room = runInNewContext(`${roomScript}\ncreateBrowserRoom(${chain},${!chain})`, {
    Date,
    crypto: globalThis.crypto,
  });
  return (text: string, phone = 'A', mode = 'voice') => room.turn({ phone, mode, text });
}

it('lets a patient choose an exact time, move and cancel with separate confirmation', () => {
  const turn = browserRoom();
  expect(turn('Book a follow-up tomorrow at 2:00 PM.').pending).toBe(true);
  expect(turn('Yes').slots[3].ending).toBe('006');
  expect(turn('Move my follow-up the day after tomorrow at 11:30 AM.').slots[3].ending).toBe('006');
  const moved = turn('Yes');
  expect(moved.slots[3].ending).toBeNull();
  expect(moved.slots[7].ending).toBe('006');
  turn('Cancel my appointment');
  turn('Interrupt', 'A', 'interrupt');
  expect(turn('Yes').slots[7].ending).toBe('006');
  turn('Cancel my appointment');
  expect(turn('Yes').slots[7].ending).toBeNull();
  turn('Join the SMS waitlist');
  expect(turn('Yes').queue).toHaveLength(1);
  turn('Leave the waitlist');
  expect(turn('Yes').queue).toHaveLength(0);
});

it.each(['MOVE', 'PASS'])('simulates sender-bound %s then C recovery on GitHub Pages', (action) => {
  const turn = browserRoom(true);
  turn('Cancel my appointment');
  const held = turn('yes');
  const code = held.messages[0].body.match(/MOVE ([A-F0-9]{8})/)[1];
  expect(turn(`${action} ${code}`, 'A', 'sms').answer).toContain('rejected');
  const handoff = turn(`${action} ${code}`, 'B', 'sms');
  expect(handoff.recovered).toBe(0);
  expect(handoff.moved).toBe(action === 'MOVE' ? 1 : 0);
  const reply = handoff.messages[0].body.match(/YES [A-F0-9]{8}/)[0];
  const result = turn(reply, 'C', 'sms');
  expect(result.slots[action === 'MOVE' ? 5 : 0].ending).toBe('008');
  expect(result.recovered).toBe(1);
  expect(turn(reply, 'C', 'sms').recovered).toBe(1);
});

it('expires a stale patient proposal and a three-caller hold without accepting late replies', () => {
  vi.useFakeTimers();
  const patient = browserRoom(),
    chain = browserRoom(true);
  patient('Book tomorrow');
  chain('Cancel my appointment');
  const held = chain('yes');
  const reply = held.messages[0].body.match(/MOVE [A-F0-9]{8}/)[0];
  vi.advanceTimersByTime(900001);
  expect(patient('Yes').slots[0].status).toBe('available');
  const result = chain(reply, 'B', 'sms');
  expect(result.answer).toContain('rejected');
  expect(result.messages[0].phone).toBe('C');
});

it('keeps cached preview assets in sync with each published interface', () => {
  expect(stalePages(), 'Run npm run pages:version after changing the Pages assets').toEqual([]);
});
