/**
 * Ciclo de vida de uma importação:
 * pending -> processing -> completed | failed, com processing -> retrying -> processing
 * quando uma falha transitória (ex.: API PTAX fora do ar) agenda nova tentativa.
 */
export const IMPORT_STATUSES = [
  'pending',
  'processing',
  'retrying',
  'completed',
  'failed',
] as const;

export type ImportStatus = (typeof IMPORT_STATUSES)[number];
