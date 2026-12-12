import { currentRequests, withdrawRequest } from '../domain/waitlist.js';
import { tamilTime, tamilReadback, tamilFallback } from './tamil.js';
import { createHash } from 'node:crypto';
import {
  normalizeTimeWindow,
  parseAppointmentType,
  type AppointmentType,
  type ConfirmationAction,
} from '../domain/validation.js';
import { ClinicLoopError, asErrorEnvelope } from '../domain/errors.js';
import { SchedulingService } from '../domain/scheduling.js';
import { ToolRegistry, type ToolResult } from '../tools/registry.js';
import { cachedStatement } from '../db/statements.js';
import type { AgentChatMessage, CallSession, LlmToolCall, PendingAction } from './call-state.js';
import type { AgentProvider, ReadProgress } from './llm.js';
import { CLINIC_TIMEZONE } from '../config.js';
import type { OutboxDispatcher } from '../services/outbox.js';

const MAX_TURN_CHARS = 2_000;
const MAX_TOOL_ROUNDS = 6;
const PENDING_CONFIRMATION_TTL_MS = 2 * 60_000;
const STAFF_FALLBACK =
  'I can only help with clinic administration, not medical questions. Please contact clinic staff or an appropriate medical professional. You do not need to share health details with me.';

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
const spokenZone = CLINIC_TIMEZONE === 'Asia/Kolkata' ? 'India time' : CLINIC_TIMEZONE.replaceAll('_', ' ');
const clinicReadbackFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: CLINIC_TIMEZONE,
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hourCycle: 'h12',
});

function localDateTime(timestamp: string): string {
  return clinicReadbackFormatter.format(new Date(timestamp));
}

function scheduledEnd(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString('en-IN', {
    timeZone: CLINIC_TIMEZONE,
    hour: 'numeric',
    minute: '2-digit',
    hourCycle: 'h12',
  });
}

