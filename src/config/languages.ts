/** Stable language label for product defaults and tests. */
export const DEFAULT_LANGUAGE = 'en' as const;
export const DEFAULT_RELAY_LANGUAGE = 'en-US' as const;

/** Optional bilingual locale pair. Do not use until the Relay account is verified for both. */
export const BILINGUAL_TAMIL_LOCALES = ['ta-IN', 'en-IN'] as const;
export type BilingualTamilLocale = (typeof BILINGUAL_TAMIL_LOCALES)[number];

export interface LanguageConfiguration {
  /** Always English; the application never silently changes its guaranteed default. */
  defaultLanguage: typeof DEFAULT_LANGUAGE;
  /** ConversationRelay stays on the known-safe US English locale in this milestone. */
  relayLanguage: typeof DEFAULT_RELAY_LANGUAGE;
  bilingualRequested: boolean;
  bilingualEnabled: boolean;
  bilingualLocales: readonly BilingualTamilLocale[] | readonly [];
  providerVerificationRequired: boolean;
}

function isExplicitTrue(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'true';
}

/**
 * Tamil/Indian-English mode is a two-key opt-in: the feature flag must be true
 * AND an operator must explicitly attest that both configured ConversationRelay
 * STT and TTS locales/voices have been verified. Without both, the prompt stays
 * English-only and the Relay locale remains en-US.
 */
export function resolveLanguageConfiguration(env: NodeJS.ProcessEnv = process.env): LanguageConfiguration {
  const bilingualRequested = isExplicitTrue(env.ENABLE_BILINGUAL_TAMIL);
  const providerVerified = isExplicitTrue(env.CONVERSATION_RELAY_BILINGUAL_VERIFIED);
  const bilingualEnabled = bilingualRequested && providerVerified;
  return {
    defaultLanguage: DEFAULT_LANGUAGE,
    relayLanguage: DEFAULT_RELAY_LANGUAGE,
    bilingualRequested,
    bilingualEnabled,
    bilingualLocales: bilingualEnabled ? BILINGUAL_TAMIL_LOCALES : [],
    providerVerificationRequired: bilingualRequested && !providerVerified,
  };
}
