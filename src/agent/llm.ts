import OpenAI from 'openai';
import type { ChatCompletionMessageParam, ChatCompletionTool } from 'openai/resources/chat/completions';
import type { AgentChatMessage, LlmToolCall } from './call-state.js';
import { buildSystemPrompt } from './prompts.js';

export type AgentToolName = 'check_slots' | 'find_my_appointments' | 'prepare_confirmation';

export interface AgentResponse {
  text: string | null;
  toolCalls: LlmToolCall[];
}

export interface AgentProvider {
  readonly mode: 'mock' | 'openai';
  complete(messages: readonly AgentChatMessage[], signal: AbortSignal): Promise<AgentResponse>;
}

export const AGENT_TOOL_DEFINITIONS: readonly ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'check_slots',
      description: 'Find future available clinic appointment slots. Do not include medical or symptom details.',
      strict: true,
      parameters: {
        type: 'object', additionalProperties: false,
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
      description: 'Find the active appointments belonging to the verified caller. Never look up another person.',
      strict: true,
      parameters: { type: 'object', additionalProperties: false, required: [], properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'prepare_confirmation',
      description: 'Stage an administrative action for server-generated exact read-back. This never writes to the database and does not issue a confirmation token.',
      strict: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'slotId', 'appointmentType', 'appointmentId', 'newSlotId', 'windowStart', 'windowEnd', 'smsConsent'],
        properties: {
          action: { type: 'string', enum: ['book', 'cancel', 'reschedule', 'join_waitlist'] },
          slotId: { type: 'string', description: 'Slot ID for book; empty string otherwise.' },
          appointmentType: { type: 'string', enum: ['general_consultation', 'follow_up', 'vaccination', ''], description: 'Required for book and join_waitlist; empty otherwise.' },
          appointmentId: { type: 'string', description: 'Caller-owned appointment ID for cancel/reschedule; empty otherwise.' },
          newSlotId: { type: 'string', description: 'Available slot ID for reschedule; empty otherwise.' },
          windowStart: { type: 'string', description: 'RFC 3339 start for join_waitlist; empty otherwise.' },
          windowEnd: { type: 'string', description: 'RFC 3339 end for join_waitlist; empty otherwise.' },
          smsConsent: { type: 'boolean', description: 'True only if the caller explicitly consented to SMS waitlist offers.' },
        },
      },
    },
  },
];

function toOpenAIMessages(messages: readonly AgentChatMessage[]): ChatCompletionMessageParam[] {
  return messages.map((message): ChatCompletionMessageParam => {
    if (message.role === 'user') return { role: 'user', content: message.content };
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.tool_call_id, content: message.content, ...(message.name ? { name: message.name } : {}) };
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
    this.#client = new OpenAI({ apiKey });
    this.#model = model;
  }

  async complete(messages: readonly AgentChatMessage[], signal: AbortSignal): Promise<AgentResponse> {
    const completion = await this.#client.chat.completions.create({
      model: this.#model,
      messages: [
        { role: 'system', content: buildSystemPrompt() },
        ...toOpenAIMessages(messages),
      ],
      tools: [...AGENT_TOOL_DEFINITIONS],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      max_completion_tokens: 500,
    }, { signal });
    const choice = completion.choices[0];
    if (!choice) return { text: 'I could not complete that request. Please try again or contact clinic staff.', toolCalls: [] };
    return {
      text: choice.message.content,
      toolCalls: (choice.message.tool_calls ?? []).flatMap((call) => call.type === 'function' ? [{
        id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      }] : []),
    };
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

function emptyDraftFields(action: string, values: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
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
    if (last?.role === 'tool' && last.name === 'check_slots') {
      let envelope: { ok?: boolean; data?: { slots?: Array<{ slotId: string; appointmentType: string }> } };
      try { envelope = JSON.parse(last.content) as typeof envelope; }
      catch { return { text: 'I could not read the availability result. Please try again.', toolCalls: [] }; }
      const slot = envelope.data?.slots?.[0];
      if (!envelope.ok || !slot) return { text: 'I could not find a future slot in that window. Would you like a different date?', toolCalls: [] };
      return toolCall('prepare_confirmation', 'mock-prepare-book', emptyDraftFields('book', {
        slotId: slot.slotId, appointmentType: slot.appointmentType,
      }));
    }
    if (last?.role === 'tool' && last.name === 'find_my_appointments') {
      let envelope: { ok?: boolean; data?: { appointments?: Array<{ appointmentId: string }> } };
      try { envelope = JSON.parse(last.content) as typeof envelope; }
      catch { return { text: 'I could not read the appointment list. Please try again.', toolCalls: [] }; }
      const appointment = envelope.data?.appointments?.[0];
      if (!envelope.ok || !appointment) return { text: 'I could not find an upcoming appointment for this caller. Would you like to book one?', toolCalls: [] };
      return toolCall('prepare_confirmation', 'mock-prepare-cancel', emptyDraftFields('cancel', { appointmentId: appointment.appointmentId }));
    }

    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    const text = lastUser?.role === 'user' ? lastUser.content.toLowerCase() : '';
    const priorAssistant = [...messages].reverse().find((message) => message.role === 'assistant');
    const priorAssistantAskedType = priorAssistant?.role === 'assistant' &&
      typeof priorAssistant.content === 'string' && /which appointment type/i.test(priorAssistant.content);
    if (/\bcancel\b|\breschedule\b|\bmove my appointment\b/.test(text)) {
      return toolCall('find_my_appointments', 'mock-find-appointments', {});
    }

    const appointmentType = detectAppointmentType(text);
    if (/\b(book|schedule|appointment|reserve)\b/.test(text) || (priorAssistantAskedType && appointmentType)) {
      if (!appointmentType) {
        return { text: 'I can help with booking. Which appointment type do you need: general consultation, follow-up, or vaccination?', toolCalls: [] };
      }
      const now = new Date();
      const end = new Date(now.getTime() + 14 * 86_400_000);
      return toolCall('check_slots', 'mock-check-slots', {
        appointmentType,
        windowStart: now.toISOString(),
        windowEnd: end.toISOString(),
        limit: 5,
      });
    }

    if (/\b(waitlist|earlier slot|cancellation list)\b/.test(text)) {
      return { text: 'I can add you to an opt-in SMS waitlist. Please tell me the appointment type and the exact date and time window you can attend, and confirm that you consent to SMS offers.', toolCalls: [] };
    }
    return { text: 'I can help book, reschedule, or cancel an appointment, or add you to an opt-in waitlist. What would you like to do?', toolCalls: [] };
  }
}

export function createAgentProvider(env: NodeJS.ProcessEnv = process.env): AgentProvider {
  const mode = env.AGENT_MODE?.trim().toLowerCase() || 'auto';
  const apiKey = env.OPENAI_API_KEY?.trim() || '';
  const model = env.OPENAI_MODEL?.trim() || 'gpt-4o-mini';
  if (!['auto', 'mock', 'openai'].includes(mode)) throw new Error('AGENT_MODE must be auto, mock, or openai.');
  if (mode === 'mock' || (mode === 'auto' && !apiKey)) return new MockProvider();
  if (!apiKey) throw new Error('OPENAI_API_KEY is required when AGENT_MODE=openai.');
  return new OpenAIProvider(apiKey, model);
}
