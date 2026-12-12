import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { CLINIC_NAME, CLINIC_TIMEZONE } from '../config.js';
import { cachedStatement } from '../db/statements.js';
import { ClinicLoopError } from './errors.js';
import {
  ConfirmationChallengeStore,
  normalizePhoneE164,
  normalizeTimeWindow,
  parseAppointmentType,
  type AppointmentType,
  type ConfirmationAction,
  type ConfirmationTarget,
} from './validation.js';
import {
  acceptWaitlistOffer,
  createNextWaitlistOffer,
  expireWaitlistOffers,
  type AcceptedOffer,
  type WaitlistOfferSummary,
} from './waitlist.js';

export interface SchedulingClock {
  now(): Date;
}

export interface CheckSlotsInput {
  appointmentType: unknown;
  windowStart: unknown;
  windowEnd: unknown;
  limit?: unknown;
}

export interface BookingInput {
  slotId: unknown;
  appointmentType: unknown;
  confirmed: unknown;
  confirmationId: unknown;
}

export interface RescheduleInput {
  appointmentId: unknown;
  newSlotId: unknown;
  confirmed: unknown;
  confirmationId: unknown;
}

export interface CancelInput {
  appointmentId: unknown;
  confirmed: unknown;
  confirmationId: unknown;
}

export interface JoinWaitlistInput {
  appointmentType: unknown;
  windowStart: unknown;
  windowEnd: unknown;
  smsConsent: unknown;
  confirmed: unknown;
  confirmationId: unknown;
}

export type ConfirmationEvent = 'booked' | 'rescheduled' | 'cancelled' | 'waitlist_accepted';

export interface AppointmentResult {
  appointmentId: string;
  slotId: string;
  appointmentType: AppointmentType;
  startsAtUtc: string;
  endsAtUtc: string;
  status: 'booked';
  idempotent?: boolean;
}

export interface CancellationResult {
  appointmentId: string;
  slotId: string;
  status: 'cancelled';
  alreadyCancelled: boolean;
  waitlistOffer: WaitlistOfferSummary | null;
}

export interface RescheduleResult {
  appointmentId: string;
  oldSlotId: string;
  newSlotId: string;
  appointmentType: AppointmentType;
  startsAtUtc: string;
  endsAtUtc: string;
  status: 'booked';
  waitlistOffer: WaitlistOfferSummary | null;
  idempotent?: boolean;
}

interface SlotRow {
  id: string;
  appointment_type: string;
  starts_at_utc: string;
  ends_at_utc: string;
  status: string;
}

interface AppointmentRow {
  id: string;
  slot_id: string;
  patient_phone_e164: string;
  appointment_type: string;
  status: string;
  starts_at_utc: string;
  ends_at_utc: string;
}

// Constructed once per process; Intl.DateTimeFormat instances are expensive to build.
const clinicTimeFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: CLINIC_TIMEZONE,
  weekday: 'short', day: '2-digit', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h12',
});

function formatClinicTime(timestamp: string): string {
  return clinicTimeFormatter.format(new Date(timestamp));
}

function requireId(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length < 1 || value.trim().length > 120) {
    throw new ClinicLoopError('VALIDATION_ERROR', `${name} is required.`);
  }
  return value.trim();
}

function futureSlotStart(timestamp: string, now: Date, name = 'slot'): void {
  if (!Number.isFinite(Date.parse(timestamp)) || Date.parse(timestamp) <= now.getTime()) {
    throw new ClinicLoopError('TIME_NOT_FUTURE', `${name} must be in the future.`);
  }
}

function mapAppointment(row: AppointmentRow): AppointmentResult {
  return {
    appointmentId: row.id,
    slotId: row.slot_id,
    appointmentType: parseAppointmentType(row.appointment_type),
    startsAtUtc: row.starts_at_utc,
    endsAtUtc: row.ends_at_utc,
    status: 'booked',
  };
}

