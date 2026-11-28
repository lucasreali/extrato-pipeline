import { type ImportRequestedEvent } from '@extrato/domain';

export abstract class ImportEventPublisher {
  abstract publishImportRequested(event: ImportRequestedEvent): Promise<void>;
}
