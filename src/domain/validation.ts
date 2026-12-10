import { randomBytes } from 'node:crypto';
import { ClinicLoopError } from './errors.js';

export const APPOINTMENT_TYPES = [
  'general_consultation',
  'follow_up',
  'vaccination',
] as const;

export type AppointmentType = (typeof APPOINTMENT_TYPES)[number];
export type ConfirmationAction = 'book' | 'reschedule' | 'cancel' | 'join_waitlist';
export type ConfirmationTarget = Readonly<Record<string, string | boolean>>;

const PHONE_PATTERN = /^\+[1-9]\d{7,14}$/;
const RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

export function normalizePhoneE164(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ClinicLoopError('INVALID_PHONE', 'A valid E.164 phone number is required.');
  }
  const normalized = value.trim();
  if (!PHONE_PATTERN.test(normalized)) {
    throw new ClinicLoopError('INVALID_PHONE', 'Phone number must use E.164 format, for example +15005550006.');
  }
  return normalized;
}

export function parseAppointmentType(value: unknown): AppointmentType {
  if (typeof value !== 'string' || !APPOINTMENT_TYPES.includes(value as AppointmentType)) {
    throw new ClinicLoopError('INVALID_APPOINTMENT_TYPE', 'Appointment type is not supported.');
  }
  return value as AppointmentType;
}

