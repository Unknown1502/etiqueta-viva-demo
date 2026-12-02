import en from './i18n/en.json';
import es from './i18n/es.json';

export type UiLanguage = 'es' | 'en';
export type MessageKey = keyof typeof es;

const dictionaries: Record<UiLanguage, Record<MessageKey, string>> = { es, en };

/** The exact I8 notice (SAFE-003). It is shown unchanged in every UI language and is never paraphrased or translated. */
export const I8_NOTICE: string = es['reader.none'];

export function message(language: UiLanguage, key: MessageKey): string {
  return dictionaries[language][key];
}

export function hasMessageKey(value: string): value is MessageKey {
  return Object.prototype.hasOwnProperty.call(es, value) && Object.prototype.hasOwnProperty.call(en, value);
}
