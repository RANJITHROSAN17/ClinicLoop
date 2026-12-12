import { requestedWindow } from '../domain/calendar.js';
import { CLINIC_TIMEZONE } from '../config.js';
import OpenAI from 'openai';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import type { AgentChatMessage, LlmToolCall } from './call-state.js';
import { voicePrompt } from './prompts.js';
import { GeminiProvider } from './gemini.js';

export type AgentToolName = 'check_slots' | 'find_my_appointments' | 'prepare_confirmation';

export interface AgentResponse {
  text: string | null;
  toolCalls: LlmToolCall[];
}

// A streaming provider may announce an allowlisted read operation, never a partial result.
export type ReadProgress = (operation: 'check_slots' | 'find_my_appointments') => void;

export interface AgentProvider {
  readonly mode: 'mock' | 'openai' | 'gemini';
  complete(
    messages: readonly AgentChatMessage[],
    signal: AbortSignal,
    progress?: ReadProgress,
    tamil?: boolean,
  ): Promise<AgentResponse>;
}

export const AGENT_TOOL_DEFINITIONS: readonly ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'check_slots',
      description:
        'Find future available clinic appointment slots. Do not include medical or symptom details.',
      strict: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['appointmentType', 'windowStart', 'windowEnd', 'limit'],
        properties: {
          appointmentType: { type: 'string', enum: ['general_consultation', 'follow_up', 'vaccination'] },
          windowStart: { type: 'string' },
          windowEnd: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_my_appointments',
      description:
        'Find the active appointments belonging to the verified caller. Never look up another person.',
      strict: true,
      parameters: { type: 'object', additionalProperties: false, required: [], properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'prepare_confirmation',
      description:
        'Stage an administrative action for server-generated exact read-back. This never writes to the database and does not issue a confirmation token.',
      strict: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: [
          'action',
          'slotId',
          'appointmentType',
          'appointmentId',
          'newSlotId',
          'windowStart',
          'windowEnd',
          'smsConsent',
        ],
        properties: {
          action: { type: 'string', enum: ['book', 'cancel', 'reschedule', 'join_waitlist'] },
          slotId: { type: 'string', description: 'Slot ID for book; empty string otherwise.' },
          appointmentType: {
            type: 'string',
            enum: ['general_consultation', 'follow_up', 'vaccination', ''],
            description: 'Required for book and join_waitlist; empty otherwise.',
          },
          appointmentId: {
            type: 'string',
            description: 'Caller-owned appointment ID for cancel/reschedule; empty otherwise.',
          },
          newSlotId: { type: 'string', description: 'Available slot ID for reschedule; empty otherwise.' },
          windowStart: { type: 'string', description: 'RFC 3339 start for join_waitlist; empty otherwise.' },
          windowEnd: { type: 'string', description: 'RFC 3339 end for join_waitlist; empty otherwise.' },
          smsConsent: {
            type: 'boolean',
            description: 'True only if the caller explicitly consented to SMS waitlist offers.',
          },
        },
      },
    },
  },
];

function toOpenAIMessages(messages: readonly AgentChatMessage[]): ChatCompletionMessageParam[] {
  return messages.map((message): ChatCompletionMessageParam => {
    if (message.role === 'user') return { role: 'user', content: message.content };
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.tool_call_id, content: message.content };
    }
    if (message.tool_calls) {
      return {
        role: 'assistant',
        content: message.content,
        tool_calls: message.tool_calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      };
    }
    return { role: 'assistant', content: message.content };
  });
}

export class OpenAIProvider implements AgentProvider {
  readonly mode = 'openai' as const;
  readonly #client: OpenAI;
  readonly #model: string;

  constructor(apiKey: string, model = 'gpt-4o-mini') {
    if (!apiKey.trim()) throw new Error('OPENAI_API_KEY is required for live OpenAI mode.');
    this.#client = new OpenAI({ apiKey, timeout: 8_000, maxRetries: 0 });
    this.#model = model;
  }

