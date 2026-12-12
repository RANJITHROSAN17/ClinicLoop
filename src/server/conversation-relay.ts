import { resolveLanguageConfiguration } from '../config/languages.js';
import { browserConfig } from './browser-call.js';
import { demoLimits, withinCallBudget } from './limits.js';
import { CLINIC_NAME } from '../config.js';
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

function sendText(socket: WebSocket, text: string, last = true): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  const message = JSON.stringify({ type: 'text', token: text, last });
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
  let ending = false;
  let turns = 0;
  const limits = demoLimits();
  let idle: NodeJS.Timeout;
  const finish = (text: string) => {
    if (ending || closed) return;
    ending = true;
    session?.close();
    clearTimeout(idle);
    sendText(socket, text);
    setTimeout(() => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'end' }));
      if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'Call complete');
    }, 4_000).unref();
  };
  const lifetime = setTimeout(
    () => finish('This demo call has reached its time limit. Goodbye.'),
    limits.seconds * 1000,
  );
  const listen = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      if (!session || closed || ending) return;
      session.interrupt();
      sendText(
        socket,
        session.tamil
          ? 'இணைப்பில் இருக்கிறீர்களா? உங்கள் கோரிக்கையை மீண்டும் சொல்லுங்கள்.'
          : 'Are you still there? Please repeat your request to continue.',
      );
      idle = setTimeout(() => finish('I have not heard a response. Goodbye.'), 20_000);
    }, 40_000);
  };
  idle = setTimeout(() => socket.close(1008, 'Setup timeout'), 10_000);

  const closeWithPolicyError = (message: string): void => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(1008, message.slice(0, 100));
    }
  };

  const runTurn = (text: string): void => {
    if (!session) return;
    if (++turns > limits.turns) return finish('That is all the turns for this demo call. Goodbye.');
    if (/^(goodbye|bye|hang up|end (the )?call)[.! ]*$/i.test(text.trim()))
      return finish('Thank you for calling. Goodbye.');
    clearTimeout(idle);
    const currentSession = session;
    const turn = currentSession.beginTurn();
    let announced = false;
    const announce = (phrase: string) => {
      if (!announced && currentSession.isCurrentTurn(turn.id, turn.signal)) {
        announced = true;
        sendText(socket, (currentSession.tamil ? 'ஒரு நிமிடம், பார்க்கிறேன்.' : phrase) + ' ', false);
      }
    };
    const acknowledgement = setTimeout(() => announce('One moment while I check.'), 1_800);
    void dependencies.orchestrator
      .handleTurn(currentSession, text, turn.signal, (operation) => {
        announce(
          operation === 'check_slots' ? 'Let me check the schedule.' : 'Let me look up your appointment.',
        );
      })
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
        const limited = error && typeof error === 'object' && 'status' in error && error.status === 429;
        sendText(
          socket,
          limited
            ? 'The scheduling assistant is busy. Please call back later or contact clinic staff.'
            : 'I could not complete that request. Please try again or contact clinic staff.',
        );
        if (error instanceof Error && error.name !== 'AbortError') {
          // Deliberately do not log provider messages or caller text; they may contain sensitive data.
          console.error('ClinicLoop turn failed.');
        }
      })
      .finally(() => {
        clearTimeout(acknowledgement);
        if (currentSession.isCurrentTurn(turn.id, turn.signal)) listen();
      });
  };

  socket.on('message', (raw: RawData) => {
    if (closed || ending) return;
    let frame: Record<string, unknown>;
    try {
      frame = parseFrame(raw);
      malformedFrames = 0;
    } catch {
      if (session) listen();
      session?.interrupt();
      malformedFrames += 1;
      record(logger, session, 'malformed_frame');
      if (session) sendText(socket, 'Sorry, I could not understand that message. Please try again.');
      if (malformedFrames >= 3) closeWithPolicyError('Invalid protocol frames');
      return;
    }

    const type = frame.type;
    if (type === 'interrupt') {
      // This path is synchronous and intentionally bypasses all awaited work.
      if (session) listen();
      session?.interrupt();
      record(logger, session, 'interrupt');
      return;
    }

    if (type === 'setup') {
      if (session) return closeWithPolicyError('Duplicate setup');
      const setup = frame as unknown as SetupFrame;
      if (!isSafeCallSid(setup.callSid)) {
        closeWithPolicyError('Invalid call identifier');
        return;
      }
      let fromPhone: string;
      try {
        const client = /^client:clinic_(\d{12})$/.exec(setup.from);
        fromPhone = client && browserConfig() ? `+999${client[1]}` : normalizePhoneE164(setup.from);
      } catch {
        closeWithPolicyError('A verified E.164 caller number is required');
        return;
      }
      let allowed = false;
      try {
        allowed = withinCallBudget(dependencies.database, fromPhone, limits);
      } catch {
        console.warn('Could not check the call budget.');
      }
      if (!allowed) {
        return finish('This demo is not available for this caller right now. Goodbye.');
      }
      listen();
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

    listen();
    if (type === 'prompt') {
      if (frame.last !== true) {
        record(logger, session, 'prompt_interim');
        return;
      }
      if (
        typeof frame.voicePrompt !== 'string' ||
        frame.voicePrompt.trim().length === 0 ||
        frame.voicePrompt.length > 2_000
      ) {
        session.interrupt();
        record(logger, session, 'malformed_frame');
        sendText(socket, 'Sorry, I did not catch that. Please say a shorter request.');
        return;
      }
      record(logger, session, 'prompt_received');
      runTurn(frame.voicePrompt);
      return;
    }

    if (type === 'dtmf') {
      session.interrupt();
      record(logger, session, 'dtmf_received');
      const digit = typeof frame.digit === 'string' ? frame.digit : '';
      if (!/^[0-9*#]$/.test(digit)) {
        sendText(socket, 'I did not recognize that keypad entry. Please say what appointment help you need.');
        return;
      }
      if ((digit === '1' || digit === '2') && resolveLanguageConfiguration().bilingualEnabled) {
        session.tamil = digit === '2';
        const lang = session.tamil ? 'ta-IN' : 'en-IN';
        socket.send(JSON.stringify({ type: 'language', ttsLanguage: lang, transcriptionLanguage: lang }));
        sendText(
          socket,
          session.tamil
            ? 'வணக்கம். முன்பதிவு செய்யவா, மாற்றவா அல்லது ரத்து செய்யவா?'
            : 'English selected. What would you like to do?',
        );
        return;
      }
      if (digit === '0') {
        const turn = session.beginTurn();
        const response = `I cannot transfer this demo call. Please contact ${CLINIC_NAME} staff directly.`;
        session.queueResponse(turn.id, response);
        const queued = session.takeResponse(turn.id);
        if (queued) sendText(socket, queued);
        record(logger, session, 'turn_completed');
        return;
      }
      runTurn(`The caller pressed ${digit} on the keypad.`);
      return;
    }

    session.interrupt();
    record(logger, session, 'unexpected_frame');
    sendText(socket, 'I could not process that message. Please continue by speaking.');
  });

  socket.on('close', () => {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    clearTimeout(lifetime);
    record(logger, session, 'connection_closed');
    session?.close();
    session = null;
  });

  socket.on('error', () => {
    if (closed) return;
    record(logger, session, 'turn_error');
    session?.close();
    socket.terminate();
  });
}
