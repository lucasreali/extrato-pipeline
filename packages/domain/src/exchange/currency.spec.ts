import { describe, expect, it } from 'vitest';
import { isSupportedCurrency } from './currency';
import { addDays } from './iso-date';

describe('isSupportedCurrency', () => {
  it.each(['BRL', 'USD', 'EUR', 'JPY', 'SEK'])('aceita %s', (code) => {
    expect(isSupportedCurrency(code)).toBe(true);
  });

  it.each(['ARS', 'BTC', 'usd', ''])('rejeita %s (sem PTAX)', (code) => {
    expect(isSupportedCurrency(code)).toBe(false);
  });
});

describe('addDays', () => {
  it('atravessa meses, anos e ano bissexto', () => {
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2024-12-31', 1)).toBe('2025-01-01');
    expect(addDays('2024-03-01', -10)).toBe('2024-02-20');
  });
});
