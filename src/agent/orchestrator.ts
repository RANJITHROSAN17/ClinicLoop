import { normalizeTimeWindow, parseAppointmentType, type AppointmentType, type ConfirmationAction } from '../domain/validation.js';
import { ClinicLoopError, asErrorEnvelope } from '../domain/errors.js';
import { SchedulingService } from '../domain/scheduling.js';
import { ToolRegistry, type ToolResult } from '../tools/registry.js';
import { cachedStatement } from '../db/statements.js';
import type { AgentChatMessage, CallSession, LlmToolCall, PendingAction } from './call-state.js';
import type { AgentProvider } from './llm.js';
import { CLINIC_TIMEZONE } from '../config.js';
import type { OutboxDispatcher } from '../services/outbox.js';

const MAX_TURN_CHARS = 2_000;
const MAX_TOOL_ROUNDS = 6;
const PENDING_CONFIRMATION_TTL_MS = 2 * 60_000;
const STAFF_FALLBACK = 'I can only help with clinic administration, not medical questions. Please contact clinic staff or an appropriate medical professional. You do not need to share health details with me.';

interface ProposalArgs {
  action: 'book' | 'cancel' | 'reschedule' | 'join_waitlist';
  slotId: string;
  appointmentType: string;
  appointmentId: string;
  newSlotId: string;
  windowStart: string;
  windowEnd: string;
  smsConsent: boolean;
}

interface SlotRow {
  id: string;
  appointment_type: string;
  starts_at_utc: string;
  ends_at_utc: string;
  status: string;
}

interface AppointmentRow extends SlotRow {
  appointment_id: string;
  patient_phone_e164: string;
  appointment_status: string;
}

// Constructed once per process; Intl.DateTimeFormat instances are expensive to build.
const clinicReadbackFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: CLINIC_TIMEZONE,
  weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  hour: 'numeric', minute: '2-digit', hourCycle: 'h12',
});

function localDateTime(timestamp: string): string {
  return clinicReadbackFormatter.format(new Date(timestamp));
}

