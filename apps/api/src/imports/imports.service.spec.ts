import { Readable } from 'node:stream';
import { IMPORT_REQUESTED_PATTERN } from '@extrato/domain';
import { beforeEach, describe, expect, it } from 'vitest';
import { type OutboxRelay } from '../outbox/outbox.relay';
import { type NewOutboxEvent } from '../outbox/outbox-event';
import { FileStorage, type StoredFile, UploadTooLargeError } from '../storage/file-storage';
import {
  EmptyUploadError,
  type Import,
  type ImportErrorsPage,
  ImportNotFoundError,
  type NewImport,
  type PageRequest,
} from './import';
import { ImportsService } from './imports.service';
import { ImportRepository } from './ports/import.repository';

class InMemoryFileStorage extends FileStorage {
  readonly files = new Map<string, string>();
  maxBytes = Number.POSITIVE_INFINITY;

  async save(storageKey: string, content: Readable): Promise<StoredFile> {
    let data = '';
    for await (const chunk of content) {
      data += String(chunk);
    }
    if (data.length > this.maxBytes) {
      throw new UploadTooLargeError(this.maxBytes);
    }
    this.files.set(storageKey, data);
    return { sizeBytes: Buffer.byteLength(data) };
  }

  async delete(storageKey: string): Promise<void> {
    this.files.delete(storageKey);
  }
}

class InMemoryImportRepository extends ImportRepository {
  readonly imports = new Map<string, Import>();
  readonly outbox: NewOutboxEvent[] = [];

  async createWithEvent(newImport: NewImport, event: NewOutboxEvent): Promise<Import> {
    this.outbox.push(event);
    const created: Import = {
      id: newImport.id,
      originalFilename: newImport.originalFilename,
      sizeBytes: newImport.sizeBytes,
      status: 'pending',
      totalRows: 0,
      validRows: 0,
      invalidRows: 0,
      errorMessage: null,
      attempts: 0,
      createdAt: new Date('2024-03-15T10:00:00.000Z'),
      startedAt: null,
      finishedAt: null,
    };
    this.imports.set(created.id, created);
    return created;
  }

  async findById(importId: string): Promise<Import | null> {
    return this.imports.get(importId) ?? null;
  }

  readonly errorPages: { importId: string; page: PageRequest }[] = [];

  async findErrors(importId: string, page: PageRequest): Promise<ImportErrorsPage> {
    this.errorPages.push({ importId, page });
    return { items: [], nextCursor: null };
  }
}

/** Só conta os avisos: a publicação em si é responsabilidade do relay, testada à parte. */
class CountingRelay {
  notifications = 0;
  notify(): void {
    this.notifications++;
  }
}

describe('ImportsService', () => {
  let storage: InMemoryFileStorage;
  let repository: InMemoryImportRepository;
  let relay: CountingRelay;
  let service: ImportsService;

  beforeEach(() => {
    storage = new InMemoryFileStorage();
    repository = new InMemoryImportRepository();
    relay = new CountingRelay();
    service = new ImportsService(storage, repository, relay as unknown as OutboxRelay);
  });

  it('grava o arquivo e registra importação e evento do outbox juntos', async () => {
    const created = await service.createImport(Readable.from(['a,b\n', '1,2\n']), 'extrato.csv');

    expect(created).toMatchObject({
      status: 'pending',
      originalFilename: 'extrato.csv',
      sizeBytes: 8,
    });
    expect(storage.files.get(`${created.id}.csv`)).toBe('a,b\n1,2\n');
    expect(repository.outbox).toEqual([
      {
        eventType: IMPORT_REQUESTED_PATTERN,
        payload: {
          importId: created.id,
          storageKey: `${created.id}.csv`,
          requestedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        },
      },
    ]);
  });

  it('avisa o relay para publicar já, sem esperar a publicação', async () => {
    await service.createImport(Readable.from(['a\n']), null);

    expect(relay.notifications).toBe(1);
  });

  it('rejeita arquivo vazio e não deixa lixo no armazenamento', async () => {
    await expect(service.createImport(Readable.from([]), null)).rejects.toBeInstanceOf(
      EmptyUploadError,
    );
    expect(storage.files.size).toBe(0);
    expect(repository.imports.size).toBe(0);
    expect(repository.outbox).toHaveLength(0);
    expect(relay.notifications).toBe(0);
  });

  it('não registra nada quando o upload passa do limite', async () => {
    storage.maxBytes = 3;

    await expect(service.createImport(Readable.from(['abcdef']), null)).rejects.toBeInstanceOf(
      UploadTooLargeError,
    );
    expect(repository.imports.size).toBe(0);
  });

  it('lança ImportNotFoundError para id desconhecido', async () => {
    await expect(service.getImport('3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f')).rejects.toBeInstanceOf(
      ImportNotFoundError,
    );
  });

  it('lista os erros de uma importação existente', async () => {
    const created = await service.createImport(Readable.from(['a\n']), null);

    await service.listErrors(created.id, { afterId: 0, limit: 50 });

    expect(repository.errorPages).toEqual([
      { importId: created.id, page: { afterId: 0, limit: 50 } },
    ]);
  });

  it('não consulta erros de importação inexistente', async () => {
    await expect(
      service.listErrors('3f2b8c1e-7d4a-4f6b-9c2d-1a2b3c4d5e6f', { afterId: 0, limit: 50 }),
    ).rejects.toBeInstanceOf(ImportNotFoundError);
    expect(repository.errorPages).toHaveLength(0);
  });
});
