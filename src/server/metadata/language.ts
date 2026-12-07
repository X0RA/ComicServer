export function languageCode(value?: string | null): string | null {
  if (!value?.trim()) return null;
  const normalized = value.trim().toLowerCase();
  const languages: Record<string, string> = { english: 'en', eng: 'en', en: 'en', japanese: 'ja', jpn: 'ja', ja: 'ja', french: 'fr', fre: 'fr', fra: 'fr', fr: 'fr', spanish: 'es', spa: 'es', es: 'es', german: 'de', ger: 'de', deu: 'de', de: 'de', italian: 'it', ita: 'it', it: 'it' };
  return languages[normalized] ?? normalized;
}
