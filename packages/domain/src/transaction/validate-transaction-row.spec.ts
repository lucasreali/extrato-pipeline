import { describe, expect, it } from 'vitest';
import { type RawTransactionRow } from './transaction';
import { validateTransactionRow } from './validate-transaction-row';

const validRow: RawTransactionRow = {
  external_id: 'TX-1',
  date: '2024-03-15',
  description: 'Mercado',
  amount: '-150.75',
  currency: 'brl',
  category: 'alimentação',
};

describe('validateTransactionRow', () => {
  it('normaliza uma linha válida', () => {
    expect(validateTransactionRow(validRow)).toEqual({
      valid: true,
      transaction: {
        externalId: 'TX-1',
        occurredOn: '2024-03-15',
        description: 'Mercado',
        amountCents: -15075,
        currency: 'BRL',
        category: 'alimentação',
      },
    });
  });

  it('trata categoria vazia ou ausente como null', () => {
    const result = validateTransactionRow({ ...validRow, category: '  ' });
    expect(result.valid && result.transaction.category).toBeNull();

    const { category: _omitted, ...withoutCategory } = validRow;
    const resultWithout = validateTransactionRow(withoutCategory);
    expect(resultWithout.valid && resultWithout.transaction.category).toBeNull();
  });

  it('acumula todos os erros da linha em vez de parar no primeiro', () => {
    const result = validateTransactionRow({
      external_id: '',
      date: '2024-02-30',
      description: 'ok',
      amount: '12,50',
      currency: 'REAL',
    });

    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors.map((error) => error.field)).toEqual([
        'external_id',
        'date',
        'amount',
        'currency',
      ]);
    }
  });

  it('rejeita linha sem campos (ex.: coluna faltando no CSV)', () => {
    const result = validateTransactionRow({});
    expect(result.valid).toBe(false);
  });

  it('rejeita descrição acima do limite', () => {
    const result = validateTransactionRow({ ...validRow, description: 'x'.repeat(501) });
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.errors).toEqual([
        expect.objectContaining({ field: 'description', reason: 'máximo de 500 caracteres' }),
      ]);
    }
  });
});
