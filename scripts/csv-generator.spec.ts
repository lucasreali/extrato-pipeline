import { validateTransactionRow } from '@extrato/domain';
import { parse } from 'csv-parse/sync';
import { describe, expect, it } from 'vitest';
import { CSV_HEADER, DEFAULT_OPTIONS, generateRows } from './csv-generator.mts';

const options = { ...DEFAULT_OPTIONS, rows: 20_000, invalidRatio: 0.01 };

describe('generateRows', () => {
  it('é determinístico para a mesma seed', () => {
    const first = [...generateRows({ ...options, rows: 100 })].map((row) => row.line);
    const second = [...generateRows({ ...options, rows: 100 })].map((row) => row.line);
    const otherSeed = [...generateRows({ ...options, rows: 100, seed: 7 })].map((row) => row.line);

    expect(first).toEqual(second);
    expect(first).not.toEqual(otherSeed);
  });

  it('gera linhas que o domínio classifica exatamente como o gerador marcou', () => {
    const rows = [...generateRows(options)];
    const records = parse(`${CSV_HEADER}\n${rows.map((row) => row.line).join('\n')}`, {
      columns: true,
      relax_column_count: true,
    }) as Record<string, string>[];

    expect(records).toHaveLength(rows.length);
    records.forEach((record, index) => {
      expect(validateTransactionRow(record).valid).toBe(rows[index]?.valid);
    });
  });

  it('respeita as proporções aproximadas de linhas inválidas e moeda estrangeira', () => {
    const rows = [...generateRows(options)];
    const invalidRatio = rows.filter((row) => !row.valid).length / rows.length;
    const foreignRatio =
      rows.filter((row) => row.valid && !row.line.includes(',BRL,')).length / rows.length;

    expect(invalidRatio).toBeGreaterThan(0.005);
    expect(invalidRatio).toBeLessThan(0.015);
    expect(foreignRatio).toBeGreaterThan(0.08);
    expect(foreignRatio).toBeLessThan(0.12);
  });
});
