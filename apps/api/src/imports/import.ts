import { type ImportStatus } from '@extrato/domain';

/** Visão de uma importação exposta pela api. */
export interface Import {
  id: string;
  status: ImportStatus;
  originalFilename: string | null;
  sizeBytes: number;
  totalRows: number;
  validRows: number;
  invalidRows: number;
  errorMessage: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}

export interface NewImport {
  id: string;
  storageKey: string;
  originalFilename: string | null;
  sizeBytes: number;
}

export class EmptyUploadError extends Error {
  constructor() {
    super('Arquivo vazio');
    this.name = 'EmptyUploadError';
  }
}

export class ImportNotFoundError extends Error {
  constructor(readonly importId: string) {
    super(`Importação ${importId} não encontrada`);
    this.name = 'ImportNotFoundError';
  }
}

export class EventPublishError extends Error {
  constructor(cause: unknown) {
    super('Não foi possível enfileirar a importação', { cause });
    this.name = 'EventPublishError';
  }
}
