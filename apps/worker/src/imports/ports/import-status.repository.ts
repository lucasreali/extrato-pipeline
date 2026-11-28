import { type ImportCounters } from '../imported-transaction';

/** Transições de estado de uma importação. Classe abstrata para servir de token de DI do Nest. */
export abstract class ImportStatusRepository {
  /** Move de `pending` para `processing`. Retorna `false` se a importação não estava pendente. */
  abstract markProcessing(importId: string): Promise<boolean>;
  abstract updateProgress(importId: string, counters: ImportCounters): Promise<void>;
  abstract markCompleted(importId: string, counters: ImportCounters): Promise<void>;
  abstract markFailed(
    importId: string,
    errorMessage: string,
    counters: ImportCounters,
  ): Promise<void>;
}
