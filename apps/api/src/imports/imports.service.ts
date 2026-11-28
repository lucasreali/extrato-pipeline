import { randomUUID } from 'node:crypto';
import { type Readable } from 'node:stream';
import { Injectable, Logger } from '@nestjs/common';
import { FileStorage } from '../storage/file-storage';
import {
  EmptyUploadError,
  EventPublishError,
  type Import,
  type ImportErrorsPage,
  ImportNotFoundError,
  type PageRequest,
} from './import';
import { ImportRepository } from './ports/import.repository';
import { ImportEventPublisher } from './ports/import-event.publisher';

@Injectable()
export class ImportsService {
  private readonly logger = new Logger(ImportsService.name);

  constructor(
    private readonly storage: FileStorage,
    private readonly repository: ImportRepository,
    private readonly publisher: ImportEventPublisher,
  ) {}

  /**
   * Recebe o arquivo e enfileira o processamento. A api só aceita o arquivo;
   * o trabalho pesado fica no worker, então a resposta é imediata (202).
   */
  async createImport(content: Readable, originalFilename: string | null): Promise<Import> {
    const id = randomUUID();
    const storageKey = `${id}.csv`;

    const { sizeBytes } = await this.storage.save(storageKey, content);
    if (sizeBytes === 0) {
      await this.storage.delete(storageKey);
      throw new EmptyUploadError();
    }

    const created = await this.repository.create({ id, storageKey, originalFilename, sizeBytes });

    try {
      await this.publisher.publishImportRequested({
        importId: id,
        storageKey,
        requestedAt: created.createdAt.toISOString(),
      });
    } catch (error) {
      // Sem o evento a importação nunca seria processada: registramos a falha em vez de
      // deixá-la "pending" para sempre. (Um outbox transacional eliminaria esta janela.)
      this.logger.error(`Falha ao publicar evento da importação ${id}: ${String(error)}`);
      await this.repository.markFailed(id, 'Falha ao enfileirar a importação');
      throw new EventPublishError(error);
    }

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
