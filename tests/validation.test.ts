import { describe, expect, it } from 'vitest';
import { ClinicLoopError } from '../src/domain/errors.js';
import {
  ConfirmationChallengeStore,
  normalizePhoneE164,
  normalizeRfc3339Utc,
  normalizeTimeWindow,
  parseAppointmentType,
  requireFutureTimestamp,
} from '../src/domain/validation.js';

const NOW = new Date('2026-12-10T12:00:00.000Z');

function expectClinicError(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error(`Expected ClinicLoopError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(ClinicLoopError);
    expect(error).toMatchObject({ code });
  }
}

describe('domain input validation', () => {
  it('trims but otherwise strictly validates E.164 phone numbers', () => {
    expect(normalizePhoneE164('  +15005550006  ')).toBe('+15005550006');
    for (const phone of ['919876543210', '+0123456789', '+1234567', '+12345678x', '+1234567890123456', '']) {
      expectClinicError(() => normalizePhoneE164(phone), 'INVALID_PHONE');
    }
  });

  it('validates supported appointment types', () => {
    expect(parseAppointmentType('general_consultation')).toBe('general_consultation');
    expectClinicError(() => parseAppointmentType('emergency'), 'INVALID_APPOINTMENT_TYPE');
    expectClinicError(() => parseAppointmentType({ type: 'follow_up' }), 'INVALID_APPOINTMENT_TYPE');
  });

  it('normalizes RFC 3339 timestamps into UTC and rejects invalid or ambiguous values', () => {
    expect(normalizeRfc3339Utc('2026-12-11T09:30:00+05:30')).toBe('2026-12-11T04:00:00.000Z');
    expect(normalizeRfc3339Utc('2026-12-11T04:00:00.123456Z')).toBe('2026-12-11T04:00:00.123Z');
    for (const timestamp of [
      '2026-02-30T09:30:00+05:30',
      '2026-12-11T09:30:00',
      '2026-12-11 09:30:00+05:30',
      '2026-12-11T24:00:00Z',
      '2026-12-11T09:30:00-00:00',
      'not-a-date',
    ]) {
      expectClinicError(() => normalizeRfc3339Utc(timestamp), 'INVALID_TIMESTAMP');
    }
  });

  it('rejects past timestamps and windows with no future time or reversed endpoints', () => {
    expect(requireFutureTimestamp('2026-12-11T09:30:00+05:30', NOW)).toBe('2026-12-11T04:00:00.000Z');
    expectClinicError(() => requireFutureTimestamp('2026-12-10T12:00:00Z', NOW), 'TIME_NOT_FUTURE');
    expect(normalizeTimeWindow('2026-12-10T00:00:00+05:30', '2026-12-11T00:00:00+05:30', NOW)).toEqual({
      startUtc: '2026-12-09T18:30:00.000Z', endUtc: '2026-12-10T18:30:00.000Z',
    });
    expectClinicError(() => normalizeTimeWindow('2026-12-10T00:00:00Z', '2026-12-10T11:00:00Z', NOW), 'TIME_NOT_FUTURE');
    expectClinicError(() => normalizeTimeWindow('2026-12-11T00:00:00Z', '2026-12-10T00:00:00Z', NOW), 'TIME_WINDOW_INVALID');
  });
});

describe('confirmation challenge store', () => {
  const target = { slotId: 'slot-1', appointmentType: 'general_consultation' };

  it('requires explicit confirmation and binds a one-time challenge to caller, action, and target', () => {
    const store = new ConfirmationChallengeStore(60_000);
    const confirmationId = store.issue({ callerPhone: '+15005550006', action: 'book', target, now: NOW });
    const valid = {
      callerPhone: '+15005550006', action: 'book' as const, target, confirmed: true,
      confirmationId, now: NOW,
    };
    expect(() => store.assertValid({ ...valid, confirmed: false })).toThrowError(/Explicit caller confirmation/);
    expect(() => store.assertValid({ ...valid, callerPhone: '+15005550007' })).toThrowError(/does not match/);
    expect(() => store.assertValid({ ...valid, target: { slotId: 'slot-2', appointmentType: 'general_consultation' } })).toThrowError(/does not match/);
    expect(() => store.assertValid({ ...valid, action: 'cancel' })).toThrowError(/does not match/);
    expect(() => store.assertValid(valid)).not.toThrow();
    store.consume(valid);
    expectClinicError(() => store.assertValid(valid), 'CONFIRMATION_USED');
  });

  it('rejects missing, forged, and expired challenges', () => {
    const store = new ConfirmationChallengeStore(60_000);
    const common = { callerPhone: '+15005550006', action: 'cancel' as const, target: { appointmentId: 'appt-1' }, confirmed: true };
    expectClinicError(() => store.assertValid({ ...common, confirmationId: 'x'.repeat(40), now: NOW }), 'CONFIRMATION_INVALID');
    const id = store.issue({ ...common, now: NOW, ttlMs: 1_000 });
    expectClinicError(() => store.assertValid({ ...common, confirmationId: id, now: new Date(NOW.getTime() + 1_000) }), 'CONFIRMATION_EXPIRED');
  });
});
