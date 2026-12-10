export type ClinicLoopErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_PHONE'
  | 'INVALID_TIMESTAMP'
  | 'TIME_WINDOW_INVALID'
  | 'TIME_NOT_FUTURE'
  | 'INVALID_APPOINTMENT_TYPE'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_INVALID'
  | 'CONFIRMATION_EXPIRED'
  | 'CONFIRMATION_USED'
  | 'SLOT_NOT_FOUND'
  | 'SLOT_UNAVAILABLE'
  | 'APPOINTMENT_NOT_FOUND'
  | 'APPOINTMENT_NOT_OWNED'
  | 'APPOINTMENT_NOT_BOOKED'
  | 'WAITLIST_NOT_FOUND'
  | 'WAITLIST_CONSENT_REQUIRED'
  | 'OFFER_NOT_FOUND'
  | 'OFFER_EXPIRED'
  | 'OFFER_INVALID'
  | 'IDEMPOTENCY_CONFLICT'
  | 'DATABASE_CONSTRAINT'
  | 'INTERNAL_ERROR';

export class ClinicLoopError extends Error {
  readonly code: ClinicLoopErrorCode;

  constructor(code: ClinicLoopErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ClinicLoopError';
    this.code = code;
  }
}

export interface ErrorEnvelope {
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

export function asErrorEnvelope(error: unknown): ErrorEnvelope {
  if (error instanceof ClinicLoopError) {
    return { ok: false, error: { code: error.code, message: error.message } };
  }
  return {
    ok: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'The request could not be completed. Please try again or contact clinic staff.',
    },
  };
}
