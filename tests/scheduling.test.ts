import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/connection.js';
import { ClinicLoopError } from '../src/domain/errors.js';
import { SchedulingService } from '../src/domain/scheduling.js';
import { ToolRegistry } from '../src/tools/registry.js';

const NOW = new Date('2026-12-10T12:00:00.000Z');
const CALLER_A = '+15005550006';
const CALLER_B = '+15005550007';

function fixture() {
  const database = openDatabase({ databasePath: ':memory:' });
  const clock = { now: () => new Date(NOW) };
  const service = new SchedulingService(database, { clock });
  return { database, service, clock };
}

function insertSlot(database: ReturnType<typeof openDatabase>, id: string, startsAtUtc: string, status = 'available', type = 'general_consultation') {
  const startMs = Date.parse(startsAtUtc);
  database.prepare(`
    INSERT INTO slots (id, appointment_type, starts_at_utc, ends_at_utc, status, created_at_utc)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, type, startsAtUtc, new Date(startMs + 30 * 60_000).toISOString(), status, NOW.toISOString());
}

function insertBookedAppointment(database: ReturnType<typeof openDatabase>, slotId: string, appointmentId: string, phone = CALLER_A) {
  const slot = database.prepare('SELECT appointment_type FROM slots WHERE id = ?').get(slotId) as { appointment_type: string };
  database.prepare(`
    INSERT INTO appointments (id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc)
    VALUES (?, ?, ?, ?, 'booked', ?, ?)
  `).run(appointmentId, slotId, phone, slot.appointment_type, NOW.toISOString(), NOW.toISOString());
}

function confirmation(service: SchedulingService, caller: string, action: 'book' | 'reschedule' | 'cancel' | 'join_waitlist', target: Record<string, string | boolean>) {
  return service.issueConfirmation(caller, action, target, { now: NOW });
}

function expectCode(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error(`Expected ClinicLoopError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(ClinicLoopError);
    expect(error).toMatchObject({ code });
  }
}

