import { randomUUID } from 'node:crypto';
import {
  GoogleGenAI,
  Type,
  type Schema,
  type Content,
  type FunctionDeclaration,
  type Part,
} from '@google/genai';
import type { ChatCompletionTool } from 'openai/resources/chat/completions';
import type { AgentChatMessage, LlmToolCall } from './call-state.js';
import type { AgentProvider, AgentResponse, ReadProgress } from './llm.js';
import { voicePrompt } from './prompts.js';

const UNUSED_TYPE = 'not_applicable';

// Translate only the scheduling tools' flat object schemas to Gemini's native
// declaration format. The server still validates all arguments before use.
function declaration(fn: Extract<ChatCompletionTool, { type: 'function' }>['function']): FunctionDeclaration {
  const base = { name: fn.name, description: fn.description ?? '' };
  const fields = fn.parameters?.properties ?? {};
  const properties: Record<string, Schema> = {};
  for (const [key, field] of Object.entries(fields)) {
    const type =
      field.type === 'string'
        ? Type.STRING
        : field.type === 'integer'
          ? Type.INTEGER
          : field.type === 'boolean'
            ? Type.BOOLEAN
            : null;
    if (!type) throw new Error('Unsupported Gemini tool parameter type.');
    properties[key] = { type };
    if (field.description) properties[key].description = field.description;
    // Gemini rejects empty enum members. Only the proposal schema uses an
    // empty appointment type, for actions that reference an existing booking.
    if (fn.name === 'prepare_confirmation' && key === 'appointmentType') {
      properties[key].enum = field.enum.map((value: string) => (value === '' ? UNUSED_TYPE : value));
      properties[key].description =
        `Use ${UNUSED_TYPE} for cancel or reschedule. For book or join_waitlist use the requested appointment type.`;
    } else if (field.enum) properties[key].enum = field.enum;
  }
  // Do not send an empty OBJECT schema for find_my_appointments.
  if (!Object.keys(properties).length) return base;
  return {
    ...base,
    parameters: { type: Type.OBJECT, properties, required: fn.parameters?.required as string[] },
  };
}

/** Gemini Developer API. Only the application orchestrator is allowed to execute tools. */
export class GeminiProvider implements AgentProvider {
  readonly mode = 'gemini' as const;
  readonly #client: GoogleGenAI;
  readonly #declarations: FunctionDeclaration[];
  // Preserve opaque provider signatures for follow-up requests, scoped to the call's history.
  readonly #parts = new WeakMap<LlmToolCall, Part[]>();

  constructor(
    apiKey: string,
    private readonly model: string,
    tools: readonly ChatCompletionTool[],
  ) {
    this.#client = new GoogleGenAI({
      apiKey,
      vertexai: false,
      // SDK timeout also sends X-Server-Timeout. Gemini rejects deadlines below
      // 10 seconds, so enforce our shorter local limit only via abortSignal.
      httpOptions: { retryOptions: { attempts: 1 } },
    });
    this.#declarations = tools.flatMap((tool) =>
      tool.type === 'function' ? [declaration(tool.function)] : [],
    );
  }

  #contents(messages: readonly AgentChatMessage[]): Content[] {
    const contents: Content[] = [];
    for (const message of messages) {
      if (message.role === 'tool') {
        if (!message.name) throw new Error('Missing tool name.');
        const call = contents.at(-1)?.parts?.find((p) => p.functionCall)?.functionCall;
        if (!call || call.name !== message.name || (call.id && call.id !== message.tool_call_id))
          throw new Error('Unmatched tool response.');
        contents.push({
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: message.name,
                ...(call.id ? { id: call.id } : {}),
                response: JSON.parse(message.content),
              },
            },
          ],
        });
      } else if (message.role === 'assistant' && message.tool_calls) {
        const parts = this.#parts.get(message.tool_calls[0]!);
        if (!parts) throw new Error('Missing Gemini call context.');
        contents.push({ role: 'model', parts });
      } else if (message.content) {
        contents.push({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: message.content }],
        });
      }
    }
    return contents;
  }

  async complete(
    messages: readonly AgentChatMessage[],
    signal: AbortSignal,
    progress?: ReadProgress,
    tamil?: boolean,
  ): Promise<AgentResponse> {
    signal.throwIfAborted();
    const abortSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
    const stream = await this.#client.models.generateContentStream({
      model: this.model,
      contents: this.#contents(messages),
      config: {
        abortSignal,
        systemInstruction: voicePrompt(tamil),
        maxOutputTokens: 1024,
        tools: [{ functionDeclarations: this.#declarations }],
        automaticFunctionCalling: { disable: true },
      },
    });
    const parts: Part[] = [];
    let stop = false;
    let tool: LlmToolCall | undefined;
    let text = '';
    for await (const chunk of stream) {
      abortSignal.throwIfAborted();
      const candidate = chunk.candidates?.[0];
      if (!candidate) continue;
      const reason = candidate.finishReason;
      if (reason === 'MAX_TOKENS') throw new Error('Incomplete Gemini response: token limit reached.');
      if (reason === 'MALFORMED_FUNCTION_CALL') throw new Error('Gemini returned a malformed tool call.');
      if (stop || (reason && reason !== 'FINISH_REASON_UNSPECIFIED' && reason !== 'STOP'))
        throw new Error('Incomplete Gemini response.');
      stop = candidate.finishReason === 'STOP';
      for (const part of candidate.content?.parts ?? []) {
        if (part.thought) continue;
        parts.push(part);
        text += part.text ?? '';
        const call = part.functionCall;
        if (!call) continue;
        const name = call.name;
        if (tool || !name || !this.#declarations.some((d) => d.name === name))
          throw new Error('Unexpected Gemini tool call.');
        // Normalize only the internal proposal; preserve the original signed Gemini parts.
        const args = { ...call.args };
        if (name === 'prepare_confirmation' && args.appointmentType === UNUSED_TYPE) {
          args.appointmentType = '';
        }
        tool = { id: call.id || randomUUID(), name, arguments: JSON.stringify(args) };
        if (name === 'check_slots' || name === 'find_my_appointments') progress?.(name);
      }
    }
    abortSignal.throwIfAborted();
    if (!stop) throw new Error('Incomplete Gemini response.');
    if (!tool) return { text, toolCalls: [] };
    this.#parts.set(tool, parts);
    return { text: null, toolCalls: [tool] };
  }
}
