import { type ImportClaim, type ImportCounters } from '../imported-transaction';

/** Transições de estado de uma importação. Classe abstrata para servir de token de DI do Nest. */
export abstract class ImportStatusRepository {
  /**
   * Assume a importação para uma nova tentativa, gerando um token de fencing novo.
   * Aceita `pending`, `retrying` e `processing` (worker anterior caiu no meio).
   * Retorna `null` se ela já terminou (`completed`/`failed`).
   */
  abstract claim(importId: string): Promise<ImportClaim | null>;
  abstract markCompleted(claim: ImportClaim, counters: ImportCounters): Promise<void>;
  abstract markRetrying(claim: ImportClaim, errorMessage: string): Promise<void>;
  abstract markFailed(claim: ImportClaim, errorMessage: string): Promise<void>;
}
