import { describe, expect, it } from 'vitest';
import { PtaxUnavailableError } from '../exchange/ports/ptax-quote.source';
import { isTransientError } from './transient-error';

function withCode(code: string): Error {
  return Object.assign(new Error(code), { code });
}

describe('isTransientError', () => {
  it.each([
    ['API PTAX fora do ar', new PtaxUnavailableError('503')],
    ['conexão recusada', withCode('ECONNREFUSED')],
    ['conexão do Postgres caiu (classe 08)', withCode('08006')],
    ['Postgres reiniciando', withCode('57P01')],
    ['conexões esgotadas', withCode('53300')],
  ])('%s é transitório', (_case, error) => {
    expect(isTransientError(error)).toBe(true);
  });

  it.each([
    ['cabeçalho inválido', new Error('Cabeçalho inválido')],
    ['arquivo inexistente', withCode('ENOENT')],
    ['CSV malformado', withCode('CSV_QUOTE_NOT_CLOSED')],
    ['violação de constraint', withCode('23505')],
    ['valor não-erro', 'texto'],
    ['null', null],
  ])('%s é permanente', (_case, error) => {
    expect(isTransientError(error)).toBe(false);
  });
});
