import { isSupportedCurrency } from '../exchange/currency';
import { parseAmountToCents } from './amount';
import { isValidIsoDate } from './calendar-date';
import { type RawTransactionRow, type Transaction, type TransactionCsvColumn } from './transaction';

export const MAX_EXTERNAL_ID_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_CATEGORY_LENGTH = 64;

export interface FieldError {
  field: TransactionCsvColumn;
  value: string;
  reason: string;
}

export type RowValidationResult =
  | { valid: true; transaction: Transaction }
  | { valid: false; errors: FieldError[] };

/**
 * Valida e normaliza uma linha do extrato, acumulando todos os erros da linha
 * (em vez de parar no primeiro) para que o relatório de erros seja útil.
 *
 * Escrita à mão de propósito: roda milhões de vezes por importação, então
 * valida e converte em uma única passada, sem alocar objetos intermediários.
 */
export function validateTransactionRow(row: RawTransactionRow): RowValidationResult {
  const errors: FieldError[] = [];

  const externalId = row.external_id?.trim() ?? '';
  if (externalId === '') {
    errors.push({ field: 'external_id', value: externalId, reason: 'obrigatório' });
  } else if (externalId.length > MAX_EXTERNAL_ID_LENGTH) {
    errors.push({
      field: 'external_id',
      value: externalId,
      reason: `máximo de ${MAX_EXTERNAL_ID_LENGTH} caracteres`,
    });
  }

  const occurredOn = row.date?.trim() ?? '';
  if (!isValidIsoDate(occurredOn)) {
    errors.push({ field: 'date', value: occurredOn, reason: 'data inválida, use YYYY-MM-DD' });
  }

  const description = row.description?.trim() ?? '';
  if (description === '') {
    errors.push({ field: 'description', value: description, reason: 'obrigatório' });
  } else if (description.length > MAX_DESCRIPTION_LENGTH) {
    errors.push({
      field: 'description',
      value: description,
      reason: `máximo de ${MAX_DESCRIPTION_LENGTH} caracteres`,
    });
  }

  const rawAmount = row.amount?.trim() ?? '';
  const amountCents = parseAmountToCents(rawAmount);
  if (amountCents === null) {
    errors.push({
      field: 'amount',
      value: rawAmount,
      reason: 'valor inválido, use ponto decimal e até 2 casas (ex.: -1234.56)',
    });
  }

  const currency = row.currency?.trim().toUpperCase() ?? '';
  if (!isSupportedCurrency(currency)) {
    errors.push({
      field: 'currency',
      value: currency,
      reason: 'moeda não suportada (sem cotação PTAX)',
    });
  }

  const category = row.category?.trim() ?? '';
  if (category.length > MAX_CATEGORY_LENGTH) {
    errors.push({
      field: 'category',
      value: category,
      reason: `máximo de ${MAX_CATEGORY_LENGTH} caracteres`,
    });
  }

  if (errors.length > 0 || amountCents === null) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    transaction: {
      externalId,
      occurredOn,
      description,
      amountCents,
      currency,
      category: category === '' ? null : category,
    },
  };
}
