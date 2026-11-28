import { describe, expect, it } from 'vitest';
import { findMissingColumns } from './transaction';

describe('findMissingColumns', () => {
  it('não acusa nada quando todas as obrigatórias estão presentes, em qualquer ordem', () => {
    expect(
      findMissingColumns(['currency', 'amount', 'description', 'date', 'external_id']),
    ).toEqual([]);
  });

  it('lista as obrigatórias ausentes', () => {
    expect(findMissingColumns(['external_id', 'date', 'category'])).toEqual([
      'description',
      'amount',
      'currency',
    ]);
  });
});
