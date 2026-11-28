/** Maior parte inteira aceita: 13 dígitos mantém os centavos dentro de Number.MAX_SAFE_INTEGER. */
const AMOUNT_PATTERN = /^(-?)(\d{1,13})(?:\.(\d{1,2}))?$/;

/**
 * Converte um valor decimal em texto (ex.: "-1234.5") para centavos inteiros.
 * Nunca passa por ponto flutuante, para não introduzir erro de arredondamento.
 * Retorna `null` se o texto não for um valor monetário válido.
 */
export function parseAmountToCents(raw: string): number | null {
  const match = AMOUNT_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }

  const [, sign, integerPart = '0', fractionPart = ''] = match;
  const cents = Number(integerPart) * 100 + Number(fractionPart.padEnd(2, '0'));

  return sign === '-' && cents !== 0 ? -cents : cents;
}
