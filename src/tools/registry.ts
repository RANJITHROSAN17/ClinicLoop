import { asErrorEnvelope, type ErrorEnvelope } from '../domain/errors.js';
import { SchedulingService } from '../domain/scheduling.js';
import { parseToolInput, type ToolName } from './contracts.js';

export interface TrustedToolContext {
  /** Set only from verified Twilio setup/webhook context, never from model arguments. */
  callerPhone?: unknown;
}

export type ToolResult =
  | { ok: true; data: unknown }
  | ErrorEnvelope;

const TOOL_NAMES: readonly ToolName[] = [
  'check_slots',
  'book_appointment',
  'reschedule_appointment',
  'cancel_appointment',
  'join_waitlist',
  'send_confirmation',
  'trigger_waitlist_offer',
];

export function isToolName(value: string): value is ToolName {
  return TOOL_NAMES.includes(value as ToolName);
}

/**
 * Dispatches only the seven allowlisted deterministic tools. Input objects are
 * strict: unknown fields (including clinical details or callerPhone) are rejected.
 */
export class ToolRegistry {
  readonly #scheduling: SchedulingService;

  constructor(scheduling: SchedulingService) {
    this.#scheduling = scheduling;
  }

  async execute(name: string, input: unknown, context: TrustedToolContext = {}): Promise<ToolResult> {
    try {
      if (!isToolName(name)) {
        return { ok: false, error: { code: 'VALIDATION_ERROR', message: 'Requested tool is not registered.' } };
      }
      const parsed = parseToolInput(name, input);
      let data: unknown;
      switch (name) {
        case 'check_slots':
          data = this.#scheduling.checkSlots(parsed as Parameters<SchedulingService['checkSlots']>[0]);
          break;
        case 'book_appointment':
          data = this.#scheduling.bookAppointment(parsed as Parameters<SchedulingService['bookAppointment']>[0], context.callerPhone);
          break;
        case 'reschedule_appointment':
          data = this.#scheduling.rescheduleAppointment(parsed as Parameters<SchedulingService['rescheduleAppointment']>[0], context.callerPhone);
          break;
        case 'cancel_appointment':
          data = this.#scheduling.cancelAppointment(parsed as Parameters<SchedulingService['cancelAppointment']>[0], context.callerPhone);
          break;
        case 'join_waitlist':
          data = this.#scheduling.joinWaitlist(parsed as Parameters<SchedulingService['joinWaitlist']>[0], context.callerPhone);
          break;
        case 'send_confirmation':
          data = this.#scheduling.sendConfirmation(parsed as Parameters<SchedulingService['sendConfirmation']>[0], context.callerPhone);
          break;
        case 'trigger_waitlist_offer':
          data = this.#scheduling.triggerWaitlistOffer(parsed as Parameters<SchedulingService['triggerWaitlistOffer']>[0]);
          break;
      }
      return { ok: true, data };
    } catch (error) {
      return asErrorEnvelope(error);
    }
  }
}
