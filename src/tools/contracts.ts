import { ClinicLoopError } from '../domain/errors.js';
import { APPOINTMENT_TYPES, type AppointmentType } from '../domain/validation.js';

export type ToolName =
  | 'check_slots'
  | 'book_appointment'
  | 'reschedule_appointment'
  | 'cancel_appointment'
  | 'join_waitlist'
  | 'send_confirmation'
  | 'trigger_waitlist_offer';

export interface CheckSlotsToolInput {
  appointmentType: AppointmentType;
  windowStart: string;
  windowEnd: string;
  limit?: number;
}

export interface BookAppointmentToolInput {
  slotId: string;
  appointmentType: AppointmentType;
  confirmed: true;
  confirmationId: string;
}

export interface RescheduleAppointmentToolInput {
  appointmentId: string;
  newSlotId: string;
  confirmed: true;
  confirmationId: string;
}

export interface CancelAppointmentToolInput {
  appointmentId: string;
  confirmed: true;
  confirmationId: string;
}

export interface JoinWaitlistToolInput {
  appointmentType: AppointmentType;
  windowStart: string;
  windowEnd: string;
  smsConsent: true;
  confirmed: true;
  confirmationId: string;
}

export interface SendConfirmationToolInput {
  appointmentId: string;
  event: 'booked' | 'rescheduled' | 'cancelled' | 'waitlist_accepted';
  idempotencyKey: string;
}

export interface TriggerWaitlistOfferToolInput {
  offerId: string;
}

export type ToolInput =
  | CheckSlotsToolInput
  | BookAppointmentToolInput
  | RescheduleAppointmentToolInput
  | CancelAppointmentToolInput
  | JoinWaitlistToolInput
  | SendConfirmationToolInput
  | TriggerWaitlistOfferToolInput;

function objectInput(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ClinicLoopError('VALIDATION_ERROR', 'Tool input must be a JSON object.');
  }
  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !allowedKeys.includes(key));
  if (unknownKeys.length > 0) {
    throw new ClinicLoopError('VALIDATION_ERROR', `Unsupported tool input field: ${unknownKeys[0]}.`);
  }
  return record;
}

function requiredString(record: Record<string, unknown>, key: string, maxLength = 200): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > maxLength) {
    throw new ClinicLoopError('VALIDATION_ERROR', `${key} must be a non-empty string of at most ${maxLength} characters.`);
  }
  return value.trim();
}

function requiredTrue(record: Record<string, unknown>, key: string): true {
  if (record[key] !== true) {
    throw new ClinicLoopError(key === 'smsConsent' ? 'WAITLIST_CONSENT_REQUIRED' : 'CONFIRMATION_REQUIRED',
      key === 'smsConsent' ? 'Explicit SMS consent is required.' : 'confirmed must be true before this action.');
  }
  return true;
}

function appointmentType(record: Record<string, unknown>): AppointmentType {
  const value = record.appointmentType;
  if (typeof value !== 'string' || !APPOINTMENT_TYPES.includes(value as AppointmentType)) {
    throw new ClinicLoopError('INVALID_APPOINTMENT_TYPE', 'Appointment type is not supported.');
  }
  return value as AppointmentType;
}

function optionalLimit(record: Record<string, unknown>): number | undefined {
  if (record.limit === undefined) return undefined;
  if (typeof record.limit !== 'number' || !Number.isInteger(record.limit) || record.limit < 1 || record.limit > 25) {
    throw new ClinicLoopError('VALIDATION_ERROR', 'limit must be an integer from 1 to 25.');
  }
  return record.limit;
}

export function parseToolInput(name: ToolName, value: unknown): ToolInput {
  switch (name) {
    case 'check_slots': {
      const record = objectInput(value, ['appointmentType', 'windowStart', 'windowEnd', 'limit']);
      const limit = optionalLimit(record);
      return {
        appointmentType: appointmentType(record),
        windowStart: requiredString(record, 'windowStart'),
        windowEnd: requiredString(record, 'windowEnd'),
        ...(limit === undefined ? {} : { limit }),
      };
    }
    case 'book_appointment': {
      const record = objectInput(value, ['slotId', 'appointmentType', 'confirmed', 'confirmationId']);
      return {
        slotId: requiredString(record, 'slotId', 120),
        appointmentType: appointmentType(record),
        confirmed: requiredTrue(record, 'confirmed'),
        confirmationId: requiredString(record, 'confirmationId', 200),
      };
    }
    case 'reschedule_appointment': {
      const record = objectInput(value, ['appointmentId', 'newSlotId', 'confirmed', 'confirmationId']);
      return {
        appointmentId: requiredString(record, 'appointmentId', 120),
        newSlotId: requiredString(record, 'newSlotId', 120),
        confirmed: requiredTrue(record, 'confirmed'),
        confirmationId: requiredString(record, 'confirmationId', 200),
      };
    }
    case 'cancel_appointment': {
      const record = objectInput(value, ['appointmentId', 'confirmed', 'confirmationId']);
      return {
        appointmentId: requiredString(record, 'appointmentId', 120),
        confirmed: requiredTrue(record, 'confirmed'),
        confirmationId: requiredString(record, 'confirmationId', 200),
      };
    }
    case 'join_waitlist': {
      const record = objectInput(value, ['appointmentType', 'windowStart', 'windowEnd', 'smsConsent', 'confirmed', 'confirmationId']);
      return {
        appointmentType: appointmentType(record),
        windowStart: requiredString(record, 'windowStart'),
        windowEnd: requiredString(record, 'windowEnd'),
        smsConsent: requiredTrue(record, 'smsConsent'),
        confirmed: requiredTrue(record, 'confirmed'),
        confirmationId: requiredString(record, 'confirmationId', 200),
      };
    }
    case 'send_confirmation': {
      const record = objectInput(value, ['appointmentId', 'event', 'idempotencyKey']);
      const event = requiredString(record, 'event');
      if (!['booked', 'rescheduled', 'cancelled', 'waitlist_accepted'].includes(event)) {
        throw new ClinicLoopError('VALIDATION_ERROR', 'Confirmation event is not supported.');
      }
      return {
        appointmentId: requiredString(record, 'appointmentId', 120),
        event: event as SendConfirmationToolInput['event'],
        idempotencyKey: requiredString(record, 'idempotencyKey'),
      };
    }
    case 'trigger_waitlist_offer': {
      const record = objectInput(value, ['offerId']);
      return { offerId: requiredString(record, 'offerId', 120) };
    }
    default: {
      const exhaustive: never = name;
      throw new ClinicLoopError('VALIDATION_ERROR', `Unknown tool: ${String(exhaustive)}.`);
    }
  }
}

