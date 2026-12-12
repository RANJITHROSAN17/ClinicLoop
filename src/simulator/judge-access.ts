import type { AgentProvider } from '../agent/llm.js';

// Only direct loopback clients, with the exact host and browser origin. Never trust forwarded headers.
export function localJudgeAccess(port: number, address?: string, host?: string, origin?: string) {
  return localJudgeHost(port, address, host) && origin === `http://${host}`;
}
export function localJudgeHost(port: number, address?: string, host?: string) {
  return (
    ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(address ?? '') &&
    [`localhost:${port}`, `127.0.0.1:${port}`].includes(host ?? '')
  );
}

// Count individual model requests, including tool follow-ups, across both callers and page resets.
export function limitJudgeRequests(agent: AgentProvider, limit = 30): AgentProvider {
  let used = 0;
  return {
    mode: agent.mode,
    async complete(...args) {
      if (used >= limit) throw Object.assign(new Error('Judge request limit reached'), { status: 429 });
      used++;
      return agent.complete(...args);
    },
  };
}