export function normalizeRfc3339Utc(value: unknown, fieldName = 'timestamp'): string {
  if (typeof value !== 'string') {
    throw new ClinicLoopError('INVALID_TIMESTAMP', `${fieldName} must be an RFC 3339 timestamp with an explicit UTC offset.`);
  }
  const candidate = value.trim();
  const match = RFC3339_PATTERN.exec(candidate);
  if (!match) {
    throw new ClinicLoopError('INVALID_TIMESTAMP', `${fieldName} must be an RFC 3339 timestamp with an explicit UTC offset.`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? '';
  const zone = match[8];
  const offsetHour = Number(match[10] ?? 0);
  const offsetMinute = Number(match[11] ?? 0);

  if (
    month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59 ||
    offsetHour > 23 || offsetMinute > 59 || (zone !== 'Z' && zone !== 'z' && !match[9]) ||
    (match[9] === '-' && offsetHour === 0 && offsetMinute === 0)
  ) {
    throw new ClinicLoopError('INVALID_TIMESTAMP', `${fieldName} is not a valid RFC 3339 timestamp.`);
  }

  const dateCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    dateCheck.getUTCFullYear() !== year || dateCheck.getUTCMonth() + 1 !== month ||
    dateCheck.getUTCDate() !== day
  ) {
    throw new ClinicLoopError('INVALID_TIMESTAMP', `${fieldName} contains an invalid calendar date.`);
  }

  const milliseconds = fraction ? Number(`0.${fraction}`) * 1000 : 0;
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, second, milliseconds);
  const signedOffsetMinutes = (match[9] === '-' ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  const instant = new Date(localAsUtc - signedOffsetMinutes * 60_000);
  if (Number.isNaN(instant.getTime())) {
    throw new ClinicLoopError('INVALID_TIMESTAMP', `${fieldName} is outside the supported date range.`);
  }
  return instant.toISOString();
}

export function requireFutureTimestamp(
  value: unknown,
  now: Date,
  fieldName = 'timestamp',
): string {
  if (Number.isNaN(now.getTime())) throw new Error('Clock returned an invalid date.');
  const normalized = normalizeRfc3339Utc(value, fieldName);
  if (Date.parse(normalized) <= now.getTime()) {
    throw new ClinicLoopError('TIME_NOT_FUTURE', `${fieldName} must be in the future.`);
  }
  return normalized;
}

export function normalizeTimeWindow(
  startValue: unknown,
  endValue: unknown,
  now: Date,
  options: { requireFutureStart?: boolean } = {},
): { startUtc: string; endUtc: string } {
  const startUtc = normalizeRfc3339Utc(startValue, 'windowStart');
  const endUtc = normalizeRfc3339Utc(endValue, 'windowEnd');
  if (Date.parse(endUtc) <= Date.parse(startUtc)) {
    throw new ClinicLoopError('TIME_WINDOW_INVALID', 'windowEnd must be later than windowStart.');
  }
  if (Date.parse(endUtc) <= now.getTime()) {
    throw new ClinicLoopError('TIME_NOT_FUTURE', 'The requested time window must include future time.');
  }
  if (options.requireFutureStart && Date.parse(startUtc) <= now.getTime()) {
    throw new ClinicLoopError('TIME_NOT_FUTURE', 'windowStart must be in the future.');
  }
  return { startUtc, endUtc };
}

function canonicalTarget(target: ConfirmationTarget): string {
  const entries = Object.entries(target).sort(([left], [right]) => left.localeCompare(right));
  for (const [key, value] of entries) {
    if (!key || (typeof value !== 'string' && typeof value !== 'boolean')) {
      throw new ClinicLoopError('VALIDATION_ERROR', 'Confirmation target is invalid.');
    }
  }
  return JSON.stringify(Object.fromEntries(entries));
}

interface ChallengeRecord {
  callerPhone: string;
  action: ConfirmationAction;
  target: string;
  expiresAtMs: number;
  consumed: boolean;
}

export interface IssueConfirmationInput {
  callerPhone: unknown;
  action: ConfirmationAction;
  target: ConfirmationTarget;
  now?: Date;
  ttlMs?: number;
}

export interface CheckConfirmationInput extends IssueConfirmationInput {
  confirmed: unknown;
  confirmationId: unknown;
}

/**
 * Short-lived, process-local confirmation challenges. Challenges are only issued
 * by server code after a caller has heard the complete action read-back.
 */
export class ConfirmationChallengeStore {
  readonly #records = new Map<string, ChallengeRecord>();
  readonly #defaultTtlMs: number;

  constructor(defaultTtlMs = 5 * 60_000) {
    if (!Number.isInteger(defaultTtlMs) || defaultTtlMs < 1_000 || defaultTtlMs > 30 * 60_000) {
      throw new RangeError('Confirmation challenge TTL must be between 1 second and 30 minutes.');
    }
    this.#defaultTtlMs = defaultTtlMs;
  }

  issue(input: IssueConfirmationInput): string {
    const now = input.now ?? new Date();
    const ttlMs = input.ttlMs ?? this.#defaultTtlMs;
    if (Number.isNaN(now.getTime()) || !Number.isInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 30 * 60_000) {
      throw new ClinicLoopError('VALIDATION_ERROR', 'Confirmation challenge lifetime is invalid.');
    }
    const callerPhone = normalizePhoneE164(input.callerPhone);
    const target = canonicalTarget(input.target);
    this.#purge(now.getTime());

    let confirmationId: string;
    do {
      confirmationId = randomBytes(32).toString('base64url');
    } while (this.#records.has(confirmationId));

    this.#records.set(confirmationId, {
      callerPhone,
      action: input.action,
      target,
      expiresAtMs: now.getTime() + ttlMs,
      consumed: false,
    });
    return confirmationId;
  }

  assertValid(input: CheckConfirmationInput): void {
    const record = this.#getValidRecord(input);
    if (record.consumed) throw new ClinicLoopError('CONFIRMATION_USED', 'This confirmation has already been used.');
  }

  consume(input: CheckConfirmationInput): void {
    const record = this.#getValidRecord(input);
    if (record.consumed) throw new ClinicLoopError('CONFIRMATION_USED', 'This confirmation has already been used.');
    record.consumed = true;
  }

  #getValidRecord(input: CheckConfirmationInput): ChallengeRecord {
    if (input.confirmed !== true) {
      throw new ClinicLoopError('CONFIRMATION_REQUIRED', 'Explicit caller confirmation is required before this change.');
    }
    if (typeof input.confirmationId !== 'string' || input.confirmationId.length < 20) {
      throw new ClinicLoopError('CONFIRMATION_INVALID', 'A valid server-issued confirmation is required.');
    }
    const callerPhone = normalizePhoneE164(input.callerPhone);
    const record = this.#records.get(input.confirmationId);
    if (!record) throw new ClinicLoopError('CONFIRMATION_INVALID', 'Confirmation is missing, invalid, or already consumed.');
    const now = input.now ?? new Date();
    if (Number.isNaN(now.getTime()) || record.expiresAtMs <= now.getTime()) {
      this.#records.delete(input.confirmationId);
      throw new ClinicLoopError('CONFIRMATION_EXPIRED', 'The confirmation expired. Please repeat the read-back and confirm again.');
    }
    if (record.callerPhone !== callerPhone || record.action !== input.action || record.target !== canonicalTarget(input.target)) {
      throw new ClinicLoopError('CONFIRMATION_INVALID', 'Confirmation does not match this caller or requested action.');
    }
    return record;
  }

  #purge(nowMs: number): void {
    for (const [id, record] of this.#records) {
      if (record.expiresAtMs <= nowMs || record.consumed) this.#records.delete(id);
    }
  }
}
