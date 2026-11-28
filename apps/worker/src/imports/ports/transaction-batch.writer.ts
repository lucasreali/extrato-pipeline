import { type ImportedTransaction } from '../imported-transaction';

export abstract class TransactionBatchWriter {
  abstract write(importId: string, transactions: readonly ImportedTransaction[]): Promise<void>;
}
