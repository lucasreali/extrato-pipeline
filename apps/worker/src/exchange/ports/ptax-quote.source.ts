import { type PtaxQuote } from '@extrato/domain';

/** Fonte das cotações de fechamento PTAX publicadas entre `from` e `to` (inclusive). */
export abstract class PtaxQuoteSource {
  abstract fetchClosingQuotes(currency: string, from: string, to: string): Promise<PtaxQuote[]>;
}

/** A fonte de cotações não respondeu, mesmo após os retries. Erro de infraestrutura. */
export class PtaxUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PtaxUnavailableError';
  }
}
