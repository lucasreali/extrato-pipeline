import { createReadStream } from 'node:fs';
import path from 'node:path';
import { type Readable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import { WORKER_CONFIG, type WorkerConfig } from '../../config/worker.config';
import { ImportFileReader } from '../ports/import-file.reader';

@Injectable()
export class LocalImportFileReader extends ImportFileReader {
  private readonly uploadDir: string;

  constructor(@Inject(WORKER_CONFIG) config: Pick<WorkerConfig, 'UPLOAD_DIR'>) {
    super();
    this.uploadDir = config.UPLOAD_DIR;
  }

  open(storageKey: string): Readable {
    // basename impede que uma chave como "../../etc/passwd" saia do diretório de uploads.
    return createReadStream(path.join(this.uploadDir, path.basename(storageKey)));
  }
}
