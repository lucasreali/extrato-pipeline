import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // NestJS depende de decorators legados + metadados de tipo para injeção de dependência.
  oxc: {
    decorator: {
      legacy: true,
      emitDecoratorMetadata: true,
    },
  },
  resolve: {
    // Testes usam o código-fonte dos pacotes do workspace, sem exigir build prévio.
    alias: [
      {
        find: /^@extrato\/(domain|database)$/,
        replacement: path.resolve(import.meta.dirname, 'packages/$1/src/index.ts'),
      },
    ],
  },
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['{apps,packages}/*/src/**/*.spec.ts', 'scripts/**/*.spec.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['{apps,packages}/*/src/**/*.int-spec.ts'],
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