function isConstraintError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error &&
    typeof (error as { code?: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('SQLITE_CONSTRAINT');
}

function slotById(database: Database.Database, slotId: string): SlotRow | undefined {
  return cachedStatement(database, `
    SELECT id, appointment_type, starts_at_utc, ends_at_utc, status
    FROM slots WHERE id = ?
  `).get(slotId) as SlotRow | undefined;
}

function appointmentById(database: Database.Database, appointmentId: string): AppointmentRow | undefined {
  return cachedStatement(database, `
    SELECT a.id, a.slot_id, a.patient_phone_e164, a.appointment_type, a.status,
           s.starts_at_utc, s.ends_at_utc
    FROM appointments AS a JOIN slots AS s ON s.id = a.slot_id
    WHERE a.id = ?
  `).get(appointmentId) as AppointmentRow | undefined;
}

function makeConfirmationInput(
  callerPhone: string,
  action: ConfirmationAction,
  target: ConfirmationTarget,
  confirmed: unknown,
  confirmationId: unknown,
  now: Date,
) {
  return { callerPhone, action, target, confirmed, confirmationId, now };
}

export class SchedulingService {
  readonly database: Database.Database;
  readonly challenges: ConfirmationChallengeStore;
  readonly #clock: SchedulingClock;

  constructor(
    database: Database.Database,
    options: { challenges?: ConfirmationChallengeStore; clock?: SchedulingClock } = {},
  ) {
    this.database = database;
    this.challenges = options.challenges ?? new ConfirmationChallengeStore();
    this.#clock = options.clock ?? { now: () => new Date() };
  }

  /** Issue this only after the exact target has been read back and explicitly confirmed. */
  issueConfirmation(
    callerPhone: unknown,
    action: ConfirmationAction,
    target: ConfirmationTarget,
    options: { now?: Date; ttlMs?: number } = {},
  ): string {
    return this.challenges.issue({ callerPhone, action, target, ...options });
  }

  checkSlots(input: CheckSlotsInput) {
    const now = this.#clock.now();
    const appointmentType = parseAppointmentType(input.appointmentType);
    const { startUtc, endUtc } = normalizeTimeWindow(input.windowStart, input.windowEnd, now);
    const limit = input.limit === undefined ? 10 : Number(input.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
      throw new ClinicLoopError('VALIDATION_ERROR', 'limit must be an integer from 1 to 25.');
    }
    const slots = cachedStatement(this.database, `
      SELECT id AS slotId, appointment_type AS appointmentType,
             starts_at_utc AS startsAtUtc, ends_at_utc AS endsAtUtc, status
      FROM slots
      WHERE appointment_type = ? AND status = 'available'
        AND starts_at_utc > ? AND starts_at_utc >= ? AND ends_at_utc <= ?
      ORDER BY starts_at_utc ASC
      LIMIT ?
    `).all(appointmentType, now.toISOString(), startUtc, endUtc, limit) as Array<{
      slotId: string; appointmentType: AppointmentType; startsAtUtc: string;
      endsAtUtc: string; status: 'available';
    }>;
    return { slots, timezone: CLINIC_TIMEZONE };
  }

  // Check both before read-back and under the write lock. Adjacent visits are allowed.
  assertNoOverlap(phone: string, slot: { starts_at_utc: string; ends_at_utc: string }, exceptId = '') {
    const overlap = this.database.prepare(`
      SELECT 1 FROM appointments a JOIN slots s ON s.id=a.slot_id
      WHERE a.patient_phone_e164=? AND a.status='booked' AND a.id<>?
        AND s.starts_at_utc < ? AND s.ends_at_utc > ? LIMIT 1
    `).get(phone, exceptId, slot.ends_at_utc, slot.starts_at_utc);
    if (overlap) throw new ClinicLoopError('SLOT_UNAVAILABLE', 'That overlaps another appointment. Please choose a different time.');
  }

  bookAppointment(input: BookingInput, trustedCallerPhone: unknown): AppointmentResult {
    const now = this.#clock.now();
    const callerPhone = normalizePhoneE164(trustedCallerPhone);
    const slotId = requireId(input.slotId, 'slotId');
    const appointmentType = parseAppointmentType(input.appointmentType);
    const slot = slotById(this.database, slotId);
    if (!slot) throw new ClinicLoopError('SLOT_NOT_FOUND', 'Appointment slot was not found.');
    if (slot.appointment_type !== appointmentType) {
      throw new ClinicLoopError('VALIDATION_ERROR', 'Requested appointment type does not match the selected slot.');
    }
    futureSlotStart(slot.starts_at_utc, now);

    const existing = this.database.prepare(`
      SELECT a.id, a.slot_id, a.patient_phone_e164, a.appointment_type, a.status,
             s.starts_at_utc, s.ends_at_utc
      FROM appointments AS a JOIN slots AS s ON s.id = a.slot_id
      WHERE a.slot_id = ? AND a.status = 'booked'
    `).get(slotId) as AppointmentRow | undefined;
    if (existing?.patient_phone_e164 === callerPhone) return { ...mapAppointment(existing), idempotent: true };
    if (slot.status !== 'available') throw new ClinicLoopError('SLOT_UNAVAILABLE', 'That appointment slot is not available.');

    const target = { slotId, appointmentType };
    const challenge = makeConfirmationInput(callerPhone, 'book', target, input.confirmed, input.confirmationId, now);
    this.challenges.assertValid(challenge);
    expireWaitlistOffers(this.database, now);

    const appointmentId = randomUUID();
    const nowIso = now.toISOString();
    try {
      const tx = this.database.transaction(() => {
        const slotNow = slotById(this.database, slotId);
        if (!slotNow || slotNow.status !== 'available') {
          throw new ClinicLoopError('SLOT_UNAVAILABLE', 'That appointment slot is no longer available.');
        }
        futureSlotStart(slotNow.starts_at_utc, now);
        this.assertNoOverlap(callerPhone, slotNow);
        const slotUpdate = this.database.prepare("UPDATE slots SET status = 'booked' WHERE id = ? AND status = 'available'").run(slotId);
        if (slotUpdate.changes !== 1) throw new ClinicLoopError('SLOT_UNAVAILABLE', 'That appointment slot is no longer available.');
        this.database.prepare(`
          INSERT INTO appointments (
            id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc
          ) VALUES (?, ?, ?, ?, 'booked', ?, ?)
        `).run(appointmentId, slotId, callerPhone, appointmentType, nowIso, nowIso);
        const booked = appointmentById(this.database, appointmentId);
        if (!booked) throw new ClinicLoopError('INTERNAL_ERROR', 'Appointment could not be loaded after booking.');
        return mapAppointment(booked);
      });
      const result = tx.immediate();
      this.challenges.consume(challenge);
      return result;
    } catch (error) {
      if (isConstraintError(error)) throw new ClinicLoopError('SLOT_UNAVAILABLE', 'That appointment slot is no longer available.', { cause: error });
      throw error;
    }
  }

  rescheduleAppointment(input: RescheduleInput, trustedCallerPhone: unknown): RescheduleResult {
    const now = this.#clock.now();
    const callerPhone = normalizePhoneE164(trustedCallerPhone);
    const appointmentId = requireId(input.appointmentId, 'appointmentId');
    const newSlotId = requireId(input.newSlotId, 'newSlotId');
    const appointment = appointmentById(this.database, appointmentId);
    if (!appointment) throw new ClinicLoopError('APPOINTMENT_NOT_FOUND', 'Appointment was not found.');
    if (appointment.patient_phone_e164 !== callerPhone) throw new ClinicLoopError('APPOINTMENT_NOT_OWNED', 'This appointment does not belong to the caller.');
    if (appointment.status !== 'booked') throw new ClinicLoopError('APPOINTMENT_NOT_BOOKED', 'Only a booked appointment can be rescheduled.');
    if (appointment.slot_id === newSlotId) {
      return {
        appointmentId, oldSlotId: newSlotId, newSlotId, appointmentType: parseAppointmentType(appointment.appointment_type),
        startsAtUtc: appointment.starts_at_utc, endsAtUtc: appointment.ends_at_utc,
        status: 'booked', waitlistOffer: null, idempotent: true,
      };
    }
    futureSlotStart(appointment.starts_at_utc, now, 'Current appointment');
    const newSlot = slotById(this.database, newSlotId);
    if (!newSlot) throw new ClinicLoopError('SLOT_NOT_FOUND', 'New appointment slot was not found.');
    if (newSlot.appointment_type !== appointment.appointment_type) {
      throw new ClinicLoopError('VALIDATION_ERROR', 'A rescheduled slot must keep the same appointment type.');
    }
    futureSlotStart(newSlot.starts_at_utc, now, 'New appointment slot');

    const target = { appointmentId, newSlotId };
    const challenge = makeConfirmationInput(callerPhone, 'reschedule', target, input.confirmed, input.confirmationId, now);
    this.challenges.assertValid(challenge);
    expireWaitlistOffers(this.database, now);

    const tx = this.database.transaction(() => {
      const current = appointmentById(this.database, appointmentId);
      const targetSlot = slotById(this.database, newSlotId);
      if (!current || current.patient_phone_e164 !== callerPhone || current.status !== 'booked') {
        throw new ClinicLoopError('APPOINTMENT_NOT_BOOKED', 'Appointment is no longer available to reschedule.');
      }
      if (!targetSlot || targetSlot.status !== 'available') throw new ClinicLoopError('SLOT_UNAVAILABLE', 'New appointment slot is no longer available.');
      futureSlotStart(targetSlot.starts_at_utc, now, 'New appointment slot');
      this.assertNoOverlap(callerPhone, targetSlot, appointmentId);

      this.database.prepare("UPDATE slots SET status = 'available' WHERE id = ? AND status = 'booked'").run(current.slot_id);
      const targetUpdate = this.database.prepare("UPDATE slots SET status = 'booked' WHERE id = ? AND status = 'available'").run(newSlotId);
      if (targetUpdate.changes !== 1) throw new ClinicLoopError('SLOT_UNAVAILABLE', 'New appointment slot is no longer available.');
      this.database.prepare('UPDATE appointments SET slot_id = ?, updated_at_utc = ? WHERE id = ? AND status = \'booked\'')
        .run(newSlotId, now.toISOString(), appointmentId);
      const releasedSlot = slotById(this.database, current.slot_id);
      const waitlistOffer = releasedSlot ? createNextWaitlistOffer(this.database, releasedSlot, now) : null;
      const updatedAppointment = appointmentById(this.database, appointmentId);
      if (!updatedAppointment) throw new ClinicLoopError('INTERNAL_ERROR', 'Rescheduled appointment could not be loaded.');
      return {
        appointmentId,
        oldSlotId: current.slot_id,
        newSlotId,
        appointmentType: parseAppointmentType(updatedAppointment.appointment_type),
        startsAtUtc: updatedAppointment.starts_at_utc,
        endsAtUtc: updatedAppointment.ends_at_utc,
        status: 'booked' as const,
        waitlistOffer,
      };
    });
    const result = tx.immediate();
    this.challenges.consume(challenge);
    return result;
  }

  cancelAppointment(input: CancelInput, trustedCallerPhone: unknown): CancellationResult {
    const now = this.#clock.now();
    const callerPhone = normalizePhoneE164(trustedCallerPhone);
    const appointmentId = requireId(input.appointmentId, 'appointmentId');
    const appointment = appointmentById(this.database, appointmentId);
    if (!appointment) throw new ClinicLoopError('APPOINTMENT_NOT_FOUND', 'Appointment was not found.');
    if (appointment.patient_phone_e164 !== callerPhone) throw new ClinicLoopError('APPOINTMENT_NOT_OWNED', 'This appointment does not belong to the caller.');
    if (appointment.status === 'cancelled') {
      const existingOffer = this.database.prepare(`
        SELECT o.id AS offerId, o.waitlist_id AS waitlistEntryId, o.slot_id AS slotId,
               o.status, o.expires_at_utc AS expiresAtUtc, m.id AS outboxId
        FROM waitlist_offers AS o
        LEFT JOIN sms_outbox AS m ON m.idempotency_key = 'waitlist-offer:' || o.id
        WHERE o.slot_id = ? ORDER BY o.created_at_utc DESC LIMIT 1
      `).get(appointment.slot_id) as WaitlistOfferSummary | undefined;
      return {
        appointmentId,
        slotId: appointment.slot_id,
        status: 'cancelled',
        alreadyCancelled: true,
        waitlistOffer: existingOffer ?? null,
      };
    }
    if (appointment.status !== 'booked') throw new ClinicLoopError('APPOINTMENT_NOT_BOOKED', 'Only a booked appointment can be cancelled.');
    futureSlotStart(appointment.starts_at_utc, now, 'Appointment');

    const target = { appointmentId };
    const challenge = makeConfirmationInput(callerPhone, 'cancel', target, input.confirmed, input.confirmationId, now);
    this.challenges.assertValid(challenge);
    expireWaitlistOffers(this.database, now);

    const tx = this.database.transaction(() => {
      const current = appointmentById(this.database, appointmentId);
      if (!current || current.patient_phone_e164 !== callerPhone) throw new ClinicLoopError('APPOINTMENT_NOT_OWNED', 'This appointment does not belong to the caller.');
      if (current.status !== 'booked') throw new ClinicLoopError('APPOINTMENT_NOT_BOOKED', 'Appointment is no longer booked.');
      futureSlotStart(current.starts_at_utc, now, 'Appointment');
      const nowIso = now.toISOString();
      const appointmentUpdate = this.database.prepare("UPDATE appointments SET status = 'cancelled', updated_at_utc = ? WHERE id = ? AND status = 'booked'").run(nowIso, appointmentId);
      if (appointmentUpdate.changes !== 1) throw new ClinicLoopError('APPOINTMENT_NOT_BOOKED', 'Appointment is no longer booked.');
      const slotUpdate = this.database.prepare("UPDATE slots SET status = 'available' WHERE id = ? AND status = 'booked'").run(current.slot_id);
      if (slotUpdate.changes !== 1) throw new ClinicLoopError('SLOT_UNAVAILABLE', 'Appointment slot state is inconsistent; no cancellation was committed.');
      const releasedSlot = slotById(this.database, current.slot_id);
      const waitlistOffer = releasedSlot ? createNextWaitlistOffer(this.database, releasedSlot, now) : null;
      return {
        appointmentId,
        slotId: current.slot_id,
        status: 'cancelled' as const,
        alreadyCancelled: false,
        waitlistOffer,
      };
    });
    const result = tx.immediate();
    this.challenges.consume(challenge);
    return result;
  }

  joinWaitlist(input: JoinWaitlistInput, trustedCallerPhone: unknown) {
    const now = this.#clock.now();
    const callerPhone = normalizePhoneE164(trustedCallerPhone);
    const appointmentType = parseAppointmentType(input.appointmentType);
    if (input.smsConsent !== true) throw new ClinicLoopError('WAITLIST_CONSENT_REQUIRED', 'Explicit SMS consent is required to join the waitlist.');
    const { startUtc, endUtc } = normalizeTimeWindow(input.windowStart, input.windowEnd, now, { requireFutureStart: true });
    const target = { appointmentType, windowStartUtc: startUtc, windowEndUtc: endUtc, smsConsent: true };
    const challenge = makeConfirmationInput(callerPhone, 'join_waitlist', target, input.confirmed, input.confirmationId, now);

    const existing = this.database.prepare(`
      SELECT id, status FROM waitlist
      WHERE patient_phone_e164 = ? AND appointment_type = ?
        AND window_start_utc = ? AND window_end_utc = ? AND status IN ('waiting', 'offered')
      ORDER BY created_at_utc ASC LIMIT 1
    `).get(callerPhone, appointmentType, startUtc, endUtc) as { id: string; status: string } | undefined;
    if (existing) return { waitlistId: existing.id, status: existing.status, idempotent: true };
    this.challenges.assertValid(challenge);
    const id = randomUUID();
    const tx = this.database.transaction(() => {
      const duplicate = this.database.prepare(`
        SELECT id, status FROM waitlist
        WHERE patient_phone_e164 = ? AND appointment_type = ?
          AND window_start_utc = ? AND window_end_utc = ? AND status IN ('waiting', 'offered')
        ORDER BY created_at_utc ASC LIMIT 1
      `).get(callerPhone, appointmentType, startUtc, endUtc) as { id: string; status: string } | undefined;
      if (duplicate) return { waitlistId: duplicate.id, status: duplicate.status, idempotent: true };
      this.database.prepare(`
        INSERT INTO waitlist (
          id, patient_phone_e164, appointment_type, window_start_utc, window_end_utc,
          sms_consent, status, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, 1, 'waiting', ?)
      `).run(id, callerPhone, appointmentType, startUtc, endUtc, now.toISOString());
      return { waitlistId: id, status: 'waiting' as const, idempotent: false };
    });
    const result = tx.immediate();
    if (!result.idempotent) this.challenges.consume(challenge);
    return result;
  }

  expireOffers() {
    return expireWaitlistOffers(this.database, this.#clock.now());
  }

  acceptWaitlistOffer(input: { offerId: string; claimCode: string; command?: 'YES' | 'MOVE' }, trustedCallerPhone: unknown): AcceptedOffer {
    return acceptWaitlistOffer(this.database, {
      ...input,
      callerPhone: trustedCallerPhone,
      now: this.#clock.now(),
    });
  }

  sendConfirmation(input: { appointmentId: unknown; event: unknown; idempotencyKey: unknown }, trustedCallerPhone: unknown) {
    const callerPhone = normalizePhoneE164(trustedCallerPhone);
    const appointmentId = requireId(input.appointmentId, 'appointmentId');
    if (!['booked', 'rescheduled', 'cancelled', 'waitlist_accepted'].includes(String(input.event))) {
      throw new ClinicLoopError('VALIDATION_ERROR', 'Confirmation event is not supported.');
    }
    const event = input.event as ConfirmationEvent;
    const idempotencyKey = requireId(input.idempotencyKey, 'idempotencyKey');
    if (idempotencyKey.length > 200 || !/^[A-Za-z0-9:_-]+$/.test(idempotencyKey)) {
      throw new ClinicLoopError('VALIDATION_ERROR', 'idempotencyKey contains unsupported characters or is too long.');
    }
    const appointment = appointmentById(this.database, appointmentId);
    if (!appointment) throw new ClinicLoopError('APPOINTMENT_NOT_FOUND', 'Appointment was not found.');
    if (appointment.patient_phone_e164 !== callerPhone) throw new ClinicLoopError('APPOINTMENT_NOT_OWNED', 'This appointment does not belong to the caller.');
    const messageType = event === 'cancelled' ? 'appointment_cancellation' : event === 'waitlist_accepted' ? 'waitlist_accepted' : 'appointment_confirmation';
    const body = event === 'cancelled'
      ? `${CLINIC_NAME}: your ${appointment.appointment_type.replaceAll('_', ' ')} appointment at ${formatClinicTime(appointment.starts_at_utc)} (${CLINIC_TIMEZONE}) has been cancelled.`
      : `${CLINIC_NAME}: your ${appointment.appointment_type.replaceAll('_', ' ')} appointment is confirmed for ${formatClinicTime(appointment.starts_at_utc)} (${CLINIC_TIMEZONE}).`;
    type ExistingOutbox = { id: string; to_phone_e164: string; message_type: string; body: string; status: string };
    const existing = this.database.prepare('SELECT id, to_phone_e164, message_type, body, status FROM sms_outbox WHERE idempotency_key = ?').get(idempotencyKey) as ExistingOutbox | undefined;
    if (existing) {
      if (existing.to_phone_e164 !== appointment.patient_phone_e164 || existing.message_type !== messageType || existing.body !== body) {
        throw new ClinicLoopError('IDEMPOTENCY_CONFLICT', 'idempotencyKey was already used for a different message.');
      }
      return { outboxId: existing.id, messageStatus: existing.status, idempotent: true };
    }
    const expectedStatus = event === 'cancelled' ? 'cancelled' : 'booked';
    const outboxId = randomUUID();
    const tx = this.database.transaction(() => {
      const collision = this.database.prepare('SELECT id, to_phone_e164, message_type, body, status FROM sms_outbox WHERE idempotency_key = ?').get(idempotencyKey) as ExistingOutbox | undefined;
      if (collision) {
        if (collision.to_phone_e164 !== appointment.patient_phone_e164 || collision.message_type !== messageType || collision.body !== body) {
          throw new ClinicLoopError('IDEMPOTENCY_CONFLICT', 'idempotencyKey was already used for a different message.');
        }
        return { outboxId: collision.id, messageStatus: collision.status, idempotent: true };
      }
      const currentAppointment = appointmentById(this.database, appointmentId);
      if (!currentAppointment || currentAppointment.patient_phone_e164 !== callerPhone) {
        throw new ClinicLoopError('APPOINTMENT_NOT_OWNED', 'This appointment does not belong to the caller.');
      }
      const currentStatus = this.database.prepare('SELECT status FROM appointments WHERE id = ?').get(appointmentId) as { status: string };
      if (currentStatus.status !== expectedStatus) {
        throw new ClinicLoopError('APPOINTMENT_NOT_BOOKED', 'Appointment status does not match the requested confirmation.');
      }
      this.database.prepare(`
        INSERT INTO sms_outbox (
          id, idempotency_key, to_phone_e164, message_type, body, status, attempt_count, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, 'queued', 0, ?)
      `).run(outboxId, idempotencyKey, appointment.patient_phone_e164, messageType, body, this.#clock.now().toISOString());
      return { outboxId, messageStatus: 'queued' as const, idempotent: false };
    });
    return tx.immediate();
  }

  triggerWaitlistOffer(input: { offerId: unknown }) {
    const offerId = requireId(input.offerId, 'offerId');
    this.expireOffers();
    const offer = this.database.prepare(`
      SELECT o.id AS offerId, o.waitlist_id AS waitlistEntryId, o.slot_id AS slotId,
             o.status, o.expires_at_utc AS expiresAtUtc, m.id AS outboxId
      FROM waitlist_offers AS o
      LEFT JOIN sms_outbox AS m ON m.idempotency_key = 'waitlist-offer:' || o.id
      WHERE o.id = ?
    `).get(offerId) as WaitlistOfferSummary | undefined;
    if (!offer) throw new ClinicLoopError('OFFER_NOT_FOUND', 'Waitlist offer was not found.');
    if (offer.status === 'expired' || offer.status === 'declined' || offer.status === 'failed') {
      throw new ClinicLoopError('OFFER_EXPIRED', 'Waitlist offer is no longer active.');
    }
    return { ...offer, dispatchStatus: offer.outboxId ? 'queued' : 'not_queued' };
  }
}
