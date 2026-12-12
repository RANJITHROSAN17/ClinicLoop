import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { cachedStatement } from '../db/statements.js';
import type { AppointmentType, ConfirmationTarget } from '../domain/validation.js';

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type AgentChatMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: LlmToolCall[] }
  | { role: 'tool'; tool_call_id: string; name?: string; content: string };

export type PendingAction =
  | { action: 'withdraw'; waitlistId: string; offerId: string | null; readback: string; expiresAtMs: number }
  | { action: 'book'; slotId: string; appointmentType: AppointmentType; target: ConfirmationTarget; readback: string; expiresAtMs: number }
  | { action: 'cancel'; originalSlotId: string; appointmentId: string; target: ConfirmationTarget; readback: string; expiresAtMs: number }
  | { action: 'reschedule'; originalSlotId: string; appointmentId: string; newSlotId: string; target: ConfirmationTarget; readback: string; expiresAtMs: number }
  | { action: 'join_waitlist'; appointmentType: AppointmentType; windowStartUtc: string; windowEndUtc: string; target: ConfirmationTarget; readback: string; expiresAtMs: number };

export interface TurnHandle {
  id: number;
  signal: AbortSignal;
}

export class CallSession {
  readonly callSid: string;
  readonly fromPhone: string;
  readonly customParameters: Readonly<Record<string, string>>;
  readonly history: AgentChatMessage[] = [];
  tamil = false;
  pendingConfirmation: PendingAction | null = null;
  readonly #maxHistoryMessages: number;
  #turnSequence = 0;
  #activeController: AbortController | null = null;
  #queuedResponses: Array<{ turnId: number; text: string }> = [];
  #closed = false;

  constructor(input: {
    callSid: string;
    fromPhone: string;
    customParameters?: Record<string, string>;
    maxHistoryMessages?: number;
  }) {
    this.callSid = input.callSid;
    this.fromPhone = input.fromPhone;
    this.customParameters = Object.freeze({ ...(input.customParameters ?? {}) });
    this.#maxHistoryMessages = input.maxHistoryMessages ?? 40;
  }

  beginTurn(): TurnHandle {
    if (this.#closed) throw new Error('Cannot start a turn on a closed call session.');
    this.#activeController?.abort(new DOMException('Superseded by a newer caller turn.', 'AbortError'));
    this.#turnSequence += 1;
    this.#activeController = new AbortController();
    this.#queuedResponses = [];
    return { id: this.#turnSequence, signal: this.#activeController.signal };
  }

  isCurrentTurn(turnId: number, signal?: AbortSignal): boolean {
    return !this.#closed && turnId === this.#turnSequence && !signal?.aborted;
  }

  queueResponse(turnId: number, text: string): boolean {
    if (!this.isCurrentTurn(turnId) || !text.trim()) return false;
    this.#queuedResponses.push({ turnId, text });
    return true;
  }

  takeResponse(turnId: number): string | undefined {
    if (!this.isCurrentTurn(turnId)) return undefined;
    const index = this.#queuedResponses.findIndex((item) => item.turnId === turnId);
    if (index < 0) return undefined;
    const [item] = this.#queuedResponses.splice(index, 1);
    return item?.text;
  }

  interrupt(): void {
    // A partially heard read-back must never authorize a subsequent “yes”.
    if (this.pendingConfirmation) {
      this.pendingConfirmation = null;
      this.append({ role: 'assistant', content: 'The read-back was interrupted. No change was made.' });
    }
    this.#activeController?.abort(new DOMException('Caller interrupted assistant output.', 'AbortError'));
    this.#activeController = null;
    this.#turnSequence += 1;
    this.#queuedResponses = [];
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#activeController?.abort(new DOMException('Call session closed.', 'AbortError'));
    this.#activeController = null;
    this.#queuedResponses = [];
    this.pendingConfirmation = null;
  }

  append(message: AgentChatMessage): void {
    if (this.#closed) return;
    this.history.push(message);
    if (this.history.length > this.#maxHistoryMessages) {
      this.history.splice(0, this.history.length - this.#maxHistoryMessages);
      while (this.history[0]?.role === 'tool') this.history.shift();
    }
  }
}

export type CallLifecycleEvent =
  | 'setup'
  | 'prompt_received'
  | 'prompt_interim'
  | 'dtmf_received'
  | 'interrupt'
  | 'turn_completed'
  | 'turn_error'
  | 'malformed_frame'
  | 'unexpected_frame'
  | 'connection_closed';

/** Persists one sanitized lifecycle row per call; never accepts transcript text. */
export class CallLifecycleLogger {
  readonly #database: Database.Database;

  constructor(database: Database.Database) {
    this.#database = database;
  }

  record(input: {
    callSid: string;
    fromPhone: string;
    event: CallLifecycleEvent;
    at?: Date;
  }): void {
    const timestamp = (input.at ?? new Date()).toISOString();
    const existing = cachedStatement(this.#database, 'SELECT id, metadata_json FROM call_logs WHERE call_sid = ?')
      .get(input.callSid) as { id: string; metadata_json: string } | undefined;
    if (!existing) {
      const id = randomUUID();
      cachedStatement(this.#database, `
        INSERT INTO call_logs (id, call_sid, from_phone_e164, event_type, outcome, created_at_utc, metadata_json)
        VALUES (?, ?, ?, 'call_lifecycle', ?, ?, ?)
      `).run(id, input.callSid, input.fromPhone, input.event, timestamp, JSON.stringify({ events: [{ type: input.event, at: timestamp }] }));
      return;
    }

    let priorEvents: Array<{ type: string; at: string }> = [];
    try {
      const decoded = JSON.parse(existing.metadata_json) as { events?: Array<{ type: string; at: string }> };
      if (Array.isArray(decoded.events)) priorEvents = decoded.events;
    } catch {
      priorEvents = [];
    }
    const events = [...priorEvents, { type: input.event, at: timestamp }].slice(-50);
    const outcome = input.event === 'connection_closed' ? 'closed' : input.event;
    cachedStatement(this.#database, 'UPDATE call_logs SET outcome = ?, metadata_json = ? WHERE id = ?')
      .run(outcome, JSON.stringify({ events }), existing.id);
  }
}
