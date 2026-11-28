import { Readable } from 'node:stream';
import { type ImportRequestedEvent } from '@extrato/domain';
import { beforeEach, describe, expect, it } from 'vitest';
import { FileStorage, type StoredFile, UploadTooLargeError } from '../storage/file-storage';
import {
  EmptyUploadError,
  EventPublishError,
  type Import,
  type ImportErrorsPage,
  ImportNotFoundError,
  type NewImport,
  type PageRequest,
} from './import';
import { ImportsService } from './imports.service';
import { ImportRepository } from './ports/import.repository';
import { ImportEventPublisher } from './ports/import-event.publisher';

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

  async create(newImport: NewImport): Promise<Import> {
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

  async markFailed(importId: string, errorMessage: string): Promise<void> {
    const found = this.imports.get(importId);
    if (found) {
      this.imports.set(importId, { ...found, status: 'failed', errorMessage });
    }
  }
}

class RecordingPublisher extends ImportEventPublisher {
  readonly published: ImportRequestedEvent[] = [];
  shouldFail = false;

  async publishImportRequested(event: ImportRequestedEvent): Promise<void> {
    if (this.shouldFail) {
      throw new Error('broker indisponível');
    }
    this.published.push(event);
  }
}

describe('ImportsService', () => {
  let storage: InMemoryFileStorage;
  let repository: InMemoryImportRepository;
  let publisher: RecordingPublisher;
  let service: ImportsService;

  beforeEach(() => {
    storage = new InMemoryFileStorage();
    repository = new InMemoryImportRepository();
    publisher = new RecordingPublisher();
    service = new ImportsService(storage, repository, publisher);
  });

  it('grava o arquivo, registra a importação como pending e publica o evento', async () => {
    const created = await service.createImport(Readable.from(['a,b\n', '1,2\n']), 'extrato.csv');

    expect(created).toMatchObject({
      status: 'pending',
      originalFilename: 'extrato.csv',
      sizeBytes: 8,
    });
    expect(storage.files.get(`${created.id}.csv`)).toBe('a,b\n1,2\n');
    expect(publisher.published).toEqual([
      {
        importId: created.id,
        storageKey: `${created.id}.csv`,
        requestedAt: '2024-03-15T10:00:00.000Z',
      },
    ]);
  });

  it('rejeita arquivo vazio e não deixa lixo no armazenamento', async () => {
    await expect(service.createImport(Readable.from([]), null)).rejects.toBeInstanceOf(
      EmptyUploadError,
    );
    expect(storage.files.size).toBe(0);
    expect(repository.imports.size).toBe(0);
    expect(publisher.published).toHaveLength(0);
  });

  it('não registra nada quando o upload passa do limite', async () => {
    storage.maxBytes = 3;

    await expect(service.createImport(Readable.from(['abcdef']), null)).rejects.toBeInstanceOf(
      UploadTooLargeError,
    );
    expect(repository.imports.size).toBe(0);
  });

  it('marca a importação como failed quando não consegue publicar o evento', async () => {
    publisher.shouldFail = true;

    await expect(service.createImport(Readable.from(['a\n']), null)).rejects.toBeInstanceOf(
      EventPublishError,
    );
    const [stored] = repository.imports.values();
    expect(stored).toMatchObject({
      status: 'failed',
      errorMessage: 'Falha ao enfileirar a importação',
    });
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