function normalizeSpeech(text: string): string {
  return text.toLowerCase().trim().replace(/[’']/g, '').replace(/[.!?,;:]+/g, '').replace(/\s+/g, ' ');
}

function isAffirmative(text: string): boolean {
  return /^(yes|yes please|yes i confirm|i confirm|i agree|correct|that is correct|thats correct|thats right|go ahead|please do|confirm|yep|yeah)$/.test(normalizeSpeech(text));
}

function isNegative(text: string): boolean {
  return /^(no|no thanks|no thank you|not now|dont do that|do not do that|cancel that)$/.test(normalizeSpeech(text));
}

function requestsMedicalHelp(text: string): boolean {
  return /\b(symptom|symptoms|diagnos\w*|treat\w*|medication|medicine|dosage|dose|prescription|pain|fever|cough|rash|dizz\w*|vomit\w*|bleed\w*|chest pain|allerg\w*|blood pressure|sugar level|diabetes|hypertension|asthma|pregnan\w*|what should i take|is this serious|what is wrong with me)\b/i.test(text);
}

function unsafeMedicalOutput(text: string): boolean {
  return /\b(you should take|take \w+ for|increase your dose|decrease your dose|diagnos\w* you with|you have \w+ disease|prescribe\w*|dosage should be|treatment plan)\b/i.test(text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseProposalArgs(raw: string): ProposalArgs {
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new ClinicLoopError('VALIDATION_ERROR', 'The proposed action was not valid JSON.'); }
  if (!isRecord(value)) throw new ClinicLoopError('VALIDATION_ERROR', 'The proposed action must be an object.');
  const allowed = ['action', 'slotId', 'appointmentType', 'appointmentId', 'newSlotId', 'windowStart', 'windowEnd', 'smsConsent'];
  if (Object.keys(value).some((key) => !allowed.includes(key)) || allowed.some((key) => !(key in value))) {
    throw new ClinicLoopError('VALIDATION_ERROR', 'The proposed action has missing or unexpected fields.');
  }
  const fields = ['slotId', 'appointmentType', 'appointmentId', 'newSlotId', 'windowStart', 'windowEnd'] as const;
  for (const field of fields) {
    if (typeof value[field] !== 'string') throw new ClinicLoopError('VALIDATION_ERROR', 'The proposed action contains an invalid field.');
  }
  if (typeof value.smsConsent !== 'boolean') throw new ClinicLoopError('VALIDATION_ERROR', 'SMS consent must be explicit.');
  if (!['book', 'cancel', 'reschedule', 'join_waitlist'].includes(String(value.action))) {
    throw new ClinicLoopError('VALIDATION_ERROR', 'The proposed action is not supported.');
  }
  return value as unknown as ProposalArgs;
}

function toolCallMessage(toolCalls: LlmToolCall[]): AgentChatMessage {
  return { role: 'assistant', content: null, tool_calls: toolCalls };
}

function parseToolEnvelope(result: ToolResult): string {
  return JSON.stringify(result);
}

export interface OrchestratorOptions {
  clock?: () => Date;
  outboxDispatcher?: OutboxDispatcher;
}

export class AgentOrchestrator {
  readonly #scheduling: SchedulingService;
  readonly #registry: ToolRegistry;
  readonly #provider: AgentProvider;
  readonly #clock: () => Date;
  readonly #outboxDispatcher: OutboxDispatcher | undefined;

  constructor(
    scheduling: SchedulingService,
    registry: ToolRegistry,
    provider: AgentProvider,
    options: OrchestratorOptions = {},
  ) {
    this.#scheduling = scheduling;
    this.#registry = registry;
    this.#provider = provider;
    this.#clock = options.clock ?? (() => new Date());
    this.#outboxDispatcher = options.outboxDispatcher;
  }

  async handleTurn(session: CallSession, utterance: string, signal: AbortSignal): Promise<string> {
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    const text = utterance.trim();
    if (!text || text.length > MAX_TURN_CHARS) return 'Sorry, I did not catch that. Please say a shorter request.';
    if (requestsMedicalHelp(text)) {
      session.pendingConfirmation = null;
      const response = STAFF_FALLBACK;
      session.append({ role: 'assistant', content: response });
      return response;
    }

    const pending = session.pendingConfirmation;
    if (pending) {
      if (this.#clock().getTime() > pending.expiresAtMs) {
        session.pendingConfirmation = null;
        session.append({ role: 'user', content: text });
        const response = 'That confirmation expired, so I made no change. Please tell me what you would like to do again.';
        session.append({ role: 'assistant', content: response });
        return response;
      }
      if (isAffirmative(text)) {
        session.append({ role: 'user', content: text });
        session.pendingConfirmation = null;
        const response = await this.#commitConfirmedAction(session, pending);
        if (!signal.aborted) session.append({ role: 'assistant', content: response });
        return response;
      }
      if (isNegative(text)) {
        session.pendingConfirmation = null;
        session.append({ role: 'user', content: text });
        const response = 'No change was made. What would you like to do instead?';
        session.append({ role: 'assistant', content: response });
        return response;
      }
      session.pendingConfirmation = null;
    }

    session.append({ role: 'user', content: text });
    return this.#completeWithTools(session, signal);
  }

  async #completeWithTools(session: CallSession, signal: AbortSignal): Promise<string> {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const response = await this.#provider.complete(session.history, signal);
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

      if (response.toolCalls.length === 0) {
        const text = (response.text ?? '').trim();
        const safeText = !text
          ? 'I could not complete that request. Please try again or contact clinic staff.'
          : unsafeMedicalOutput(text) ? STAFF_FALLBACK : text.slice(0, 1_500);
        session.append({ role: 'assistant', content: safeText });
        return safeText;
      }

      const proposalCalls = response.toolCalls.filter((call) => call.name === 'prepare_confirmation');
      if (proposalCalls.length > 0) {
        if (response.toolCalls.length !== 1) {
          const safe = 'I could not safely stage that request. Please tell me the action you want to take again.';
          session.append({ role: 'assistant', content: safe });
          return safe;
        }
        try {
          const pending = this.#buildProposal(session, parseProposalArgs(proposalCalls[0]!.arguments));
          session.pendingConfirmation = pending;
          session.append({ role: 'assistant', content: pending.readback });
          return pending.readback;
        } catch (error) {
          const safe = error instanceof ClinicLoopError ? error.message : 'I could not verify those appointment details. Please try again or contact clinic staff.';
          session.append({ role: 'assistant', content: safe });
          return safe;
        }
      }

      session.append(toolCallMessage(response.toolCalls));
      for (const call of response.toolCalls) {
        if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        const result = await this.#executeReadTool(session, call);
        session.append({ role: 'tool', tool_call_id: call.id, name: call.name, content: parseToolEnvelope(result) });
      }
    }
    const fallback = 'I am having trouble completing that request. Please try again or contact clinic staff.';
    session.append({ role: 'assistant', content: fallback });
    return fallback;
  }

  async #executeReadTool(session: CallSession, call: LlmToolCall): Promise<ToolResult> {
    try {
      const args = JSON.parse(call.arguments) as unknown;
      if (call.name === 'check_slots') {
        return await this.#registry.execute('check_slots', args, { callerPhone: session.fromPhone });
      }
      if (call.name === 'find_my_appointments') {
        if (!isRecord(args) || Object.keys(args).length !== 0) {
          throw new ClinicLoopError('VALIDATION_ERROR', 'find_my_appointments does not accept caller-supplied fields.');
        }
        const appointments = cachedStatement(this.#scheduling.database, `
          SELECT a.id AS appointmentId, a.appointment_type AS appointmentType,
                 s.starts_at_utc AS startsAtUtc, s.ends_at_utc AS endsAtUtc
          FROM appointments AS a JOIN slots AS s ON s.id = a.slot_id
          WHERE a.patient_phone_e164 = ? AND a.status = 'booked' AND s.starts_at_utc > ?
          ORDER BY s.starts_at_utc ASC LIMIT 10
        `).all(session.fromPhone, this.#clock().toISOString()) as Array<{
          appointmentId: string; appointmentType: AppointmentType; startsAtUtc: string; endsAtUtc: string;
        }>;
        return { ok: true, data: { appointments, timezone: CLINIC_TIMEZONE } };
      }
      return { ok: false, error: { code: 'VALIDATION_ERROR', message: 'This tool is not available to the agent.' } };
    } catch (error) {
      return asErrorEnvelope(error);
    }
  }

  #buildProposal(session: CallSession, args: ProposalArgs): PendingAction {
    const now = this.#clock();
    const expiresAtMs = now.getTime() + PENDING_CONFIRMATION_TTL_MS;
    if (args.action === 'book') {
      if (!args.slotId || !args.appointmentType) throw new ClinicLoopError('VALIDATION_ERROR', 'Choose a specific slot and appointment type first.');
      const appointmentType = parseAppointmentType(args.appointmentType);
      const slot = cachedStatement(this.#scheduling.database, `
        SELECT id, appointment_type, starts_at_utc, ends_at_utc, status FROM slots WHERE id = ?
      `).get(args.slotId) as SlotRow | undefined;
      if (!slot) throw new ClinicLoopError('SLOT_NOT_FOUND', 'That appointment slot was not found.');
      if (slot.status !== 'available' || slot.appointment_type !== appointmentType) {
        throw new ClinicLoopError('SLOT_UNAVAILABLE', 'That appointment slot is no longer available. Please check availability again.');
      }
      if (Date.parse(slot.starts_at_utc) <= now.getTime()) throw new ClinicLoopError('TIME_NOT_FUTURE', 'That appointment time is in the past.');
      const target = { slotId: slot.id, appointmentType };
      const readback = `Please confirm: book a ${appointmentType.replaceAll('_', ' ')} on ${localDateTime(slot.starts_at_utc)} ${CLINIC_TIMEZONE}. Say yes to book it, or no to make no change.`;
      return { action: 'book', slotId: slot.id, appointmentType, target, readback, expiresAtMs };
    }

    if (args.action === 'cancel' || args.action === 'reschedule') {
      if (!args.appointmentId) throw new ClinicLoopError('VALIDATION_ERROR', 'Choose one of your appointments first.');
      const appointment = cachedStatement(this.#scheduling.database, `
        SELECT a.id AS appointment_id, a.patient_phone_e164, a.appointment_type,
               a.status AS appointment_status, s.id, s.starts_at_utc, s.ends_at_utc, s.status
        FROM appointments AS a JOIN slots AS s ON s.id = a.slot_id WHERE a.id = ?
      `).get(args.appointmentId) as AppointmentRow | undefined;
      if (!appointment) throw new ClinicLoopError('APPOINTMENT_NOT_FOUND', 'That appointment was not found.');
      if (appointment.patient_phone_e164 !== session.fromPhone) throw new ClinicLoopError('APPOINTMENT_NOT_OWNED', 'That appointment is not associated with this caller.');
      if (appointment.appointment_status !== 'booked') throw new ClinicLoopError('APPOINTMENT_NOT_BOOKED', 'That appointment is no longer booked.');
      if (Date.parse(appointment.starts_at_utc) <= now.getTime()) throw new ClinicLoopError('TIME_NOT_FUTURE', 'That appointment time is in the past.');
      const appointmentType = parseAppointmentType(appointment.appointment_type);
      if (args.action === 'cancel') {
        const target = { appointmentId: appointment.appointment_id };
        const readback = `Please confirm: cancel your ${appointmentType.replaceAll('_', ' ')} on ${localDateTime(appointment.starts_at_utc)} ${CLINIC_TIMEZONE}. Say yes to cancel it, or no to make no change.`;
        return { action: 'cancel', appointmentId: appointment.appointment_id, target, readback, expiresAtMs };
      }

      if (!args.newSlotId) throw new ClinicLoopError('VALIDATION_ERROR', 'Choose a new appointment slot first.');
      const newSlot = cachedStatement(this.#scheduling.database, 'SELECT id, appointment_type, starts_at_utc, ends_at_utc, status FROM slots WHERE id = ?').get(args.newSlotId) as SlotRow | undefined;
      if (!newSlot || newSlot.status !== 'available' || newSlot.appointment_type !== appointmentType) {
        throw new ClinicLoopError('SLOT_UNAVAILABLE', 'The replacement slot is not available for that appointment type.');
      }
      if (Date.parse(newSlot.starts_at_utc) <= now.getTime()) throw new ClinicLoopError('TIME_NOT_FUTURE', 'The replacement appointment time is in the past.');
      const target = { appointmentId: appointment.appointment_id, newSlotId: newSlot.id };
      const readback = `Please confirm: move your ${appointmentType.replaceAll('_', ' ')} from ${localDateTime(appointment.starts_at_utc)} to ${localDateTime(newSlot.starts_at_utc)} ${CLINIC_TIMEZONE}. Say yes to reschedule, or no to make no change.`;
      return { action: 'reschedule', appointmentId: appointment.appointment_id, newSlotId: newSlot.id, target, readback, expiresAtMs };
    }

    if (args.action === 'join_waitlist') {
      if (!args.appointmentType || !args.windowStart || !args.windowEnd) throw new ClinicLoopError('VALIDATION_ERROR', 'Specify the appointment type and a future date/time window.');
      if (args.smsConsent !== true) throw new ClinicLoopError('WAITLIST_CONSENT_REQUIRED', 'Explicit SMS consent is required to join the waitlist.');
      const appointmentType = parseAppointmentType(args.appointmentType);
      const { startUtc, endUtc } = normalizeTimeWindow(args.windowStart, args.windowEnd, now, { requireFutureStart: true });
      const target = { appointmentType, windowStartUtc: startUtc, windowEndUtc: endUtc, smsConsent: true };
      const readback = `Please confirm: join the SMS waitlist for a ${appointmentType.replaceAll('_', ' ')} between ${localDateTime(startUtc)} and ${localDateTime(endUtc)} ${CLINIC_TIMEZONE}. You agree to receive an SMS offer if a matching slot opens. Say yes to join, or no to make no change.`;
      return { action: 'join_waitlist', appointmentType, windowStartUtc: startUtc, windowEndUtc: endUtc, target, readback, expiresAtMs };
    }

    throw new ClinicLoopError('VALIDATION_ERROR', 'This action cannot be staged.');
  }

  async #commitConfirmedAction(session: CallSession, pending: PendingAction): Promise<string> {
    const now = this.#clock();
    let action: ConfirmationAction;
    let toolName: string;
    let input: Record<string, unknown>;
    switch (pending.action) {
      case 'book':
        action = 'book'; toolName = 'book_appointment';
        input = { slotId: pending.slotId, appointmentType: pending.appointmentType };
        break;
      case 'cancel':
        action = 'cancel'; toolName = 'cancel_appointment'; input = { appointmentId: pending.appointmentId };
        break;
      case 'reschedule':
        action = 'reschedule'; toolName = 'reschedule_appointment';
        input = { appointmentId: pending.appointmentId, newSlotId: pending.newSlotId };
        break;
      case 'join_waitlist':
        action = 'join_waitlist'; toolName = 'join_waitlist';
        input = {
          appointmentType: pending.appointmentType,
          windowStart: pending.windowStartUtc,
          windowEnd: pending.windowEndUtc,
          smsConsent: true,
        };
        break;
    }

    try {
      // This is the first point at which a confirmation challenge exists: the caller's
      // separate affirmative turn has already arrived after the server-built read-back.
      const confirmationId = this.#scheduling.issueConfirmation(session.fromPhone, action, pending.target, { now });
      const result = await this.#registry.execute(toolName, {
        ...input,
        confirmed: true,
        confirmationId,
      }, { callerPhone: session.fromPhone });
      if (!result.ok) return result.error.message;

      const data = result.data;
      let confirmationOutboxId: string | undefined;
      if (pending.action === 'book' || pending.action === 'reschedule' || pending.action === 'cancel') {
        const appointmentId = pending.action === 'book'
          ? (data as { appointmentId: string }).appointmentId
          : pending.appointmentId;
        const event = pending.action === 'book' ? 'booked' : pending.action === 'reschedule' ? 'rescheduled' : 'cancelled';
        const queued = await this.#registry.execute('send_confirmation', {
          appointmentId,
          event,
          idempotencyKey: `call:${session.callSid}:${event}:${appointmentId}`,
        }, { callerPhone: session.fromPhone });
        if (queued.ok && typeof queued.data === 'object' && queued.data !== null && 'outboxId' in queued.data) {
          confirmationOutboxId = String((queued.data as { outboxId: unknown }).outboxId);
        }
      }

      const releasedOffer = pending.action === 'cancel' || pending.action === 'reschedule'
        ? (data as { waitlistOffer?: { offerId?: string; outboxId?: string } | null }).waitlistOffer
        : null;
      if (releasedOffer?.offerId) {
        await this.#registry.execute('trigger_waitlist_offer', { offerId: releasedOffer.offerId }, { callerPhone: session.fromPhone });
      }
      const dispatchSummary = await this.#outboxDispatcher?.dispatchQueued();
      const confirmationFailed = Boolean(confirmationOutboxId && dispatchSummary?.failedIds.includes(confirmationOutboxId));
      const offerFailed = Boolean(releasedOffer?.outboxId && dispatchSummary?.failedIds.includes(releasedOffer.outboxId));
      const mockNote = this.#outboxDispatcher?.mode === 'mock'
        ? ' In local mock SMS mode, messages are recorded but not delivered.'
        : '';
      const smsFailureNote = confirmationFailed ? ' The appointment is saved, but its confirmation text could not be sent.' : '';
      const offerFailureNote = offerFailed ? ' The slot remains held, but the waitlist offer text could not be sent.' : '';

      if (pending.action === 'book') {
        const booked = data as { startsAtUtc: string; appointmentType: string };
        return `Done. Your ${booked.appointmentType.replaceAll('_', ' ')} is booked for ${localDateTime(booked.startsAtUtc)} ${CLINIC_TIMEZONE}.${smsFailureNote}${mockNote}`;
      }
      if (pending.action === 'reschedule') {
        const moved = data as { startsAtUtc: string; appointmentType: string };
        const waitlistSuffix = releasedOffer ? ' The released time is held for the next eligible waitlist caller.' : '';
        return `Done. Your ${moved.appointmentType.replaceAll('_', ' ')} has been moved to ${localDateTime(moved.startsAtUtc)} ${CLINIC_TIMEZONE}.${waitlistSuffix}${smsFailureNote}${offerFailureNote}${mockNote}`;
      }
      if (pending.action === 'cancel') {
        const base = releasedOffer
          ? 'Your appointment is cancelled. The released slot is held for the next eligible waitlist caller.'
          : 'Your appointment is cancelled. There was no eligible consenting waitlist caller for that slot.';
        return `${base}${smsFailureNote}${offerFailureNote}${mockNote}`;
      }
      const joined = data as { status: string };
      return `You are ${joined.status === 'waiting' ? 'on' : 'still on'} the SMS waitlist for that time window.${mockNote}`;
    } catch (error) {
      return error instanceof ClinicLoopError ? error.message : 'I could not complete that change. Please try again or contact clinic staff.';
    }
  }
}
