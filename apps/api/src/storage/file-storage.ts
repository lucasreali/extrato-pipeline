import { type Readable } from 'node:stream';

export interface StoredFile {
  sizeBytes: number;
}

/** Armazenamento de arquivos enviados. Hoje disco local; trocável por S3 sem mexer no serviço. */
export abstract class FileStorage {
  /** Grava o conteúdo em stream. Rejeita com `UploadTooLargeError` se passar do limite. */
  abstract save(storageKey: string, content: Readable): Promise<StoredFile>;
  abstract delete(storageKey: string): Promise<void>;
}

export class UploadTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Arquivo excede o limite de ${maxBytes} bytes`);
    this.name = 'UploadTooLargeError';
  }
}
