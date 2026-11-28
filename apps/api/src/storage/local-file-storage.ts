import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { type Readable, Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Inject, Injectable } from '@nestjs/common';
import { API_CONFIG, type ApiConfig } from '../config/api.config';
import { FileStorage, type StoredFile, UploadTooLargeError } from './file-storage';

/**
 * Grava o upload direto do socket para o disco com `pipeline`: a memória usada é a
 * de um buffer de stream (~64 KiB), não o tamanho do arquivo. Se o disco ficar lento,
 * o backpressure pausa a leitura do socket.
 */
@Injectable()
export class LocalFileStorage extends FileStorage {
  private readonly uploadDir: string;
  private readonly maxBytes: number;

  constructor(@Inject(API_CONFIG) config: Pick<ApiConfig, 'UPLOAD_DIR' | 'MAX_UPLOAD_BYTES'>) {
    super();
    this.uploadDir = config.UPLOAD_DIR;
    this.maxBytes = config.MAX_UPLOAD_BYTES;
  }

  async save(storageKey: string, content: Readable): Promise<StoredFile> {
    await mkdir(this.uploadDir, { recursive: true });
    const counter = new ByteLimiter(this.maxBytes);

    try {
      await pipeline(content, counter, createWriteStream(this.resolve(storageKey)));
    } catch (error) {
      await this.delete(storageKey);
      throw error;
    }

    return { sizeBytes: counter.bytes };
  }

  async delete(storageKey: string): Promise<void> {
    await rm(this.resolve(storageKey), { force: true });
  }

  private resolve(storageKey: string): string {
    return path.join(this.uploadDir, path.basename(storageKey));
  }
}

/** Repassa os bytes contando-os e aborta o stream ao passar do limite. */
class ByteLimiter extends Transform {
  bytes = 0;

  constructor(private readonly maxBytes: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) {
      callback(new UploadTooLargeError(this.maxBytes));
      return;
    }
    callback(null, chunk);
  }
}
