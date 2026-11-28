/** Moeda de referência: valores convertidos são sempre em reais. */
export const BASE_CURRENCY = 'BRL';

/** Moedas com cotação PTAX publicada pelo Banco Central (endpoint /Moedas da API Olinda). */
export const PTAX_CURRENCIES = [
  'AUD',
  'CAD',
  'CHF',
  'DKK',
  'EUR',
  'GBP',
  'JPY',
  'NOK',
  'SEK',
  'USD',
] as const;

export type PtaxCurrency = (typeof PTAX_CURRENCIES)[number];

const SUPPORTED_CURRENCIES: ReadonlySet<string> = new Set([BASE_CURRENCY, ...PTAX_CURRENCIES]);

export function isSupportedCurrency(code: string): boolean {
  return SUPPORTED_CURRENCIES.has(code);
}
