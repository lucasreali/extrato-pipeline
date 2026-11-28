import { describe, expect, it } from 'vitest';
import { convertToBrlCents, type PtaxQuote, resolveApplicableRates } from './exchange-rate';

function quote(quotedOn: string, sellRate = '5.00000000'): PtaxQuote {
  return { currency: 'USD', quotedOn, buyRate: sellRate, sellRate };
}

describe('resolveApplicableRates', () => {
  it('usa a cotação do próprio dia útil e a da sexta no fim de semana', () => {
    // 2024-03-08 é sexta; 09 e 10 são sábado e domingo.
    const rates = resolveApplicableRates(
      [quote('2024-03-11', '5.2'), quote('2024-03-08', '5.1')],
      '2024-03-08',
      '2024-03-11',
    );

    expect(rates.map((rate) => [rate.referenceDate, rate.quotedOn])).toEqual([
      ['2024-03-08', '2024-03-08'],
      ['2024-03-09', '2024-03-08'],
      ['2024-03-10', '2024-03-08'],
      ['2024-03-11', '2024-03-11'],
    ]);
  });

  it('cobre feriados prolongados (Carnaval 2024: 12 e 13 de fevereiro)', () => {
    const rates = resolveApplicableRates(
      [quote('2024-02-09'), quote('2024-02-14')],
      '2024-02-09',
      '2024-02-14',
    );
    const carnival = rates.find((rate) => rate.referenceDate === '2024-02-13');
    expect(carnival?.quotedOn).toBe('2024-02-09');
  });

  it('não inventa cotação para dias antes da primeira cotação conhecida', () => {
    const rates = resolveApplicableRates([quote('2024-03-11')], '2024-03-09', '2024-03-12');
    expect(rates.map((rate) => rate.referenceDate)).toEqual(['2024-03-11', '2024-03-12']);
  });

  it('retorna vazio sem cotações', () => {
    expect(resolveApplicableRates([], '2024-03-01', '2024-03-31')).toEqual([]);
  });
});

describe('convertToBrlCents', () => {
  it.each([
    [10_000, '4.99370000', 49_937], // US$ 100,00 -> R$ 499,37
    [-15_075, '5.45370', -82_215], // -€ 150,75 × 5,4537 = -R$ 822,145275 -> -R$ 822,15
    [1_000_000, '0.03374', 33_740], // ¥ 10.000 -> R$ 337,40
    [1, '0.49', 0], // 0,49 centavo arredonda para baixo
    [1, '0.5', 1], // 0,5 centavo arredonda para cima (half-up)
    [-1, '0.5', -1],
    [0, '5.1', 0],
  ])('%s centavos × %s = %s centavos de real', (amount, rate, expected) => {
    expect(convertToBrlCents(amount, rate)).toBe(expected);
  });

  it('é exato onde ponto flutuante erraria', () => {
    // Em float: 999999999999999 * 5.4537 perde precisão nos últimos dígitos.
    expect(convertToBrlCents(999_999_999_999, '5.45370000')).toBe(5_453_699_999_995);
  });

  it.each(['', 'abc', '-5.1', '5.123456789'])('rejeita taxa inválida %s', (rate) => {
    expect(() => convertToBrlCents(100, rate)).toThrow('Taxa de câmbio inválida');
  });
});