export interface OpenAIToolDefinition {
  type: 'function';
  function: {
    name: ToolName;
    description: string;
    strict: true;
    parameters: Record<string, unknown>;
  };
}

const stringSchema = { type: 'string', minLength: 1 };
const confirmSchema = { type: 'boolean', const: true, description: 'Must be true only after exact details were read back and caller explicitly said yes.' };

export const OPENAI_TOOL_DEFINITIONS: readonly OpenAIToolDefinition[] = [
  {
    type: 'function', function: {
      name: 'check_slots', description: 'Find future available clinic appointment slots. Do not include medical or symptom details.', strict: true,
      parameters: { type: 'object', additionalProperties: false, required: ['appointmentType', 'windowStart', 'windowEnd', 'limit'], properties: {
        appointmentType: { type: 'string', enum: [...APPOINTMENT_TYPES] }, windowStart: stringSchema, windowEnd: stringSchema,
        limit: { type: 'integer', minimum: 1, maximum: 25 },
      } },
    },
  },
  {
    type: 'function', function: {
      name: 'book_appointment', description: 'Book a specific available slot only after explicit verbal confirmation.', strict: true,
      parameters: { type: 'object', additionalProperties: false, required: ['slotId', 'appointmentType', 'confirmed', 'confirmationId'], properties: {
        slotId: stringSchema, appointmentType: { type: 'string', enum: [...APPOINTMENT_TYPES] }, confirmed: confirmSchema, confirmationId: stringSchema,
      } },
    },
  },
  {
    type: 'function', function: {
      name: 'reschedule_appointment', description: 'Move a caller-owned booking to a matching available slot after explicit confirmation.', strict: true,
      parameters: { type: 'object', additionalProperties: false, required: ['appointmentId', 'newSlotId', 'confirmed', 'confirmationId'], properties: {
        appointmentId: stringSchema, newSlotId: stringSchema, confirmed: confirmSchema, confirmationId: stringSchema,
      } },
    },
  },
  {
    type: 'function', function: {
      name: 'cancel_appointment', description: 'Cancel a caller-owned future booking after explicit confirmation; may create a waitlist offer.', strict: true,
      parameters: { type: 'object', additionalProperties: false, required: ['appointmentId', 'confirmed', 'confirmationId'], properties: {
        appointmentId: stringSchema, confirmed: confirmSchema, confirmationId: stringSchema,
      } },
    },
  },
  {
    type: 'function', function: {
      name: 'join_waitlist', description: 'Join an opt-in SMS waitlist for a future clinic time window after explicit consent and confirmation.', strict: true,
      parameters: { type: 'object', additionalProperties: false, required: ['appointmentType', 'windowStart', 'windowEnd', 'smsConsent', 'confirmed', 'confirmationId'], properties: {
        appointmentType: { type: 'string', enum: [...APPOINTMENT_TYPES] }, windowStart: stringSchema, windowEnd: stringSchema,
        smsConsent: { type: 'boolean', const: true }, confirmed: confirmSchema, confirmationId: stringSchema,
      } },
    },
  },
  {
    type: 'function', function: {
      name: 'send_confirmation', description: 'Queue an idempotent appointment confirmation SMS for a committed appointment action.', strict: true,
      parameters: { type: 'object', additionalProperties: false, required: ['appointmentId', 'event', 'idempotencyKey'], properties: {
        appointmentId: stringSchema, event: { type: 'string', enum: ['booked', 'rescheduled', 'cancelled', 'waitlist_accepted'] }, idempotencyKey: stringSchema,
      } },
    },
  },
  {
    type: 'function', function: {
      name: 'trigger_waitlist_offer', description: 'Retrieve the queued offer created atomically by a cancellation; does not expose the claim code to the voice agent.', strict: true,
      parameters: { type: 'object', additionalProperties: false, required: ['offerId'], properties: { offerId: stringSchema } },
    },
  },
];