  async complete(
    messages: readonly AgentChatMessage[],
    signal: AbortSignal,
    progress?: ReadProgress,
    tamil?: boolean,
  ): Promise<AgentResponse> {
    const stream = await this.#client.chat.completions.create(
      {
        model: this.#model,
        stream: true,
        messages: [
          {
            role: 'system',
            content: voicePrompt(tamil),
          },
          ...toOpenAIMessages(messages),
        ],
        tools: [...AGENT_TOOL_DEFINITIONS],
        tool_choice: 'auto',
        parallel_tool_calls: false,
        max_completion_tokens: 500,
      },
      { signal },
    );
    let text = '';
    let finish: string | null = null;
    const calls = new Map<number, LlmToolCall>();
    for await (const chunk of stream) {
      signal.throwIfAborted();
      const choice = chunk.choices[0];
      if (!choice) continue;
      text += choice.delta.content ?? '';
      finish = choice.finish_reason ?? finish;
      for (const part of choice.delta.tool_calls ?? []) {
        const call = calls.get(part.index) ?? { id: '', name: '', arguments: '' };
        if (part.id) call.id = part.id;
        if (part.function?.name) {
          call.name += part.function.name;
          if (call.name === 'check_slots' || call.name === 'find_my_appointments') progress?.(call.name);
        }
        call.arguments += part.function?.arguments ?? '';
        calls.set(part.index, call);
      }
    }
    signal.throwIfAborted();
    // A dropped stream must not stage a half-parsed tool call or speak a truncated answer.
    if (finish === 'stop' && !calls.size) return { text, toolCalls: [] };
    const toolCalls = [...calls.values()];
    if (finish !== 'tool_calls' || toolCalls.length !== 1 || !toolCalls[0]?.id || !toolCalls[0].name) {
      throw new Error('Incomplete model turn');
    }
    return { text: null, toolCalls };
  }
}

function abortIfNeeded(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function detectAppointmentType(text: string): 'general_consultation' | 'follow_up' | 'vaccination' | null {
  const normalized = text.toLowerCase();
  if (/\bvaccin\w*\b/.test(normalized)) return 'vaccination';
  if (/\bfollow[ -]?up\b/.test(normalized)) return 'follow_up';
  if (/\bgeneral\b|\bconsultation\b/.test(normalized)) return 'general_consultation';
  return null;
}

function toolCall(name: AgentToolName, id: string, args: Record<string, unknown>): AgentResponse {
  return { text: null, toolCalls: [{ id, name, arguments: JSON.stringify(args) }] };
}

function emptyDraftFields(
  action: string,
  values: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    action,
    slotId: '',
    appointmentType: '',
    appointmentId: '',
    newSlotId: '',
    windowStart: '',
    windowEnd: '',
    smsConsent: false,
    ...values,
  };
}

/** Deterministic, local-only conversational provider used when no OpenAI key is set. */
export class MockProvider implements AgentProvider {
  readonly mode = 'mock' as const;

