/**
 * Gera um CSV sintético de extrato em stream (memória constante, mesmo para milhões de linhas).
 *
 * Uso: node scripts/generate-csv.mts --rows 1000000 --out data/extrato-1m.csv [--seed 42]
 *      [--foreign-ratio 0.1] [--invalid-ratio 0.001]
 */
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  CSV_HEADER,
  DEFAULT_OPTIONS,
  type GeneratorOptions,
  generateRows,
} from './csv-generator.mts';

/** Linhas acumuladas por write(): reduz o custo de chamar o stream milhões de vezes. */
const LINES_PER_WRITE = 5_000;

function parseOptions(): { options: GeneratorOptions; outputPath: string } {
  const { values } = parseArgs({
    options: {
      rows: { type: 'string', default: String(DEFAULT_OPTIONS.rows) },
      out: { type: 'string' },
      seed: { type: 'string', default: String(DEFAULT_OPTIONS.seed) },
      'foreign-ratio': { type: 'string', default: String(DEFAULT_OPTIONS.foreignRatio) },
      'invalid-ratio': { type: 'string', default: String(DEFAULT_OPTIONS.invalidRatio) },
    },
  });

  const options: GeneratorOptions = {
    rows: Number(values.rows),
    seed: Number(values.seed),
    foreignRatio: Number(values['foreign-ratio']),
    invalidRatio: Number(values['invalid-ratio']),
  };

  if (!Number.isInteger(options.rows) || options.rows <= 0) {
    throw new Error('--rows deve ser um inteiro positivo');
  }
  for (const [name, ratio] of [
    ['foreign-ratio', options.foreignRatio],
    ['invalid-ratio', options.invalidRatio],
  ] as const) {
    if (!(ratio >= 0 && ratio <= 1)) {
      throw new Error(`--${name} deve estar entre 0 e 1`);
    }
  }

  const outputPath = values.out ?? path.join('data', `extrato-${options.rows}.csv`);
  return { options, outputPath };
}

async function main(): Promise<void> {
  const { options, outputPath } = parseOptions();
  await mkdir(path.dirname(outputPath), { recursive: true });

  const output = createWriteStream(outputPath);
  const startedAt = performance.now();
  let invalidRows = 0;
  let buffer: string[] = [CSV_HEADER];

  for (const row of generateRows(options)) {
    buffer.push(row.line);
    if (!row.valid) {
      invalidRows++;
    }
    if (buffer.length >= LINES_PER_WRITE) {
      // Respeita o backpressure: se o buffer do stream encheu, espera o disco drenar.
      if (!output.write(`${buffer.join('\n')}\n`)) {
        await once(output, 'drain');
      }
      buffer = [];
    }
  }
  if (buffer.length > 0) {
    output.write(`${buffer.join('\n')}\n`);
  }
  output.end();
  await once(output, 'finish');

  const seconds = (performance.now() - startedAt) / 1000;
  const megabytes = output.bytesWritten / 1024 ** 2;
  console.log(
    `${outputPath}: ${options.rows} linhas (${invalidRows} inválidas), ` +
      `${megabytes.toFixed(1)} MiB em ${seconds.toFixed(1)}s`,
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
