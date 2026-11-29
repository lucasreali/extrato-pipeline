import { randomUUID } from 'node:crypto';
import { type Readable } from 'node:stream';
import { IMPORT_REQUESTED_PATTERN, type ImportRequestedEvent } from '@extrato/domain';
import { Injectable } from '@nestjs/common';
import { OutboxRelay } from '../outbox/outbox.relay';
import { FileStorage } from '../storage/file-storage';
import {
  EmptyUploadError,
  type Import,
  type ImportErrorsPage,
  ImportNotFoundError,
  type PageRequest,
} from './import';
import { ImportRepository } from './ports/import.repository';

@Injectable()
export class ImportsService {
  constructor(
    private readonly storage: FileStorage,
    private readonly repository: ImportRepository,
    private readonly outbox: OutboxRelay,
  ) {}

  /**
   * Recebe o arquivo e registra a importação junto com o evento no outbox (uma transação).
   * A api só aceita o arquivo; o trabalho pesado fica no worker, então a resposta é
   * imediata (202), mesmo que o RabbitMQ esteja fora do ar naquele momento.
   */
  async createImport(content: Readable, originalFilename: string | null): Promise<Import> {
    const id = randomUUID();
    const storageKey = `${id}.csv`;

    const { sizeBytes } = await this.storage.save(storageKey, content);
    if (sizeBytes === 0) {
      await this.storage.delete(storageKey);
      throw new EmptyUploadError();
    }

    const event: ImportRequestedEvent = {
      importId: id,
      storageKey,
      requestedAt: new Date().toISOString(),
    };
    const created = await this.repository.createWithEvent(
      { id, storageKey, originalFilename, sizeBytes },
      { eventType: IMPORT_REQUESTED_PATTERN, payload: event },
    );

    // Publica já, sem esperar: se não der, o polling do relay publica depois.
    this.outbox.notify();
    return created;
  }

  async getImport(importId: string): Promise<Import> {
    const found = await this.repository.findById(importId);
    if (!found) {
      throw new ImportNotFoundError(importId);
    }
    return found;
  }

  async listErrors(importId: string, page: PageRequest): Promise<ImportErrorsPage> {
    await this.getImport(importId);
    return this.repository.findErrors(importId, page);
  }
}
