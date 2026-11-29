import { type NewOutboxEvent } from '../../outbox/outbox-event';
import { type Import, type ImportErrorsPage, type NewImport, type PageRequest } from '../import';

export abstract class ImportRepository {
  /** Grava a importação e o evento do outbox numa única transação. */
  abstract createWithEvent(newImport: NewImport, event: NewOutboxEvent): Promise<Import>;
  abstract findById(importId: string): Promise<Import | null>;
  abstract findErrors(importId: string, page: PageRequest): Promise<ImportErrorsPage>;
}
