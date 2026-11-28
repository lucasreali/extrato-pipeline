import { type PtaxQuote } from '@extrato/domain';
import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { type RetryOptions, retryWithBackoff } from '../../common/retry';
import { PtaxQuoteSource, PtaxUnavailableError } from '../ports/ptax-quote.source';

export interface BcbPtaxClientOptions {
  baseUrl: string;
  timeoutMs: number;
  retry: Pick<RetryOptions, 'maxAttempts' | 'baseDelayMs' | 'maxDelayMs' | 'sleep' | 'random'>;
  fetch?: typeof fetch;
}

/** Validamos a resposta de uma API externa em vez de confiar no formato. */
const periodResponseSchema = z.object({
  value: z.array(
    z.object({
      cotacaoCompra: z.number().positive(),
      cotacaoVenda: z.number().positive(),
      dataHoraCotacao: z.string().regex(/^\d{4}-\d{2}-\d{2} /),
      tipoBoletim: z.string(),
    }),
  ),
});

/** Erro HTTP com status, para decidir se vale tentar de novo. */
class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** 5xx e 429 são transitórios; falhas de rede e timeout também. Outros 4xx são definitivos. */
function isTransient(error: unknown): boolean {
  if (error instanceof HttpStatusError) {
    return error.status >= 500 || error.status === 429;
  }
  return !(error instanceof z.ZodError);
}

/** A API Olinda usa datas no formato MM-DD-YYYY. */
function toOlindaDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-');
  return `${month}-${day}-${year}`;
}

/**
 * Cliente da API PTAX do Banco Central (olinda.bcb.gov.br, pública e sem chave).
 * Cada tentativa tem timeout próprio; falhas transitórias são repetidas com backoff.
 */
export class BcbPtaxClient extends PtaxQuoteSource {
  private readonly logger = new Logger(BcbPtaxClient.name);
  private readonly fetch: typeof fetch;

  constructor(private readonly options: BcbPtaxClientOptions) {
    super();
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  async fetchClosingQuotes(currency: string, from: string, to: string): Promise<PtaxQuote[]> {
    const url = this.buildPeriodUrl(currency, from, to);
    try {
      const body = await retryWithBackoff(() => this.getJson(url), {
        ...this.options.retry,
        shouldRetry: isTransient,
        onRetry: (error, attempt, delayMs) =>
          this.logger.warn(
            `PTAX ${currency} ${from}..${to}: tentativa ${attempt} falhou (${String(error)}); nova tentativa em ${delayMs}ms`,
          ),
      });
      return toClosingQuotes(currency, periodResponseSchema.parse(body));
    } catch (error) {
      throw new PtaxUnavailableError(
        `API PTAX indisponível para ${currency} ${from}..${to}: ${String(error)}`,
        { cause: error },
      );
    }
  }

  private buildPeriodUrl(currency: string, from: string, to: string): string {
    const params = new URLSearchParams({
      '@moeda': `'${currency}'`,
      '@dataInicial': `'${toOlindaDate(from)}'`,
      '@dataFinalCotacao': `'${toOlindaDate(to)}'`,
      $select: 'cotacaoCompra,cotacaoVenda,dataHoraCotacao,tipoBoletim',
      $format: 'json',
    });
    return `${this.options.baseUrl}/CotacaoMoedaPeriodo(moeda=@moeda,dataInicial=@dataInicial,dataFinalCotacao=@dataFinalCotacao)?${params}`;
  }

  private async getJson(url: string): Promise<unknown> {
    const response = await this.fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });
    if (!response.ok) {
      throw new HttpStatusError(response.status);
    }
    return response.json();
  }
}

/**
 * A API devolve vários boletins por dia (abertura, intermediários e fechamento).
 * A PTAX oficial é o boletim de fechamento, que vem como "Fechamento" ou "Fechamento PTAX".
 */
function toClosingQuotes(
  currency: string,
  response: z.infer<typeof periodResponseSchema>,
): PtaxQuote[] {
  const byDay = new Map<string, PtaxQuote>();
  for (const bulletin of response.value) {
    if (!bulletin.tipoBoletim.startsWith('Fechamento')) {
      continue;
    }
    const quotedOn = bulletin.dataHoraCotacao.slice(0, 10);
    byDay.set(quotedOn, {
      currency,
      quotedOn,
      buyRate: bulletin.cotacaoCompra.toFixed(8),
      sellRate: bulletin.cotacaoVenda.toFixed(8),
    });
  }
  return [...byDay.values()];
}
