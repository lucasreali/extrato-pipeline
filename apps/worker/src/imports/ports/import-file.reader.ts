import { type Readable } from 'node:stream';

export abstract class ImportFileReader {
  abstract open(storageKey: string): Readable;
}
