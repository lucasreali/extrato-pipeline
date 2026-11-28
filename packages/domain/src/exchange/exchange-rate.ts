import { addDays } from './iso-date';

/** Cotação de fechamento PTAX publicada em um dia útil. Taxas em reais por unidade da moeda. */
export interface PtaxQuote {
  currency: string;
  quotedOn: string;
  buyRate: string;
  sellRate: string;
}

/**
 * Cotação aplicável a uma data qualquer: em dia útil é a do próprio dia; em fim de semana
 * ou feriado é a do último dia útil anterior (`quotedOn` < `referenceDate`).
 */
export interface ApplicableRate extends PtaxQuote {
  referenceDate: string;
}

/**
 * Para cada dia em [from, to], encontra a cotação mais recente publicada até aquele dia.
 * Dias sem nenhuma cotação anterior dentro da lista ficam de fora: não dá para afirmar
 * qual é a cotação deles sem consultar uma janela mais antiga.
 */
export function resolveApplicableRates(
  quotes: readonly PtaxQuote[],
  from: string,
  to: string,
): ApplicableRate[] {
  const sorted = [...quotes].sort((a, b) => a.quotedOn.localeCompare(b.quotedOn));
  const resolved: ApplicableRate[] = [];

  let next = 0;
  let latest: PtaxQuote | undefined;
  for (let day = from; day <= to; day = addDays(day, 1)) {
    while (next < sorted.length && (sorted[next] as PtaxQuote).quotedOn <= day) {
      latest = sorted[next];
      next++;
    }
    if (latest) {
      resolved.push({ ...latest, referenceDate: day });
    }
  }
  return resolved;
}

const RATE_PATTERN = /^(\d+)(?:\.(\d{1,8}))?$/;
const RATE_DECIMALS = 8;
const RATE_SCALE = 10n ** BigInt(RATE_DECIMALS);

/**
 * Converte centavos na moeda original para centavos de real: `amount × taxa`, com
 * arredondamento half-up (afastando do zero). Usa BigInt para não perder precisão
 * com ponto flutuante, mesmo em valores grandes.
 */
export function convertToBrlCents(amountCents: number, rate: string): number {
  const match = RATE_PATTERN.exec(rate);
  if (!match) {
    throw new Error(`Taxa de câmbio inválida: ${rate}`);
  }
  const [, integerPart = '0', fractionPart = ''] = match;
  const scaledRate = BigInt(integerPart + fractionPart.padEnd(RATE_DECIMALS, '0'));

  const product = BigInt(amountCents) * scaledRate;
  const absolute = product < 0n ? -product : product;
  let cents = absolute / RATE_SCALE;
  if ((absolute % RATE_SCALE) * 2n >= RATE_SCALE) {
    cents++;
  }

  const result = Number(product < 0n ? -cents : cents);
  if (!Number.isSafeInteger(result)) {
    throw new Error(`Valor convertido fora do intervalo seguro: ${amountCents} × ${rate}`);
  }
  return result;
}
