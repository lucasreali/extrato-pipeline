import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UploadTooLargeError } from './file-storage';
import { LocalFileStorage } from './local-file-storage';

describe('LocalFileStorage', () => {
  let uploadDir: string;

  beforeEach(async () => {
    uploadDir = await mkdtemp(path.join(tmpdir(), 'extrato-storage-'));
  });

  afterEach(async () => {
    await rm(uploadDir, { recursive: true, force: true });
  });

  it('grava o stream em disco e retorna o tamanho', async () => {
    const storage = new LocalFileStorage({ UPLOAD_DIR: uploadDir, MAX_UPLOAD_BYTES: 1024 });

    const stored = await storage.save('arquivo.csv', Readable.from(['linha 1\n', 'linha 2\n']));

    expect(stored).toEqual({ sizeBytes: 16 });
    await expect(readFile(path.join(uploadDir, 'arquivo.csv'), 'utf8')).resolves.toBe(
      'linha 1\nlinha 2\n',
    );
  });

  it('aborta acima do limite e apaga o arquivo parcial', async () => {
    const storage = new LocalFileStorage({ UPLOAD_DIR: uploadDir, MAX_UPLOAD_BYTES: 10 });

    await expect(
      storage.save('grande.csv', Readable.from(['123456', '789012'])),
    ).rejects.toBeInstanceOf(UploadTooLargeError);
    await expect(readdir(uploadDir)).resolves.toEqual([]);
  });

  it('não permite sair do diretório de uploads pela chave', async () => {
    const storage = new LocalFileStorage({ UPLOAD_DIR: uploadDir, MAX_UPLOAD_BYTES: 1024 });

    await storage.save('../../fora.csv', Readable.from(['x']));

    await expect(readdir(uploadDir)).resolves.toEqual(['fora.csv']);
  });
});
