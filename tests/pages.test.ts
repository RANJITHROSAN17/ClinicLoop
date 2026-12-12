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
