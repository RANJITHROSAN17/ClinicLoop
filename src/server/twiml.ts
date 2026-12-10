import { CLINIC_NAME, CLINIC_TIMEZONE } from '../config.js';

export interface ConversationRelayTwimlOptions {
  language?: string;
  welcomeGreeting?: string;
  clinicName?: string;
  timezone?: string;
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function validateWebSocketUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error('Conversation Relay URL must be an absolute WSS URL.'); }
  if (url.protocol !== 'wss:' || !url.hostname || url.username || url.password || url.hash) {
    throw new Error('Conversation Relay URL must be an absolute WSS URL without credentials or a fragment.');
  }
  return url.toString();
}

export function buildConversationRelayTwiml(
  relayUrl: string,
  options: ConversationRelayTwimlOptions = {},
): string {
  const url = validateWebSocketUrl(relayUrl);
  const language = options.language ?? process.env.CONVERSATION_RELAY_LANGUAGE ?? 'en-US';
  if (!/^[a-z]{2,3}-[A-Z]{2}$/.test(language)) throw new Error('Conversation Relay language must be a BCP-47 language-region tag.');
  const clinicName = options.clinicName ?? CLINIC_NAME;
  const timezone = options.timezone ?? CLINIC_TIMEZONE;
  const welcomeGreeting = options.welcomeGreeting ?? `Welcome to ${clinicName}. I can help with appointment administration.`;
  if (welcomeGreeting.length < 1 || welcomeGreeting.length > 300) throw new Error('Conversation Relay greeting must be 1 to 300 characters.');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    '  <Connect>',
    `    <ConversationRelay url="${escapeXml(url)}" language="${escapeXml(language)}" welcomeGreeting="${escapeXml(welcomeGreeting)}" interruptible="any" dtmfDetection="true">`,
    `      <Parameter name="clinicName" value="${escapeXml(clinicName)}" />`,
    `      <Parameter name="timezone" value="${escapeXml(timezone)}" />`,
    '    </ConversationRelay>',
    '  </Connect>',
    '</Response>',
  ].join('\n');
}