describe('scheduling engine', () => {
  it('books a future slot only with a caller-bound, exact, explicit confirmation', () => {
    const { database, service } = fixture();
    try {
      insertSlot(database, 'slot-a', '2026-12-11T04:00:00.000Z');
      const confirmationId = confirmation(service, CALLER_A, 'book', { slotId: 'slot-a', appointmentType: 'general_consultation' });
      const result = service.bookAppointment({
        slotId: 'slot-a', appointmentType: 'general_consultation', confirmed: true, confirmationId,
      }, CALLER_A);
      expect(result).toMatchObject({ slotId: 'slot-a', appointmentType: 'general_consultation', status: 'booked' });
      expect(database.prepare("SELECT status FROM slots WHERE id = 'slot-a'").get()).toEqual({ status: 'booked' });
      expect(database.prepare("SELECT COUNT(*) AS count FROM appointments WHERE status = 'booked'").get()).toEqual({ count: 1 });

      const idempotent = service.bookAppointment({
        slotId: 'slot-a', appointmentType: 'general_consultation', confirmed: false, confirmationId: '',
      }, CALLER_A);
      expect(idempotent).toMatchObject({ appointmentId: result.appointmentId, idempotent: true });
    } finally {
      database.close();
    }
  });

  it('does not accept missing, forged, expired, mismatched, or false confirmations for new writes', () => {
    const { database, service } = fixture();
    try {
      insertSlot(database, 'slot-a', '2026-12-11T04:00:00.000Z');
      expectCode(() => service.bookAppointment({
        slotId: 'slot-a', appointmentType: 'general_consultation', confirmed: true, confirmationId: 'x'.repeat(40),
      }, CALLER_A), 'CONFIRMATION_INVALID');
      expectCode(() => service.bookAppointment({
        slotId: 'slot-a', appointmentType: 'general_consultation', confirmed: false, confirmationId: 'x'.repeat(40),
      }, CALLER_A), 'CONFIRMATION_REQUIRED');

      const forgedTargetId = confirmation(service, CALLER_A, 'book', { slotId: 'another-slot', appointmentType: 'general_consultation' });
      expectCode(() => service.bookAppointment({
        slotId: 'slot-a', appointmentType: 'general_consultation', confirmed: true, confirmationId: forgedTargetId,
      }, CALLER_A), 'CONFIRMATION_INVALID');

      const expiredId = service.issueConfirmation(CALLER_A, 'book', { slotId: 'slot-a', appointmentType: 'general_consultation' }, {
        now: NOW, ttlMs: 1_000,
      });
      const laterClock = { now: () => new Date(NOW.getTime() + 1_000) };
      const laterService = new SchedulingService(database, { clock: laterClock, challenges: service.challenges });
      expectCode(() => laterService.bookAppointment({
        slotId: 'slot-a', appointmentType: 'general_consultation', confirmed: true, confirmationId: expiredId,
      }, CALLER_A), 'CONFIRMATION_EXPIRED');
      expect(database.prepare("SELECT status FROM slots WHERE id = 'slot-a'").get()).toEqual({ status: 'available' });
    } finally {
      database.close();
    }
  });

  it('prevents double booking under competing attempts', async () => {
    const { database, service } = fixture();
    try {
      insertSlot(database, 'slot-race', '2026-12-11T04:00:00.000Z');
      const idA = confirmation(service, CALLER_A, 'book', { slotId: 'slot-race', appointmentType: 'general_consultation' });
      const idB = confirmation(service, CALLER_B, 'book', { slotId: 'slot-race', appointmentType: 'general_consultation' });
      const outcomes = await Promise.allSettled([
        Promise.resolve().then(() => service.bookAppointment({ slotId: 'slot-race', appointmentType: 'general_consultation', confirmed: true, confirmationId: idA }, CALLER_A)),
        Promise.resolve().then(() => service.bookAppointment({ slotId: 'slot-race', appointmentType: 'general_consultation', confirmed: true, confirmationId: idB }, CALLER_B)),
      ]);
      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
      expect(database.prepare("SELECT COUNT(*) AS count FROM appointments WHERE slot_id = 'slot-race' AND status = 'booked'").get()).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it('rejects past slots, wrong appointment types, and invalid windows; slot lookup is future-only', () => {
    const { database, service } = fixture();
    try {
      insertSlot(database, 'future-a', '2026-12-11T04:00:00.000Z');
      insertSlot(database, 'past-a', '2026-12-10T11:00:00.000Z');
      const id = confirmation(service, CALLER_A, 'book', { slotId: 'past-a', appointmentType: 'general_consultation' });
      expectCode(() => service.bookAppointment({ slotId: 'past-a', appointmentType: 'general_consultation', confirmed: true, confirmationId: id }, CALLER_A), 'TIME_NOT_FUTURE');
      expectCode(() => service.checkSlots({ appointmentType: 'general_consultation', windowStart: '2026-12-10T00:00:00Z', windowEnd: '2026-12-10T11:00:00Z' }), 'TIME_NOT_FUTURE');
      expectCode(() => service.bookAppointment({ slotId: 'future-a', appointmentType: 'vaccination', confirmed: true, confirmationId: 'x'.repeat(40) }, CALLER_A), 'VALIDATION_ERROR');
      const found = service.checkSlots({ appointmentType: 'general_consultation', windowStart: '2026-12-10T00:00:00Z', windowEnd: '2026-12-12T00:00:00Z' });
      expect(found.slots.map((slot) => slot.slotId)).toEqual(['future-a']);
      expect(found.timezone).toBe('Asia/Kolkata');
    } finally {
      database.close();
    }
  });

  it('reschedules atomically and creates a waitlist offer for the released slot', () => {
    const { database, service } = fixture();
    try {
      insertSlot(database, 'old-slot', '2026-12-11T04:00:00.000Z', 'booked');
      insertSlot(database, 'new-slot', '2026-12-12T04:00:00.000Z');
      insertBookedAppointment(database, 'old-slot', 'appointment-a');
      database.prepare(`
        INSERT INTO waitlist (id, patient_phone_e164, appointment_type, window_start_utc, window_end_utc, sms_consent, status, created_at_utc)
        VALUES ('wait-a', '+15005550008', 'general_consultation', '2026-12-11T00:00:00Z', '2026-12-12T00:00:00Z', 1, 'waiting', '2026-12-09T00:00:00Z')
      `).run();
      const confirmationId = confirmation(service, CALLER_A, 'reschedule', { appointmentId: 'appointment-a', newSlotId: 'new-slot' });
      const result = service.rescheduleAppointment({
        appointmentId: 'appointment-a', newSlotId: 'new-slot', confirmed: true, confirmationId,
      }, CALLER_A);
      expect(result).toMatchObject({ oldSlotId: 'old-slot', newSlotId: 'new-slot', waitlistOffer: { status: 'queued' } });
      expect(database.prepare("SELECT status FROM slots WHERE id = 'old-slot'").get()).toEqual({ status: 'held' });
      expect(database.prepare("SELECT status FROM slots WHERE id = 'new-slot'").get()).toEqual({ status: 'booked' });
      expect(database.prepare("SELECT slot_id FROM appointments WHERE id = 'appointment-a'").get()).toEqual({ slot_id: 'new-slot' });
    } finally {
      database.close();
    }
  });

  it('returns consistent tool envelopes and rejects caller-supplied identity or clinical fields', async () => {
    const { database, service } = fixture();
    try {
      insertSlot(database, 'slot-tool', '2026-12-11T04:00:00.000Z');
      const registry = new ToolRegistry(service);
      const success = await registry.execute('check_slots', {
        appointmentType: 'general_consultation', windowStart: '2026-12-10T00:00:00Z',
        windowEnd: '2026-12-12T00:00:00Z', limit: 5,
      });
      expect(success).toMatchObject({ ok: true, data: { slots: [{ slotId: 'slot-tool' }] } });
      const rejected = await registry.execute('join_waitlist', {
        appointmentType: 'general_consultation', windowStart: '2026-12-11T00:00:00Z',
        windowEnd: '2026-12-12T00:00:00Z', smsConsent: true, confirmed: true,
        confirmationId: 'x'.repeat(40), callerPhone: CALLER_A, symptoms: 'sensitive data',
      }, { callerPhone: CALLER_A });
      expect(rejected).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
      const unknown = await registry.execute('unknown_tool', {});
      expect(unknown).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
    } finally {
      database.close();
    }
  });
});

it('only returns visits scheduled to finish by the caller’s deadline', () => {
  const { database, service } = fixture();
  try {
    insertSlot(database, 'first', '2026-12-11T04:00:00.000Z');
    const openings = (windowEnd: string) =>
      service.checkSlots({
        appointmentType: 'general_consultation',
        windowStart: '2026-12-11T04:00:00Z',
        windowEnd,
      }).slots;
    expect(openings('2026-12-11T04:29:59Z')).toHaveLength(0);
    expect(openings('2026-12-11T04:30:00Z')).toHaveLength(1);
  } finally {
    database.close();
  }
});

it('checks caller conflicts under the write lock on booking and rescheduling, but permits adjacent visits', () => {
  const { database, service } = fixture();
  try {
    insertSlot(database, 'existing', '2026-12-11T04:00:00.000Z', 'booked', 'follow_up');
    insertSlot(database, 'later', '2026-12-12T04:00:00.000Z', 'booked');
    insertSlot(database, 'overlap', '2026-12-11T04:15:00.000Z');
    insertSlot(database, 'adjacent', '2026-12-11T04:30:00.000Z');
    const book = (slotId: string) => {
      const target = { slotId, appointmentType: 'general_consultation' };
      return { ...target, confirmed: true, confirmationId: confirmation(service, CALLER_A, 'book', target) };
    };
    const target = { appointmentId: 'visit', newSlotId: 'overlap' };
    const reschedule = {
      ...target,
      confirmed: true,
      confirmationId: confirmation(service, CALLER_A, 'reschedule', target),
    };
    const attempt = book('overlap');
    insertBookedAppointment(database, 'later', 'visit');
    insertBookedAppointment(database, 'existing', 'other');
    expectCode(() => service.bookAppointment(attempt, CALLER_A), 'SLOT_UNAVAILABLE');
    expectCode(() => service.rescheduleAppointment(reschedule, CALLER_A), 'SLOT_UNAVAILABLE');
    expect(database.prepare("SELECT slot_id FROM appointments WHERE id='visit'").pluck().get()).toBe('later');
    expect(service.bookAppointment(book('adjacent'), CALLER_A).status).toBe('booked');
  } finally {
    database.close();
  }
});
