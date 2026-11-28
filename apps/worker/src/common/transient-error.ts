import { PtaxUnavailableError } from '../exchange/ports/ptax-quote.source';

/** Erros de rede do Node que indicam indisponibilidade momentânea. */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
]);

/**
 * Códigos SQLSTATE do Postgres que são transitórios: classe 08 (conexão), banco
 * reiniciando (57P01-57P03), excesso de conexões (53300) e conflitos (40001, 40P01).
 */
const TRANSIENT_SQLSTATES = new Set(['57P01', '57P02', '57P03', '53300', '40001', '40P01']);

/**
 * Decide se vale tentar de novo mais tarde. Transitório: dependência fora do ar.
 * Permanente: o problema está no próprio arquivo (cabeçalho, CSV malformado), e
 * reprocessar daria o mesmo resultado.
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof PtaxUnavailableError) {
    return true;
  }
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') {
    return false;
  }
  return NETWORK_ERROR_CODES.has(code) || TRANSIENT_SQLSTATES.has(code) || code.startsWith('08');
}
