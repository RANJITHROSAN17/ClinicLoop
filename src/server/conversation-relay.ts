import type { IncomingMessage } from 'node:http';
import { WebSocket, type RawData } from 'ws';
import { normalizePhoneE164 } from '../domain/validation.js';
import { CallLifecycleLogger, CallSession, type CallLifecycleEvent } from '../agent/call-state.js';
import type { AgentOrchestrator } from '../agent/orchestrator.js';
import type { SchedulingService } from '../domain/scheduling.js';
import type { ToolRegistry } from '../tools/registry.js';

export interface ConversationRelayDependencies {
  database: SchedulingService['database'];
  scheduling: SchedulingService;
  registry: ToolRegistry;
  orchestrator: AgentOrchestrator;
}

interface SetupFrame {
  type: 'setup';
  callSid: string;
  from: string;
  customParameters?: unknown;
}

function toUtf8(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function sanitizeCustomParameters(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 10)) {
    if (/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key) && typeof entry === 'string' && entry.length <= 160) {
      result[key] = entry;
    }
  }
  return result;
}

function isSafeCallSid(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function sendText(socket: WebSocket, text: string): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  const message = JSON.stringify({ type: 'text', token: text, last: true });
  socket.send(message, (error) => {
    if (error) socket.terminate();
  });
}

function record(logger: CallLifecycleLogger, session: CallSession | null, event: CallLifecycleEvent): void {
  if (!session) return;
  try {
    logger.record({ callSid: session.callSid, fromPhone: session.fromPhone, event });
  } catch {
    // Logging failure must never crash or interrupt an active caller session.
  }
}

function parseFrame(raw: RawData): Record<string, unknown> {
  const decoded: unknown = JSON.parse(toUtf8(raw));
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    throw new Error('Relay frame must be a JSON object.');
  }
  return decoded as Record<string, unknown>;
}

export function handleConversationRelayConnection(
  socket: WebSocket,
  _request: IncomingMessage,
  dependencies: ConversationRelayDependencies,
): void {
  const logger = new CallLifecycleLogger(dependencies.database);
  let session: CallSession | null = null;
  let malformedFrames = 0;
  let closed = false;

  const closeWithPolicyError = (message: string): void => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(1008, message.slice(0, 100));
    }
  };

  const runTurn = (text: string): void => {
    if (!session) return;
    const currentSession = session;
    const turn = currentSession.beginTurn();
    void dependencies.orchestrator.handleTurn(currentSession, text, turn.signal)
      .then((response) => {
        if (!currentSession.isCurrentTurn(turn.id, turn.signal)) return;
        currentSession.queueResponse(turn.id, response);
        const queued = currentSession.takeResponse(turn.id);
        if (queued) sendText(socket, queued);
        record(logger, currentSession, 'turn_completed');
      })
      .catch((error: unknown) => {
        if (turn.signal.aborted || !currentSession.isCurrentTurn(turn.id, turn.signal)) return;
        record(logger, currentSession, 'turn_error');
        sendText(socket, 'I could not complete that request. Please try again or contact clinic staff.');
        if (error instanceof Error && error.name !== 'AbortError') {
          // Deliberately do not log provider messages or caller text; they may contain sensitive data.
          console.error('ClinicLoop turn failed.');
        }
      });
  };

  socket.on('message', (raw: RawData) => {
    if (closed) return;
    let frame: Record<string, unknown>;
    try {
      frame = parseFrame(raw);
      malformedFrames = 0;
    } catch {
      malformedFrames += 1;
      record(logger, session, 'malformed_frame');
      if (session) sendText(socket, 'Sorry, I could not understand that message. Please try again.');
      if (malformedFrames >= 3) closeWithPolicyError('Invalid protocol frames');
      return;
    }

    const type = frame.type;
    if (type === 'interrupt') {
      // This path is synchronous and intentionally bypasses all awaited work.
      session?.interrupt();
      record(logger, session, 'interrupt');
      return;
    }

    if (type === 'setup') {
      if (session) {
        session.close();
        record(logger, session, 'connection_closed');
      }
      const setup = frame as unknown as SetupFrame;
      if (!isSafeCallSid(setup.callSid)) {
        closeWithPolicyError('Invalid call identifier');
        return;
      }
      let fromPhone: string;
      try { fromPhone = normalizePhoneE164(setup.from); }
      catch {
        closeWithPolicyError('A verified E.164 caller number is required');
        return;
      }
      session = new CallSession({
        callSid: setup.callSid,
        fromPhone,
        customParameters: sanitizeCustomParameters(setup.customParameters),
      });
      record(logger, session, 'setup');
      return;
    }

    if (!session) {
      closeWithPolicyError('Send setup before conversation frames');
      return;
    }

    if (type === 'prompt') {
      if (frame.last !== true) {
        record(logger, session, 'prompt_interim');
        return;
      }
      if (typeof frame.voicePrompt !== 'string' || frame.voicePrompt.trim().length === 0 || frame.voicePrompt.length > 2_000) {
        record(logger, session, 'malformed_frame');
        sendText(socket, 'Sorry, I did not catch that. Please say a shorter request.');
        return;
      }
      record(logger, session, 'prompt_received');
      runTurn(frame.voicePrompt);
      return;
    }

    if (type === 'dtmf') {
      record(logger, session, 'dtmf_received');
      const digit = typeof frame.digit === 'string' ? frame.digit : '';
      if (!/^[0-9*#]$/.test(digit)) {
        sendText(socket, 'I did not recognize that keypad entry. Please say what appointment help you need.');
        return;
      }
      if (digit === '0') {
        const turn = session.beginTurn();
        const response = 'I cannot transfer this call here. Please contact Tambaram Care Clinic staff directly. I can still help with appointment administration.';
        session.queueResponse(turn.id, response);
        const queued = session.takeResponse(turn.id);
        if (queued) sendText(socket, queued);
        record(logger, session, 'turn_completed');
        return;
      }
      runTurn(`The caller pressed ${digit} on the keypad.`);
      return;
    }

    record(logger, session, 'unexpected_frame');
    sendText(socket, 'I could not process that message. Please continue by speaking.');
  });

  socket.on('close', () => {
    if (closed) return;
    closed = true;
    record(logger, session, 'connection_closed');
    session?.close();
    session = null;
  });

  socket.on('error', () => {
    if (closed) return;
    record(logger, session, 'turn_error');
  });
}
