import { type ConvertedTransaction } from '../imported-transaction';

export abstract class TransactionBatchWriter {
  abstract write(importId: string, transactions: readonly ConvertedTransaction[]): Promise<void>;
}