  async complete(messages: readonly AgentChatMessage[], signal: AbortSignal): Promise<AgentResponse> {
    abortIfNeeded(signal);
    const last = messages.at(-1);
    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    const text = lastUser?.content.toLowerCase() ?? '';
    const currentTurn = messages.slice(lastUser ? messages.lastIndexOf(lastUser) + 1 : 0);
    const prior = messages.slice(0, lastUser ? messages.lastIndexOf(lastUser) : 0);
    const proposal = [...prior]
      .reverse()
      .find((m) => m.role === 'assistant' && m.content?.startsWith('Please confirm:'));
    const lastReply = [...prior].reverse().find((m) => m.role === 'assistant')?.content;
    const correcting =
      proposal &&
      (lastReply === proposal.content || lastReply?.startsWith('The read-back was interrupted')) &&
      /\b(instead|actually|make that|sorry|rather|tomorrow|next week|afternoon|morning)\b/.test(text);
    const rebooking = correcting && proposal?.content?.startsWith('Please confirm: book');
    const moving =
      !rebooking &&
      (/\b(reschedule|move|change)\b/.test(text) ||
        (correcting && proposal?.content?.startsWith('Please confirm: move')));
    const checking =
      /\b(availability|available|openings)\b/.test(text) && !/\b(book|reserve|schedule)\b/.test(text);
    const lookup = (appointmentType: string) => {
      const window = requestedWindow(text, new Date());
      return toolCall('check_slots', 'mock-check-slots', {
        appointmentType,
        ...window,
        limit: 25,
      });
    };
    if (last?.role === 'tool' && last.name === 'check_slots') {
      let envelope: {
        ok?: boolean;
        data?: { slots?: Array<{ slotId: string; appointmentType: string; startsAtUtc: string }> };
      };
      try {
        envelope = JSON.parse(last.content) as typeof envelope;
      } catch {
        return { text: 'I could not read the availability result. Please try again.', toolCalls: [] };
      }
      const exact = /\bat (\d{1,2}):([0-5]\d)\s*([ap])m\b/.exec(text);
      const slot = envelope.data?.slots?.find((candidate) => {
        if (exact) {
          const expected = `${String(Number(exact[1]) % 12 + (exact[3] === 'p' ? 12 : 0)).padStart(2, '0')}:${exact[2]}`;
          const actual = new Date(candidate.startsAtUtc).toLocaleTimeString('en-GB', {
            hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: CLINIC_TIMEZONE,
          });
          if (expected !== actual) return false;
        }
        const hour = Number(
          new Intl.DateTimeFormat('en-GB', {
            hour: '2-digit',
            hourCycle: 'h23',
            timeZone: CLINIC_TIMEZONE,
          }).format(new Date(candidate.startsAtUtc)),
        );
        return (
          (!text.includes('morning') || hour < 12) &&
          (!text.includes('afternoon') || (hour >= 12 && hour < 18))
        );
      });
      if (!envelope.ok || !slot)
        return {
          text: 'I could not find a future slot in that window. Would you like another date or to join the SMS waitlist?',
          toolCalls: [],
        };
      if (moving) {
        const found = currentTurn.find(
          (message) => message.role === 'tool' && message.name === 'find_my_appointments',
        );
        const appointmentId =
          found?.role === 'tool'
            ? JSON.parse(found.content).data?.appointments?.find(
                (a: { appointmentType: string }) => a.appointmentType === slot.appointmentType,
              )?.appointmentId
            : null;
        if (!appointmentId) return { text: 'Which appointment would you like to move?', toolCalls: [] };
        return toolCall(
          'prepare_confirmation',
          'mock-prepare-move',
          emptyDraftFields('reschedule', {
            appointmentId,
            newSlotId: slot.slotId,
          }),
        );
      }
      if (checking) {
        const time = new Date(slot.startsAtUtc).toLocaleString('en-IN', {
          timeZone: CLINIC_TIMEZONE,
          dateStyle: 'medium',
          timeStyle: 'short',
        });
        return {
          text: `The next opening is ${time}. To book, say book a ${slot.appointmentType.replaceAll('_', ' ')}.`,
          toolCalls: [],
        };
      }
      return toolCall(
        'prepare_confirmation',
        'mock-prepare-book',
        emptyDraftFields('book', {
          slotId: slot.slotId,
          appointmentType: slot.appointmentType,
        }),
      );
    }
    if (last?.role === 'tool' && last.name === 'find_my_appointments') {
      let envelope: {
        ok?: boolean;
        data?: { appointments?: Array<{ appointmentId: string; appointmentType: string }> };
      };
      try {
        envelope = JSON.parse(last.content) as typeof envelope;
      } catch {
        return { text: 'I could not read the appointment list. Please try again.', toolCalls: [] };
      }
      const requested = detectAppointmentType(text);
      const matches =
        envelope.data?.appointments?.filter((a) => !requested || a.appointmentType === requested) ?? [];
      const appointment = matches[0];
      if (!envelope.ok || !appointment)
        return {
          text: 'I could not find an upcoming appointment for this caller. Would you like to book one?',
          toolCalls: [],
        };
      if (matches.length > 1)
        return {
          text: 'I found several appointments. Please contact the front desk to choose one in this simulation.',
          toolCalls: [],
        };
      if (moving) return lookup(appointment.appointmentType);
      return toolCall(
        'prepare_confirmation',
        'mock-prepare-cancel',
        emptyDraftFields('cancel', { appointmentId: appointment.appointmentId }),
      );
    }

    const priorAssistant = [...messages].reverse().find((message) => message.role === 'assistant');
    const priorAssistantAskedType =
      priorAssistant?.role === 'assistant' &&
      typeof priorAssistant.content === 'string' &&
      /which appointment type/i.test(priorAssistant.content);
    if (moving || /\bcancel\b/.test(text)) {
      return toolCall('find_my_appointments', 'mock-find-appointments', {});
    }

    const appointmentType =
      detectAppointmentType(text) ?? (rebooking ? detectAppointmentType(proposal?.content ?? '') : null);
    if (/\b(waitlist|earlier slot|cancellation list)\b/.test(text)) {
      if (
        appointmentType &&
        /\bnext (seven|7) days\b/.test(text) &&
        /\bi consent to (sms|text)( offers)?[.!]*$/.test(text)
      ) {
        return toolCall(
          'prepare_confirmation',
          'mock-prepare-waitlist',
          emptyDraftFields('join_waitlist', {
            appointmentType,
            smsConsent: true,
            windowStart: new Date(Date.now() + 60_000).toISOString(),
            windowEnd: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          }),
        );
      }
      return {
        text: 'For this simulation, say: waitlist for a general consultation for the next seven days. I consent to SMS offers.',
        toolCalls: [],
      };
    }
    if (
      rebooking ||
      checking ||
      /\b(book|schedule|appointment|reserve)\b/.test(text) ||
      (priorAssistantAskedType && appointmentType)
    ) {
      if (!appointmentType) {
        return {
          text: 'I can help with booking. Which appointment type do you need: general consultation, follow-up, or vaccination?',
          toolCalls: [],
        };
      }
      return lookup(appointmentType);
    }

    return {
      text: 'I can help book, reschedule, or cancel an appointment, or add you to an opt-in waitlist. What would you like to do?',
      toolCalls: [],
    };
  }
}

export function createAgentProvider(env: NodeJS.ProcessEnv = process.env): AgentProvider {
  const mode = env.AGENT_MODE?.trim().toLowerCase() || 'auto';
  const apiKey = env.OPENAI_API_KEY?.trim() || '';
  const model = env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';
  if (mode === 'gemini') {
    const key = env.GEMINI_API_KEY?.trim();
    const name = env.GEMINI_MODEL?.trim().replace(/^models\//, '');
    if (!key) throw new Error('GEMINI_API_KEY is required when AGENT_MODE=gemini.');
    if (!name || !/^gemini-[a-zA-Z0-9.-]+$/.test(name))
      throw new Error('Set GEMINI_MODEL to a Gemini model ID with function calling enabled.');
    return new GeminiProvider(key, name, AGENT_TOOL_DEFINITIONS);
  }
  if (!['auto', 'mock', 'openai'].includes(mode))
    throw new Error('AGENT_MODE must be auto, mock, gemini, or openai.');
  if (mode === 'mock' || (mode === 'auto' && !apiKey)) return new MockProvider();
  if (!apiKey) throw new Error('OPENAI_API_KEY is required when AGENT_MODE=openai.');
  return new OpenAIProvider(apiKey, model);
}
