import { resolveLanguageConfiguration } from '../config/languages.js';
import { CLINIC_NAME, CLINIC_TIMEZONE } from '../config.js';

export interface ConversationRelayTwimlOptions {
  language?: string;
  welcomeGreeting?: string;
  clinicName?: string;
  timezone?: string;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function validateWebSocketUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Conversation Relay URL must be an absolute WSS URL.');
  }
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
  const bilingual = resolveLanguageConfiguration().bilingualEnabled;
  const languages = bilingual
    ? ['ta-IN', 'en-IN'].map((code) => {
        const key = code === 'ta-IN' ? 'TAMIL' : 'INDIAN_ENGLISH';
        const voice = process.env[`${key}_VOICE`]?.trim();
        const tts = process.env[`${key}_TTS_PROVIDER`]?.trim();
        const stt = process.env[`${key}_STT_PROVIDER`]?.trim();
        if (!voice || !tts || !stt)
          throw new Error(`Bilingual Relay requires ${key} voice and both providers.`);
        return `      <Language code="${code}" ttsProvider="${escapeXml(tts)}" voice="${escapeXml(voice)}" transcriptionProvider="${escapeXml(stt)}" />`;
      })
    : [];
  const language = options.language ?? process.env.CONVERSATION_RELAY_LANGUAGE ?? 'en-US';
  if (!/^[a-z]{2,3}-[A-Z]{2}$/.test(language))
    throw new Error('Conversation Relay language must be a BCP-47 language-region tag.');
  const clinicName = options.clinicName ?? CLINIC_NAME;
  const timezone = options.timezone ?? CLINIC_TIMEZONE;
  const welcomeGreeting =
    options.welcomeGreeting ??
    `Welcome to ${clinicName}. I’m the AI scheduling assistant for this demo. Please don’t share health details. ${bilingual ? 'Press 2 for Tamil or 1 for Indian English.' : 'How can I help with your appointment?'}`;
  if (welcomeGreeting.length < 1 || welcomeGreeting.length > 300)
    throw new Error('Conversation Relay greeting must be 1 to 300 characters.');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    '  <Connect>',
    `    <ConversationRelay url="${escapeXml(url)}" language="${escapeXml(language)}" welcomeGreeting="${escapeXml(welcomeGreeting)}" interruptible="any" dtmfDetection="true">`,
    ...languages,
    `      <Parameter name="clinicName" value="${escapeXml(clinicName)}" />`,
    `      <Parameter name="timezone" value="${escapeXml(timezone)}" />`,
    '    </ConversationRelay>',
    '  </Connect>',
    '</Response>',
  ].join('\n');
}
