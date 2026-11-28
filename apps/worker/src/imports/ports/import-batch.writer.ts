import { type ImportBatch, type ImportClaim } from '../imported-transaction';

export abstract class ImportBatchWriter {
  /**
   * Grava transações, erros e checkpoint numa única transação do banco: ou tudo
   * fica gravado, ou nada. Rejeita com `ProcessingSupersededError` se o token mudou.
   */
  abstract write(claim: ImportClaim, batch: ImportBatch): Promise<void>;
}
