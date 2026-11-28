import { describe, expect, it } from 'vitest';
import { parseAmountToCents } from './amount';

describe('parseAmountToCents', () => {
  it.each([
    ['1234.56', 123456],
    ['-1234.56', -123456],
    ['10', 1000],
    ['10.5', 1050],
    ['0.01', 1],
    ['-0', 0],
    ['  42.00 ', 4200],
    ['9999999999999.99', 999999999999999],
  ])('converte %s para %s centavos', (raw, expected) => {
    expect(parseAmountToCents(raw)).toBe(expected);
  });

  it('não sofre erro de ponto flutuante', () => {
    // 0.29 * 100 === 28.999999999999996 em float
    expect(parseAmountToCents('0.29')).toBe(29);
  });

  it.each(['', 'abc', '1,234.56', '1.234', '12.', '.50', '+10', '1e3', '10000000000000.00'])(
    'rejeita %s',
    (raw) => {
      expect(parseAmountToCents(raw)).toBeNull();
    },
  );
});