function normalizeSpeech(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[’']/g, '')
    .replace(/[.!?,;:]+/g, '')
    .replace(/\s+/g, ' ');
}

function isAffirmative(text: string): boolean {
  return /^(yes|yes please|yes i confirm|i confirm|i agree|correct|that is correct|thats correct|thats right|go ahead|please do|confirm|yep|yeah)$/.test(
    normalizeSpeech(text),
  );
}

function isNegative(text: string): boolean {
  return /^(no|no thanks|no thank you|not now|dont do that|do not do that|cancel that)$/.test(
    normalizeSpeech(text),
  );
}

function requestsMedicalHelp(text: string): boolean {
  return /\b(symptom|symptoms|diagnos\w*|treat\w*|medication|medicine|dosage|dose|prescription|pain|fever|cough|rash|dizz\w*|vomit\w*|bleed\w*|chest pain|allerg\w*|blood pressure|sugar level|diabetes|hypertension|asthma|pregnan\w*|what should i take|is this serious|what is wrong with me)\b/i.test(
    text,
  );
}

function unsafeMedicalOutput(text: string): boolean {
  return /\b(you should take|take \w+ for|increase your dose|decrease your dose|diagnos\w* you with|you have \w+ disease|prescribe\w*|dosage should be|treatment plan)\b/i.test(
    text,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseProposalArgs(raw: string): ProposalArgs {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ClinicLoopError('VALIDATION_ERROR', 'The proposed action was not valid JSON.');
  }
  if (!isRecord(value))
    throw new ClinicLoopError('VALIDATION_ERROR', 'The proposed action must be an object.');
  const allowed = [
    'action',
    'slotId',
    'appointmentType',
    'appointmentId',
    'newSlotId',
    'windowStart',
    'windowEnd',
    'smsConsent',
  ];
  if (Object.keys(value).some((key) => !allowed.includes(key)) || allowed.some((key) => !(key in value))) {
    throw new ClinicLoopError('VALIDATION_ERROR', 'The proposed action has missing or unexpected fields.');
  }
  const fields = [
    'slotId',
    'appointmentType',
    'appointmentId',
    'newSlotId',
    'windowStart',
    'windowEnd',
  ] as const;
  for (const field of fields) {
    if (typeof value[field] !== 'string')
      throw new ClinicLoopError('VALIDATION_ERROR', 'The proposed action contains an invalid field.');
  }
  if (typeof value.smsConsent !== 'boolean')
    throw new ClinicLoopError('VALIDATION_ERROR', 'SMS consent must be explicit.');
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

  async handleTurn(
    session: CallSession,
    utterance: string,
    signal: AbortSignal,
    progress?: ReadProgress,
  ): Promise<string> {
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    const text = utterance.trim();
    if (!text || text.length > MAX_TURN_CHARS) {
      session.pendingConfirmation = null;
      return 'Sorry, I did not catch that. Please say a shorter request.';
    }
    const yes =
      isAffirmative(text) || (session.tamil && /^(ஆம்|ஆமாம்|உறுதி செய்கிறேன்)$/.test(normalizeSpeech(text)));
    const no = isNegative(text) || (session.tamil && /^(இல்லை|வேண்டாம்)$/.test(normalizeSpeech(text)));
    if (requestsMedicalHelp(text) || /மருந்து|வலி|காய்ச்சல்|சிகிச்சை|மாத்திரை|இருமல்|அறிகுறி/.test(text)) {
      session.pendingConfirmation = null;
      const response = session.tamil ? tamilFallback : STAFF_FALLBACK;
      session.append({ role: 'assistant', content: response });
      return response;
    }

    const spoken = normalizeSpeech(text);
    const selfService = this.#selfService(session, spoken);
    if (selfService) {
      session.append({ role: 'user', content: text });
      session.append({ role: 'assistant', content: selfService });
      return selfService;
    }

    const pending = session.pendingConfirmation;
    if (
      pending &&
      /^(repeat|repeat that|say that again|can you repeat that|what time was that)$/.test(
        normalizeSpeech(text),
      ) &&
      this.#clock().getTime() < pending.expiresAtMs
    ) {
      return pending.readback;
    }
    const last = session.history.at(-1);
    if (
      !pending &&
      yes &&
      last?.role === 'assistant' &&
      last.content?.startsWith('The read-back was interrupted')
    ) {
      return 'I stopped the previous request. Please repeat the change so I can read it back first.';
    }
    if (
      !pending &&
      yes &&
      last?.role === 'assistant' &&
      /^(Your next appointment is|There is no upcoming appointment|To stop waiting)/.test(last.content ?? '')
    )
      return 'There is no change to confirm. What would you like to do?';
    if (pending) {
      if (this.#clock().getTime() >= pending.expiresAtMs) {
        session.pendingConfirmation = null;
        session.append({ role: 'user', content: text });
        const response =
          'That confirmation expired, so I made no change. Please tell me what you would like to do again.';
        session.append({ role: 'assistant', content: response });
        return response;
      }
      if (yes) {
        session.append({ role: 'user', content: text });
        session.pendingConfirmation = null;
        const response = await this.#commitConfirmedAction(session, pending);
        if (!signal.aborted) session.append({ role: 'assistant', content: response });
        return response;
      }
      if (no) {
        session.pendingConfirmation = null;
        session.append({ role: 'user', content: text });
        const response = session.tamil
          ? 'எந்த மாற்றமும் செய்யவில்லை. வேறு என்ன செய்ய வேண்டும்?'
          : 'No change was made. What would you like to do instead?';
        session.append({ role: 'assistant', content: response });
        return response;
      }
      session.pendingConfirmation = null;
    }

    session.append({ role: 'user', content: text });
    return this.#completeWithTools(session, AbortSignal.any([signal, AbortSignal.timeout(12_000)]), progress);
  }

  // Fast, read-only return calls and a narrow withdrawal command. No model-supplied IDs.
  #selfService(session: CallSession, spoken: string): string | undefined {
    if (session.tamil) return;
    const status =
      /^(?:(?:please|can you|could you) )?(?:check my (?:schedule|appointment|booking|waitlist status)|when is my (?:next )?appointment|what time is my (?:next )?appointment|do i have an appointment|did my booking go through|am i (?:still )?(?:booked|on the (?:waitlist|waiting list))|whats my appointment time)(?: please)?$/.test(
        spoken,
      );
    const list = /\b(?:wait ?list|waiting list|cancellation list)\b/.test(spoken);
    const leave = list && /\b(?:leave|withdraw|remove|take me off|cancel|stop)\b/.test(spoken);
    if (!status && !leave) return;
    session.pendingConfirmation = null;
    const now = this.#clock();
    const requests = currentRequests(this.#scheduling.database, session.fromPhone, now);
    const request = requests[0];
    if (leave) {
      if (
        !/^(?:(?:please|can you|could you|i want to) )?(?:leave|withdraw from|remove me from|take me off|cancel) (?:the |my |your )?(?:wait ?list|waiting list|cancellation list)(?: request)?(?: please| (?:and )?keep my appointment)?$/.test(
          spoken,
        )
      )
        return 'To stop waiting without cancelling a visit, say leave the waitlist. I have made no change.';
      if (!request)
        return 'There is no active waitlist request for this number. No appointments were changed.';
      if (requests.length > 1)
        return 'You have several waitlist requests. Please contact clinic staff to choose one. Nothing has changed.';
      if (request.expires && Date.parse(request.expires) <= now.getTime())
        return 'That offer has expired. Please check your schedule again.';
      const readback = `Please confirm: leave the ${request.type.replaceAll('_', ' ')} waitlist${request.offerId ? ' and release the current offer' : ''}. Any booked visit stays in place. Say yes to leave, or no to keep waiting.`;
      session.pendingConfirmation = {
        action: 'withdraw',
        waitlistId: request.waitlistId,
        offerId: request.offerId,
        readback,
        expiresAtMs: now.getTime() + PENDING_CONFIRMATION_TTL_MS,
      };
      return readback;
    }
    const visit = cachedStatement(
      this.#scheduling.database,
      `SELECT s.starts_at_utc AS start FROM appointments a JOIN slots s ON s.id=a.slot_id WHERE a.patient_phone_e164=? AND a.status='booked' AND s.starts_at_utc>? ORDER BY s.starts_at_utc LIMIT 1`,
    ).get(session.fromPhone, now.toISOString()) as { start: string } | undefined;
    const booked = visit
      ? `Your next appointment is ${localDateTime(visit.start)} ${spokenZone}.`
      : 'There is no upcoming appointment for this number.';
    const offer = requests.find((r) => r.expires && Date.parse(r.expires) > now.getTime());
    const waiting = offer
      ? `You have a temporary offer, not a booking. Check your text before ${localDateTime(offer.expires!)} ${spokenZone}.`
      : requests.some((r) => !r.offerId)
        ? 'You are on the waitlist.'
        : 'There is no active waitlist request.';
    return `${booked} ${waiting}`;
  }

  async #completeWithTools(
    session: CallSession,
    signal: AbortSignal,
    progress?: ReadProgress,
  ): Promise<string> {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      const response = await this.#provider.complete(session.history, signal, progress, session.tamil);
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');

      if (response.toolCalls.length === 0) {
        const text = (response.text ?? '').trim();
        const safeText = !text
          ? 'I could not complete that request. Please try again or contact clinic staff.'
          : unsafeMedicalOutput(text)
            ? session.tamil
              ? tamilFallback
              : STAFF_FALLBACK
            : /\b(i(?:’ve| have|'ve)? (?:booked|cancelled|canceled|rescheduled|confirmed)|(?:is|has been|you're|you are) (?:now )?(?:booked|cancelled|canceled|rescheduled|confirmed)|please confirm:)\b/i.test(
                  text,
                )
              ? 'I need to check that with the schedule first. What would you like to do?'
              : text.slice(0, 1_500);
        session.append({ role: 'assistant', content: safeText });
        return safeText;
      }

      const proposalCalls = response.toolCalls.filter((call) => call.name === 'prepare_confirmation');
      if (proposalCalls.length > 0) {
        if (response.toolCalls.length !== 1) {
          const safe =
            'I could not safely stage that request. Please tell me the action you want to take again.';
          session.append({ role: 'assistant', content: safe });
          return safe;
        }
        try {
          const pending = this.#buildProposal(session, parseProposalArgs(proposalCalls[0]!.arguments));
          session.pendingConfirmation = pending;
          session.append({ role: 'assistant', content: pending.readback });
          return pending.readback;
        } catch (error) {
          const safe =
            error instanceof ClinicLoopError
              ? error.message
              : 'I could not verify those appointment details. Please try again or contact clinic staff.';
          session.append({ role: 'assistant', content: safe });
          return safe;
        }
      }

      session.append(toolCallMessage(response.toolCalls));
      for (const call of response.toolCalls) {
        if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
        const result = await this.#executeReadTool(session, call);
        session.append({
          role: 'tool',
          tool_call_id: call.id,
          name: call.name,
          content: parseToolEnvelope(result),
        });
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
          throw new ClinicLoopError(
            'VALIDATION_ERROR',
            'find_my_appointments does not accept caller-supplied fields.',
          );
        }
        const appointments = cachedStatement(
          this.#scheduling.database,
          `
          SELECT a.id AS appointmentId, a.appointment_type AS appointmentType,
                 s.starts_at_utc AS startsAtUtc, s.ends_at_utc AS endsAtUtc
          FROM appointments AS a JOIN slots AS s ON s.id = a.slot_id
          WHERE a.patient_phone_e164 = ? AND a.status = 'booked' AND s.starts_at_utc > ?
          ORDER BY s.starts_at_utc ASC LIMIT 10
        `,
        ).all(session.fromPhone, this.#clock().toISOString()) as Array<{
          appointmentId: string;
          appointmentType: AppointmentType;
          startsAtUtc: string;
          endsAtUtc: string;
        }>;
        return { ok: true, data: { appointments, timezone: CLINIC_TIMEZONE } };
      }
      return {
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: 'This tool is not available to the agent.' },
      };
    } catch (error) {
      return asErrorEnvelope(error);
    }
  }

  #buildProposal(session: CallSession, args: ProposalArgs): PendingAction {
    const now = this.#clock();
    const expiresAtMs = now.getTime() + PENDING_CONFIRMATION_TTL_MS;
    // Server-generated tool envelopes are the only source of selectable identifiers.
    // A guessed ID in caller speech or a model response is not a valid lookup.
    const seen = (tool: string, collection: string, key: string, id: string) =>
      session.history.some((message) => {
        if (message.role !== 'tool' || message.name !== tool) return false;
        const result = JSON.parse(message.content);
        return result.ok && result.data[collection]?.some((row: Record<string, unknown>) => row[key] === id);
      });
    if (
      (args.action === 'book' || args.action === 'reschedule') &&
      !seen('check_slots', 'slots', 'slotId', args.action === 'book' ? args.slotId : args.newSlotId)
    ) {
      throw new ClinicLoopError('SLOT_NOT_FOUND', 'Please check availability before choosing a time.');
    }
    if (
      (args.action === 'cancel' || args.action === 'reschedule') &&
      !seen('find_my_appointments', 'appointments', 'appointmentId', args.appointmentId)
    ) {
      throw new ClinicLoopError('APPOINTMENT_NOT_FOUND', 'Please ask me to look up your appointment again.');
    }
    if (args.action === 'book') {
      if (!args.slotId || !args.appointmentType)
        throw new ClinicLoopError('VALIDATION_ERROR', 'Choose a specific slot and appointment type first.');
      const appointmentType = parseAppointmentType(args.appointmentType);
      const slot = cachedStatement(
        this.#scheduling.database,
        `
        SELECT id, appointment_type, starts_at_utc, ends_at_utc, status FROM slots WHERE id = ?
      `,
      ).get(args.slotId) as SlotRow | undefined;
      if (!slot) throw new ClinicLoopError('SLOT_NOT_FOUND', 'That appointment slot was not found.');
      if (slot.status !== 'available' || slot.appointment_type !== appointmentType) {
        throw new ClinicLoopError(
          'SLOT_UNAVAILABLE',
          'That appointment slot is no longer available. Please check availability again.',
        );
      }
      if (Date.parse(slot.starts_at_utc) <= now.getTime())
        throw new ClinicLoopError('TIME_NOT_FUTURE', 'That appointment time is in the past.');
      this.#scheduling.assertNoOverlap(session.fromPhone, slot);
      const target = { slotId: slot.id, appointmentType };
      const readback = session.tamil
        ? tamilReadback('book', appointmentType, slot.starts_at_utc)
        : `Please confirm: book a ${appointmentType.replaceAll('_', ' ')} on ${localDateTime(slot.starts_at_utc)} ${spokenZone}, scheduled to end at ${scheduledEnd(slot.ends_at_utc)}. Say yes to book it, or no to make no change.`;
      return { action: 'book', slotId: slot.id, appointmentType, target, readback, expiresAtMs };
    }

    if (args.action === 'cancel' || args.action === 'reschedule') {
      if (!args.appointmentId)
        throw new ClinicLoopError('VALIDATION_ERROR', 'Choose one of your appointments first.');
      const appointment = cachedStatement(
        this.#scheduling.database,
        `
        SELECT a.id AS appointment_id, a.patient_phone_e164, a.appointment_type,
               a.status AS appointment_status, s.id, s.starts_at_utc, s.ends_at_utc, s.status
        FROM appointments AS a JOIN slots AS s ON s.id = a.slot_id WHERE a.id = ?
      `,
      ).get(args.appointmentId) as AppointmentRow | undefined;
      if (!appointment) throw new ClinicLoopError('APPOINTMENT_NOT_FOUND', 'That appointment was not found.');
      if (appointment.patient_phone_e164 !== session.fromPhone)
        throw new ClinicLoopError(
          'APPOINTMENT_NOT_OWNED',
          'That appointment is not associated with this caller.',
        );
      if (appointment.appointment_status !== 'booked')
        throw new ClinicLoopError('APPOINTMENT_NOT_BOOKED', 'That appointment is no longer booked.');
      if (Date.parse(appointment.starts_at_utc) <= now.getTime())
        throw new ClinicLoopError('TIME_NOT_FUTURE', 'That appointment time is in the past.');
      const appointmentType = parseAppointmentType(appointment.appointment_type);
      if (args.action === 'cancel') {
        const target = { appointmentId: appointment.appointment_id };
        const readback = session.tamil
          ? tamilReadback('cancel', appointmentType, appointment.starts_at_utc)
          : `Please confirm: cancel your ${appointmentType.replaceAll('_', ' ')} on ${localDateTime(appointment.starts_at_utc)} ${spokenZone}. Say yes to cancel it, or no to make no change.`;
        return {
          action: 'cancel',
          originalSlotId: appointment.id,
          appointmentId: appointment.appointment_id,
          target,
          readback,
          expiresAtMs,
        };
      }

      if (!args.newSlotId)
        throw new ClinicLoopError('VALIDATION_ERROR', 'Choose a new appointment slot first.');
      const newSlot = cachedStatement(
        this.#scheduling.database,
        'SELECT id, appointment_type, starts_at_utc, ends_at_utc, status FROM slots WHERE id = ?',
      ).get(args.newSlotId) as SlotRow | undefined;
      if (!newSlot || newSlot.status !== 'available' || newSlot.appointment_type !== appointmentType) {
        throw new ClinicLoopError(
          'SLOT_UNAVAILABLE',
          'The replacement slot is not available for that appointment type.',
        );
      }
      if (Date.parse(newSlot.starts_at_utc) <= now.getTime())
        throw new ClinicLoopError('TIME_NOT_FUTURE', 'The replacement appointment time is in the past.');
      this.#scheduling.assertNoOverlap(session.fromPhone, newSlot, appointment.appointment_id);
      const target = { appointmentId: appointment.appointment_id, newSlotId: newSlot.id };
      const readback = session.tamil
        ? tamilReadback('reschedule', appointmentType, appointment.starts_at_utc, newSlot.starts_at_utc)
        : `Please confirm: move your ${appointmentType.replaceAll('_', ' ')} from ${localDateTime(appointment.starts_at_utc)} to ${localDateTime(newSlot.starts_at_utc)} ${spokenZone}, scheduled to end at ${scheduledEnd(newSlot.ends_at_utc)}. Say yes to reschedule, or no to make no change.`;
      return {
        action: 'reschedule',
        originalSlotId: appointment.id,
        appointmentId: appointment.appointment_id,
        newSlotId: newSlot.id,
        target,
        readback,
        expiresAtMs,
      };
    }

    if (args.action === 'join_waitlist') {
      if (!args.appointmentType || !args.windowStart || !args.windowEnd)
        throw new ClinicLoopError(
          'VALIDATION_ERROR',
          'Specify the appointment type and a future date/time window.',
        );
      if (args.smsConsent !== true)
        throw new ClinicLoopError(
          'WAITLIST_CONSENT_REQUIRED',
          'Explicit SMS consent is required to join the waitlist.',
        );
      const appointmentType = parseAppointmentType(args.appointmentType);
      const { startUtc: requestedStart, endUtc } = normalizeTimeWindow(args.windowStart, args.windowEnd, now);
      // A rolling window can start at the model's prompt time or at local midnight.
      // Offer only the remaining interval, never extend the end or change it after read-back.
      const firstSafeMinute = (Math.floor(expiresAtMs / 60_000) + 1) * 60_000;
      const startUtc =
        Date.parse(requestedStart) <= expiresAtMs ? new Date(firstSafeMinute).toISOString() : requestedStart;
      if (Date.parse(startUtc) >= Date.parse(endUtc)) {
        throw new ClinicLoopError(
          'TIME_WINDOW_INVALID',
          'That window ends too soon to confirm. Please choose a later time.',
        );
      }
      const target = { appointmentType, windowStartUtc: startUtc, windowEndUtc: endUtc, smsConsent: true };
      const readback = session.tamil
        ? tamilReadback('join_waitlist', appointmentType, startUtc, endUtc)
        : `Please confirm: join the SMS waitlist for a ${appointmentType.replaceAll('_', ' ')} between ${localDateTime(startUtc)} and ${localDateTime(endUtc)} ${spokenZone}. You agree to receive an SMS offer if a matching slot opens. Say yes to join, or no to make no change.`;
      return {
        action: 'join_waitlist',
        appointmentType,
        windowStartUtc: startUtc,
        windowEndUtc: endUtc,
        target,
        readback,
        expiresAtMs,
      };
    }

    throw new ClinicLoopError('VALIDATION_ERROR', 'This action cannot be staged.');
  }

  async #commitConfirmedAction(session: CallSession, pending: PendingAction): Promise<string> {
    const now = this.#clock();
    if (pending.action === 'withdraw') {
      return withdrawRequest(this.#scheduling.database, session.fromPhone, pending, now)
        ? 'You have left the waitlist. Your booked appointments are unchanged.'
        : 'The waitlist changed during the call. I made no change. Please check your schedule again.';
    }
    if (pending.action === 'cancel' || pending.action === 'reschedule') {
      const original = cachedStatement(
        this.#scheduling.database,
        `SELECT slot_id FROM appointments
        WHERE id = ? AND patient_phone_e164 = ? AND status = 'booked'`,
      )
        .pluck()
        .get(pending.appointmentId, session.fromPhone);
      if (original !== pending.originalSlotId)
        return 'That appointment changed during our call. Please ask me to check it again.';
    }
    let action: ConfirmationAction;
    let toolName: string;
    let input: Record<string, unknown>;
    switch (pending.action) {
      case 'book':
        action = 'book';
        toolName = 'book_appointment';
        input = { slotId: pending.slotId, appointmentType: pending.appointmentType };
        break;
      case 'cancel':
        action = 'cancel';
        toolName = 'cancel_appointment';
        input = { appointmentId: pending.appointmentId };
        break;
      case 'reschedule':
        action = 'reschedule';
        toolName = 'reschedule_appointment';
        input = { appointmentId: pending.appointmentId, newSlotId: pending.newSlotId };
        break;
      case 'join_waitlist':
        action = 'join_waitlist';
        toolName = 'join_waitlist';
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
      const confirmationId = this.#scheduling.issueConfirmation(session.fromPhone, action, pending.target, {
        now,
      });
      const result = await this.#registry.execute(
        toolName,
        {
          ...input,
          confirmed: true,
          confirmationId,
        },
        { callerPhone: session.fromPhone },
      );
      if (!result.ok) return result.error.message;

      const data = result.data;
      let confirmationOutboxId: string | undefined;
      if (pending.action === 'book' || pending.action === 'reschedule' || pending.action === 'cancel') {
        const appointmentId =
          pending.action === 'book'
            ? (data as { appointmentId: string }).appointmentId
            : pending.appointmentId;
        const event =
          pending.action === 'book'
            ? 'booked'
            : pending.action === 'reschedule'
              ? 'rescheduled'
              : 'cancelled';
        const queued = await this.#registry.execute(
          'send_confirmation',
          {
            appointmentId,
            event,
            idempotencyKey: `call:${event}:${createHash('sha256').update(confirmationId).digest('hex')}`,
          },
          { callerPhone: session.fromPhone },
        );
        if (
          queued.ok &&
          typeof queued.data === 'object' &&
          queued.data !== null &&
          'outboxId' in queued.data
        ) {
          confirmationOutboxId = String((queued.data as { outboxId: unknown }).outboxId);
        }
      }

      const releasedOffer =
        pending.action === 'cancel' || pending.action === 'reschedule'
          ? (data as { waitlistOffer?: { offerId?: string; outboxId?: string } | null }).waitlistOffer
          : null;
      if (releasedOffer?.offerId) {
        await this.#registry.execute(
          'trigger_waitlist_offer',
          { offerId: releasedOffer.offerId },
          { callerPhone: session.fromPhone },
        );
      }
      const dispatchSummary = await this.#outboxDispatcher?.flushSimulation();
      const confirmationFailed =
        (pending.action !== 'join_waitlist' && !confirmationOutboxId) ||
        Boolean(confirmationOutboxId && dispatchSummary?.failedIds.includes(confirmationOutboxId));
      const mockNote =
        this.#outboxDispatcher?.mode === 'mock'
          ? ' In local mock SMS mode, messages are recorded but not delivered.'
          : '';
      const smsFailureNote = confirmationFailed
        ? ' Your change is saved, but its confirmation text could not be sent.'
        : '';
      if (session.tamil) {
        const note = confirmationFailed
          ? ' குறுஞ்செய்தியை அனுப்ப முடியவில்லை.'
          : mockNote
            ? ' இது சோதனை மட்டுமே. குறுஞ்செய்தி அனுப்பப்படாது.'
            : '';
        if (pending.action === 'join_waitlist') return 'காத்திருப்புப் பட்டியலில் சேர்க்கப்பட்டுள்ளீர்கள்.' + note;
        if (pending.action === 'cancel') return 'உங்கள் முன்பதிவு ரத்து செய்யப்பட்டது.' + note;
        const time = tamilTime((data as { startsAtUtc: string }).startsAtUtc);
        return (
          `உங்கள் முன்பதிவு ${time} நேரத்திற்கு ${pending.action === 'book' ? 'உறுதி செய்யப்பட்டது' : 'மாற்றப்பட்டது'}.` +
          note
        );
      }
      if (pending.action === 'book') {
        const booked = data as { startsAtUtc: string; appointmentType: string };
        return `Done. Your ${booked.appointmentType.replaceAll('_', ' ')} is booked for ${localDateTime(booked.startsAtUtc)} ${spokenZone}.${smsFailureNote}${mockNote}`;
      }
      if (pending.action === 'reschedule') {
        const moved = data as { startsAtUtc: string; appointmentType: string };
        return `Done. Your ${moved.appointmentType.replaceAll('_', ' ')} has been moved to ${localDateTime(moved.startsAtUtc)} ${spokenZone}.${smsFailureNote}${mockNote}`;
      }
      if (pending.action === 'cancel') {
        return `Your appointment is cancelled. Thanks for letting us know.${smsFailureNote}${mockNote}`;
      }
      const joined = data as { status: string };
      return `You are ${joined.status === 'waiting' ? 'on' : 'still on'} the SMS waitlist for that time window. A text offer will tell you how to book, move an existing visit earlier, or pass. Joining alone never moves your booking.${mockNote}`;
    } catch (error) {
      return error instanceof ClinicLoopError
        ? error.message
        : 'I could not complete that change. Please try again or contact clinic staff.';
    }
  }
}
